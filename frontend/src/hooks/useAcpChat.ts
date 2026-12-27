import { useEffect, useRef, useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useChatStore, messagesToSyncPayload, turnToSyncPayloadByIds, turnSyncMessageIds, storedRawRowToSyncPayload, buildReplayMessages, alignReplaySyncPayload, MAX_AGENT_IMAGES_PER_MESSAGE, MAX_AGENT_IMAGE_BYTES_PER_MESSAGE, type PlanEntry, type ConfigOption, type SlashCommand, type SessionUpdateAction, type PendingPermission, type ContentBlock, type SyncMessagePayload, type SystemBlockDetail, type ChatMessage } from '../stores/chatStore'
import { useAttention } from '../hooks/useAttention'
import { useAppStore } from '../stores/appStore'
import {
  isImageMime,
  makeThumbnailFromBase64,
  newImageId,
  MAX_THUMBNAIL_SOURCE_BYTES,
  type ImageAttachment,
  type ImageThumb,
} from '../utils/imageAttachment'
import type { FileAttachment } from '../utils/fileAttachment'
import { clearLiveTurnStats, setLiveTurnStats } from '../utils/turnStats'
import { postSyncPayload } from '../utils/syncMessages'
import { LiveBuffer, LIVE_BUFFER_FLUSH_FALLBACK_MS, LIVE_BUFFER_MAX_ACTIONS, LIVE_BUFFER_MAX_BYTES } from '../utils/liveBuffer'
import { ReplayBuffer } from '../utils/replayBuffer'
import { utf8Bytes } from '../utils/textBytes'
import { permDecisionNoticeExempt } from '../utils/permTimeout'
import { clearChatScrollMemory } from '../utils/chatScrollMemory'
import { isFrameWrapperParsed } from '../utils/storedMessages'
import { formatAcpRxDebug, formatAcpRxType } from '../utils/acpRxDebug'

export type AcpConnectionState = 'connecting' | 'connected' | 'disconnected' | 'error'

/** 心跳周期（ms）。实测空闲重置窗口 ~125s，取其 1/4 以下，给定时器节流留余量。 */
export const HEARTBEAT_INTERVAL_MS = 30_000

/** 连续多少个周期没收到 `pong` 判定为半开连接（3 × 30s = 90s，早于 125s 重置窗）。 */
export const HEARTBEAT_MAX_MISSED = 3

/** 手动恢复（`load_session`）重放被 WS 断开打断时的自动重试上限。
 *  重放本身幂等：前端只在 `replay_end` 原子提交，失败时 store 保持原样；
 *  每次重连成功重发一次 `load_session` 即可续上，不必让用户反复点恢复。 */
export const MAX_MANUAL_RESTORE_RETRIES = 3

/** 缩略图生成并发上限：图片解码是 CPU/内存密集操作，agent 一帧接一帧推图时
 *  串行化（小并发）避免几十张图同时 createImageBitmap。 */
const MAX_CONCURRENT_THUMBS = 2

/** 待处理缩略图任务上限（运行中 + 排队）。超限跳过生成：live 渲染不受影响，
 *  落库按无缩略图兜底（≤64KB 原图 / 占位块）。 */
export const MAX_QUEUED_THUMBS = 64

/** 单个缩略图任务的时间上限：解码卡死不能永久占住并发槽（否则后面的图片
 *  全被堵住）。超时按「无缩略图」处理，落库走原图兜底/占位。 */
const THUMBNAIL_TIMEOUT_MS = 5_000

/** 排队缩略图持有的 base64 总字节上限。单条大小由 agent 决定，只限条数等于没限
 *  （§P1：N × 单条最大必须答得出来）。超限跳过生成（live 不受影响）。 */
export const MAX_QUEUED_THUMB_BYTES = 32 * 1024 * 1024

/** 本 turn 的图片张数/总字节上限。按 turn 而非按消息计：同一 turn 被 mid-turn
 *  SYSTEM 拆成多条 assistant 消息时，不能每条都重新获得一份配额。 */
const MAX_AGENT_IMAGES_PER_TURN = MAX_AGENT_IMAGES_PER_MESSAGE
const MAX_AGENT_IMAGE_BYTES_PER_TURN = MAX_AGENT_IMAGE_BYTES_PER_MESSAGE

/** 迟到缩略图触发行/重放补偿写回的合并窗口。 */
const SYNC_RESYNC_DEBOUNCE_MS = 250
/** replay 写回失败后的自动重试次数（250ms 去抖间隔）；耗尽后发本地 SYNC 提示。 */
const MAX_REPLAY_SYNC_RETRIES = 3

/** 本 turn 是否还能容纳一张图片（纯函数，便于单测边界）。 */
export function consumeTurnImageBudget(
  budget: { count: number; bytes: number },
  dataLength: number,
): boolean {
  if (
    budget.count >= MAX_AGENT_IMAGES_PER_TURN ||
    budget.bytes + dataLength > MAX_AGENT_IMAGE_BYTES_PER_TURN
  ) {
    return false
  }
  budget.count += 1
  budget.bytes += dataLength
  return true
}

/** 缩略图队列是否还有条数/字节预算（纯函数，便于单测边界）。 */
export function thumbnailQueueHasRoom(
  totalCount: number,
  pendingBytes: number,
  dataLength: number,
): boolean {
  return (
    dataLength <= MAX_THUMBNAIL_SOURCE_BYTES &&
    totalCount < MAX_QUEUED_THUMBS &&
    pendingBytes + dataLength <= MAX_QUEUED_THUMB_BYTES
  )
}

/** 已完成 turn 的 id 快照表上限（迟到缩略图补偿用；只保留最近几个 turn）。 */
export const MAX_COMPLETED_TURN_SYNCS = 8

/** preHydrateBuffer（hydrate 门控的帧缓冲）上限（2026-10-10 计划 ⑨a）：条数与
 *  UTF-8 字节两条同时守（§P1：帧大小由 agent 决定，只限条数等于没限）。取值与
 *  liveBuffer 同源——两者界的是同一类窗口（「WS 照投、消费方停摆」：liveBuffer
 *  是 rAF 停摆，这里是 GET /messages 在飞），只是停摆原因不同，上限无须分道。
 *  超限策略 = 丢最旧（新帧携带最新 seq 状态）+ 置 needsCatchUp 显式找回：被丢
 *  帧的内容后端累积器已落库，聚焦补拉的幂等合并会从 DB 拿回；**不能**像
 *  liveBuffer 那样「越界即提前消费」——hydrate 未落定前应用帧会让 hydrate 因
 *  messages 非空而 bail，丢的是整段历史。例外：只保留最新一帧时即使其自身超过
 *  字节上限也不丢，且 turn_snapshot 永不被后续帧挤掉（携带图片侧存的快照是唯一
 *  续接源；字节上限只豁免这些控制帧，且控制帧总量封顶 256KiB，峰值 = 一条
 *  超大快照/单帧 + 256KiB 控制帧）。 */
const PRE_HYDRATE_MAX_FRAMES = LIVE_BUFFER_MAX_ACTIONS
const PRE_HYDRATE_MAX_BYTES = LIVE_BUFFER_MAX_BYTES

/** preHydrateBuffer 中状态/终态控制帧豁免驱逐的自身字节上限（防止单条超大
 *  prompt_error 等借「控制帧」名义绕过字节预算；turn_snapshot 不适用此上限）。 */
const PRE_HYDRATE_PROTECTED_MAX_BYTES = 64 * 1024
/** 字节驱逐后仅剩保护帧时，非 turn_snapshot 控制帧的豁免总字节预算（超出按到达
 * 序丢最旧控制帧）；保证缓冲峰值 = 一条超大快照/单帧 + 256KiB 控制帧，严格有界。 */
const PRE_HYDRATE_CONTROL_BUDGET_BYTES = 256 * 1024

/** 已解决审批的 tombstone 上限（见 `resolvedPermIds`）：只需覆盖「resolved 帧领先
 *  其请求帧」的在途窗口——两帧走同一 mpsc + 同一 WS 的有序链路，倒置窗口实测
 *  微秒级，64 远超实际需要；超出按到达序淘汰最旧项。 */
export const MAX_RESOLVED_PERMISSION_TOMBSTONES = 64

interface UseAcpChatOptions {
  sessionId: string | null
}

interface UseAcpChatResult {
  connectionState: AcpConnectionState
  sendPrompt: (text: string, images?: ImageAttachment[], files?: FileAttachment[]) => void
  cancel: () => void
  restore: () => void
  respondPermission: (id: string, optionId: string) => void
  setConfigOption: (configId: string, value: string) => void
}

interface SessionUpdateFrame {
  session_id?: unknown
  update?: unknown
}

interface ServerFrame {
  type: 'session_update' | 'prompt_done' | 'prompt_error' | 'error' | 'replay_start' | 'replay_end' | 'permission_request' | 'permission_resolved' | 'permissions_synced' | 'process_alive' | 'terminal_activity' | 'capabilities' | 'turn_snapshot' | 'turn_state' | 'turn_stats' | 'system_message' | 'pong'
  code?: string
  data?: SessionUpdateFrame
  /** prompt_done: 协议原始 stopReason 快照（诊断用；正常与否由 abnormal 表达）。 */
  stop_reason?: string
  /** prompt_done: 本轮是否为非正常结束（后端按 D1 白名单判定后下发）。
   *
   *  白名单（end_turn / max_tokens / max_turn_requests）与「未知值一律按非正常」的
   *  判定**只在后端做**，前端不得读 stop_reason 自行分类：同一判断散在两处必然漂移
   *  （漏掉 `_` 前缀自定义值即本次事故的静默失败）。后端以 `skip_serializing_if` 省略
   *  false 值，故此处按 `frame.abnormal === true` 判定。
   *
   *  cancelled 属于非正常结束（D1），后端单独走 `system.turnFailed.cancelled` 文案、
   *  不算错误；前端 attention 侧另有一条 cancel 字面量判定**优先于**本字段——
   *  取消是用户自己的动作，即使被标成 abnormal 也不该响错误提示。
   *  判定顺序：queued 续发 > cancel > abnormal > done。 */
  abnormal?: boolean
  message?: string
  id?: string
  request?: Record<string, unknown>
  alive?: boolean
  command?: string
  args?: string[]
  status?: string
  exit_code?: number | null
  image?: boolean
  /** capabilities: agent 是否声明 promptCapabilities.embeddedContext（文件附件门控）。 */
  embedded_context?: boolean
  /** capabilities: agent 是否声明 sessionCapabilities.delete（删除时能否抹掉 agent
   *  侧记录；`false` = 已知不支持，字段缺失 = 未知——两者 UI 都禁用勾选，文案不同）。 */
  agent_delete?: boolean
  agent_name?: string
  /** system_message: 后端主动产生的系统通知文案（权限超时回收告知等）。 */
  label?: string
  /** system_message: mid-turn 内联告知的去重 id（与 assistant 帧
   *  `_meta.omnitermSystem.id` 同值）；独立 system 行缺省。 */
  notice_id?: string
  /** system_message: 可选结构化详情（权限超时行动说明"错过了什么"）。 */
  detail?: SystemBlockDetail
  /** session_update: turn 内单调 seq（config/commands/重放帧无此字段），用于重连去重。 */
  seq?: number
  /** turn_state: 连接时是否有进行中的 assistant turn。 */
  active?: boolean
  /** turn_snapshot: 进行中 turn 的 DB 行 id（= assistant 消息 id），供按 id 续接替换。
   *  prompt_done / prompt_error: 刚结束 turn 的行 id，供前端把 cooked blocks 精确
   *  回写到那一行（错误路径同样回写，避免 live 图片/缩略图丢失）。 */
  row_id?: string
  /** turn_snapshot: 已累积的纯文本；blocks 为 `{"v":1,"frames":[...]}` 原始帧包裹 JSON
   *  （后端会把帧窗口外的图片侧存按 seq 合并回来，故可能含原始大图帧）。 */
  text?: string
  blocks?: string
  /** turn_snapshot: 快照是否覆盖整轮结构（无结构帧被驱逐/丢弃）。true = 可以正常
   *  cooked 回写；false/缺省 = 只是窗口残片，须跳过回写以免把残缺 blocks 固化进 DB。 */
  complete?: boolean
  /** turn_snapshot: 本 turn 被后端图片预算拒收的图片张数（>0 时缺省省略）；前端据此
   *  补一个合并 limit 占位块并耗尽本连接图片预算。 */
  omitted_images?: number
  /** prompt_done: 后端在本 turn 定稿时刻结算的读数（ms / tps 估算，口径见后端
   *  `turn_accumulator`）。缺省 = 该 turn 未经累积器定稿；`tool_ms`/`tps` 缺省
   *  = 该读数为空（工具跟踪失效 / 无可测流式窗口）。`finished_at` = turn 定稿
   *  时刻（RFC3339），底部读数主段「结束于 14:32」据此显示。 */
  duration?: {
    work_ms: number
    wait_ms: number
    tool_ms?: number
    tps?: number
    ttft_ms?: number
    /** 旧后端（本字段上线前）不下发 —— 缺省时按「无结束时刻」处理。 */
    finished_at?: string
  }
  /** turn_stats: 进行中 turn 的实时读数（后端按秒推送）。前端只显示不计算。
   *  `tool_ms`/`tps`/`ttft_ms` 缺省 = 无该读数（同 `duration` 的语义）。 */
  work_ms?: number
  tool_ms?: number
  tps?: number
  ttft_ms?: number
}

// hydrate 落定前需缓冲的帧：这些会改动消息列表，若抢在 GET /messages 之前建消息，
// 会让 hydrate 因 messages 非空而 bail（丢历史）。replay_start/replay_end 也在其列：
// 页面刷新后若 replay 帧先于 hydrate 落定到达，store 仍空 → suppressReplay 判 false
// → commitReplay 用重建消息（无 dbId）替换 store → replay_end 全量 syncToDb → 无 id
// 文本匹配失败 → INSERT 幽灵行（2026-08-18 计划 P0 根因链 2）。门控后 hydrate 先落定，
// store 已有带 dbId 的权威历史 → replay 被 suppress：内容帧丢弃、不 commitReplay 不
// syncToDb。其余帧不触碰 hydrate 守卫。
export const HYDRATE_GATED_FRAMES: ReadonlySet<ServerFrame['type']> = new Set([
  'session_update',
  'turn_snapshot',
  'turn_state',
  'prompt_done',
  'prompt_error',
  'replay_start',
  'replay_end',
])

const VENDOR_AGENT_PHASE_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['codebuddy.ai/agentPhase', 'phase'],
]

const SESSION_UPDATE_ADAPTERS: ReadonlyArray<{
  match: (obj: Record<string, unknown>) => boolean
  rewrite: (obj: Record<string, unknown>) => Record<string, unknown>
}> = [
  {
    match: (obj) => typeof obj['sessionUpdate'] === 'string',
    rewrite: (obj) => {
      const variant = String(obj['sessionUpdate'])
      const canonicalKey = snakeToPascal(variant)
      const fields: Record<string, unknown> = {}
      for (const k of Object.keys(obj)) if (k !== 'sessionUpdate') fields[k] = obj[k]
      return { [canonicalKey]: fields }
    },
  },
]

/** ACP configOptions 元素 → 前端 ConfigOption（select 拍平 / boolean 双态 / 兼容
 *  current_value 与 currentValue 两种序列化）。
 *  live 帧（ConfigOptionUpdate 通知）与 hydrate 快照（GET /messages 的 configOptions
 *  字段）共用同一解析，保证已结束会话与活会话的配置栏渲染一致（§7 单一真源）。 */
export function parseConfigOptions(raw: unknown): ConfigOption[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((o): o is Record<string, unknown> => !!o && typeof o === 'object')
    .map((o) => {
      const type = o['type']
      const isBoolean = type === 'boolean' || type === 'Boolean'
      const currentValue = String(o['current_value'] ?? o['currentValue'] ?? '')
      let opts: { value: string; name: string }[]
      if (isBoolean) {
        opts = [
          { value: 'true', name: 'On' },
          { value: 'false', name: 'Off' },
        ]
      } else {
        const rawOpts = o['options']
        opts = Array.isArray(rawOpts)
          ? rawOpts
              .filter((op): op is Record<string, unknown> => !!op && typeof op === 'object')
              .map((op) => {
                const description = String(op['description'] ?? '')
                return {
                  value: String(op['value'] ?? ''),
                  name: String(op['name'] ?? op['value'] ?? ''),
                  // description 是可选字段：缺失/空串不落键，与 ACP 的 skip_serializing_none 语义一致
                  ...(description ? { description } : {}),
                }
              })
          : []
      }
      const category = typeof o['category'] === 'string' ? o['category'] : 'other'
      const normalizedValue = isBoolean ? String(currentValue === 'true') : currentValue
      return {
        id: String(o['id'] ?? ''),
        name: String(o['name'] ?? ''),
        category,
        currentValue: normalizedValue,
        options: opts,
      }
    })
    .filter((o) => o.id && o.options.length > 0)
}

function snakeToPascal(s: string): string {
  return s
    .split('_')
    .map((p) => (p ? p[0].toUpperCase() + p.slice(1) : p))
    .join('')
}

function normalizeSessionUpdate(update: unknown): unknown {
  if (!update || typeof update !== 'object') return update
  const obj = update as Record<string, unknown>
  for (const { match, rewrite } of SESSION_UPDATE_ADAPTERS) {
    if (match(obj)) return rewrite(obj)
  }
  return update
}

function extractContentText(content: unknown): string | null {
  if (!content || typeof content !== 'object') return null
  const c = content as Record<string, unknown>
  const textObj = c['Text'] ?? c['text']
  if (textObj && typeof textObj === 'object') {
    const t = (textObj as Record<string, unknown>)['text']
    if (typeof t === 'string') return t
  }
  if (typeof c['text'] === 'string') return c['text']
  return null
}

/**
 * 从 ACP ContentBlock 提取图片（`{type:'image', mimeType, data}`）。
 *
 * 兼容两种序列化形态：线格式（`sessionUpdate` 包装，`type` 小写）与 SDK 值形态
 * （externally-tagged `{Image:{...}}`，turn_snapshot / 原始帧包裹都可能出现）。
 * `mimeType` / `mime_type` 两种键名都认（§8 多实现兼容性）。
 *
 * MIME 走白名单 token：它会被拼进 `data:` URI，不能让外部输入的自由字符串改写
 * URI 结构（S1）。data 只要求非空——解码失败由 `<img>` 自己降级，不在分类层
 * 做昂贵的 base64 校验。
 */
function extractContentImage(content: unknown): { mimeType: string; data: string } | null {
  if (!content || typeof content !== 'object') return null
  const c = content as Record<string, unknown>
  const type = typeof c['type'] === 'string' ? c['type'].toLowerCase() : null
  const wrapped = c['Image'] ?? c['image']
  const raw =
    wrapped && typeof wrapped === 'object'
      ? (wrapped as Record<string, unknown>)
      : type === 'image'
        ? c
        : null
  if (!raw) return null
  const rawData = raw['data']
  const rawMime = raw['mimeType'] ?? raw['mime_type']
  if (typeof rawData !== 'string' || rawData.length === 0) return null
  // 个别实现会把整个 data URI 塞进 `data`（协议要求是裸 base64）；剥掉前缀与
  // MIME 参数，否则拼出的 `data:<mime>;base64,data:...` 必然解码失败。
  // 只匹配前缀（不把数 MB 的 base64 捕获成第二个字符串）。
  const dataUri = /^data:([^;,]+)[^,]*/is.exec(rawData)
  const comma = dataUri ? rawData.indexOf(',') : -1
  if (dataUri && comma < 0) return null
  const data = comma >= 0 ? rawData.slice(comma + 1) : rawData
  if (data.length === 0) return null
  // mimeType 缺失时从 data URI 前缀回退（§8：不把单一实现的行为当协议全部事实）。
  const mimeSource = typeof rawMime === 'string' ? rawMime : dataUri?.[1]
  if (!mimeSource || !isImageMime(mimeSource)) return null
  return { mimeType: mimeSource.split(';', 1)[0].trim(), data }
}

function getVariantInner(obj: Record<string, unknown>, variant: string): Record<string, unknown> | null {
  const inner = obj[variant]
  if (inner && typeof inner === 'object') return inner as Record<string, unknown>
  return null
}

// 工具调用详情严格按 ACP v1 `ToolCall` 协议结构解析（见 agent-client-protocol
// schema v1::tool_call）：`content` 是 ToolCallContent 数组（content / diff /
// terminal），另有 `raw_input` / `raw_output` 原始 JSON。OpenCode 等客户端把
// 文件改动放在 content[].diff（path/oldText/newText），把命令参数放在
// raw_input——这些都不是「content 字符串」，此前漏读导致卡片只剩标题。
// 按 §8 多实现兼容性：依据协议真实字段解析，不臆测上游结构。
function extractToolContent(inner: Record<string, unknown>): string | undefined {
  const parts: string[] = []

  const content = inner['content']
  if (Array.isArray(content)) {
    for (const item of content) {
      if (!item || typeof item !== 'object') continue
      const c = item as Record<string, unknown>
      if (c['type'] === 'diff') {
        parts.push(synthUnifiedDiff(c))
      } else if (c['type'] === 'content') {
        const text = extractContentText(c['content'])
        if (text) parts.push(text)
      } else {
        // 未知 content 变体，兜底序列化其有效载荷
        const payload = c['content'] ?? c['text']
        if (payload && typeof payload === 'object') {
          parts.push(JSON.stringify(payload, null, 2))
        }
      }
    }
  } else if (typeof content === 'string' && content) {
    // 非标准但兼容：个别实现直接给字符串 content
    parts.push(content)
  }

  // diff 优先展示；无 diff 时兜底显示 raw_input / raw_output（工具入参/结果）。
  // 键名同时覆盖 snake_case 与 camelCase：ACP schema serde rename 为 camelCase
  // （permission request 透传即此形态），个别实现/中转层用 snake_case。
  if (parts.length === 0) {
    for (const key of ['raw_input', 'rawInput', 'raw_output', 'rawOutput', 'input', 'arguments', 'params']) {
      const v = inner[key]
      if (v && typeof v === 'object') {
        try {
          parts.push(JSON.stringify(v, null, 2))
        } catch {
          parts.push(String(v))
        }
      }
    }
  }

  return parts.length > 0 ? parts.join('\n\n') : undefined
}

// 把 ACP Diff（path / oldText / newText）合成标准 unified diff 文本，
// 交给已有的 DiffView 彩色渲染。oldText 缺省视为新建文件。
function synthUnifiedDiff(d: Record<string, unknown>): string {
  const path = typeof d['path'] === 'string' ? d['path'] : 'file'
  const oldText = typeof d['oldText'] === 'string' ? d['oldText'] : ''
  const newText = typeof d['newText'] === 'string' ? d['newText'] : ''
  const oldLines = oldText.length ? oldText.split('\n') : []
  const newLines = newText.length ? newText.split('\n') : []
  const oldName = oldLines.length ? path : '/dev/null'
  const newName = newLines.length ? path : '/dev/null'
  const header = `--- ${oldName}\n+++ ${newName}`
  // 极简 unified diff：逐行 +/-，无 hunk 行号（DiffView 仅靠 +/- 着色，
  // 不依赖 @@ 即可识别，见 looksLikeDiff）。
  const body = [
    ...oldLines.map((l) => `-${l}`),
    ...newLines.map((l) => `+${l}`),
  ].join('\n')
  return `${header}\n${body}`
}

// ToolCallLocation 按 ACP schema 是 { path, line? } 对象；个别实现直接给
// 字符串路径。两种形态统一归一为路径字符串数组（§8 多实现兼容性）。
//
// 另有个别实现把一个字符串里的多条路径以 `; ` / `, ` 拼接
// （实测 new-api 会话：`/home/pax/new-api/router;controller` 等多段形态）。
// 整串传给文件读取必然 ENOENT，拆开才能逐条打开。
// 只在「直接给字符串」形态上拆（对象形态的 path 是协议字段，不猜测）；
// 逗号只认「逗号+空白」分隔，避免切坏 `a,b` 这类合法文件名；
// 分号后的片段必须以路径起始符开头（`/`、盘符、`./`、`../`）才认作另一条
// 独立路径，否则保留原文（`;controller` 这类裸相对片段没有可独立打开的语义）。
const LOCATION_SEPARATOR = /;|,\s+/
const LOCATION_PART_START = /^(?:\/|[A-Za-z]:[\\/]|\.\.?[\\/])/

function splitLocationPath(raw: string): string[] {
  const parts = raw.split(LOCATION_SEPARATOR).map((p) => p.trim()).filter(Boolean)
  if (parts.length > 1 && parts.slice(1).every((p) => LOCATION_PART_START.test(p))) {
    return parts
  }
  return [raw.trim()]
}

function extractLocations(inner: Record<string, unknown>): string[] | undefined {
  const raw = inner['locations']
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  for (const l of raw) {
    if (typeof l === 'string') {
      out.push(...splitLocationPath(l))
    } else if (l && typeof l === 'object') {
      const p = (l as Record<string, unknown>)['path']
      if (typeof p === 'string') out.push(p)
    }
  }
  return out.length > 0 ? out : undefined
}

// 解析 RequestPermissionRequest（后端 serde_json::to_value 全量透传）。
// 标准 v1 结构：{ sessionId, toolCall: ToolCallUpdate, options: [...] }，
// toolCall 与 session_update 的 ToolCallUpdate 同构，故复用 extractToolContent
// 提取 diff / content / rawInput 预览；tool_call（snake_case）与顶层
// tool_name/toolName 为非标准实现的回退路径。无预览数据时字段缺省，
// banner 降级为纯文本展示（F01 设计决策 §3.1）。
export function parsePermissionRequest(req: Record<string, unknown>): Omit<PendingPermission, 'id'> {
  const rawOptions = Array.isArray(req['options']) ? req['options'] : []
  const options = rawOptions
    .filter((o): o is Record<string, unknown> => !!o && typeof o === 'object')
    .map((o) => ({
      option_id: String(o['optionId'] ?? o['option_id'] ?? ''),
      kind: String(o['kind'] ?? ''),
      name: typeof o['name'] === 'string' ? o['name'] : undefined,
    }))
  const tcRaw = req['toolCall'] ?? req['tool_call']
  const toolCall = tcRaw && typeof tcRaw === 'object' ? (tcRaw as Record<string, unknown>) : null
  const title = typeof toolCall?.['title'] === 'string' && toolCall['title'] ? (toolCall['title'] as string) : undefined
  const toolName = title
    ?? (typeof req['tool_name'] === 'string' ? (req['tool_name'] as string) : undefined)
    ?? (typeof req['toolName'] === 'string' ? (req['toolName'] as string) : undefined)
  const toolKind = typeof toolCall?.['kind'] === 'string' ? (toolCall['kind'] as string) : undefined
  const content = toolCall ? extractToolContent(toolCall) : undefined
  const locations = toolCall ? extractLocations(toolCall) : undefined
  return { options, toolName, toolKind, content, locations }
}

// --- Todo / task-list detection (非 ACP 标准，各 agent 私有约定) ---
//
// 按 §8 多实现兼容性：不绑定某个 agent 的字段名，而是按「内容形态」识别，
// 并对 status / priority 做显式回退，以兼容不同上游的差异：
//   - OpenCode 把 todos 当作工具调用，payload 为 JSON 数组，元素含
//     { content, status: in_progress|pending, priority: high|medium }；
//   - 其它 agent 可能把数组放在 todos / tasks / items / raw_input / raw_output，
//     或用不同的 status 文案（doing / done）。均在此统一归一。
import type { TodoEntry, TodoStatus, TodoPriority } from '../stores/chatStore'

const TODO_ARRAY_FIELDS = ['todos', 'tasks', 'items', 'todo_list', 'task_list', 'content', 'raw_input', 'raw_output']

function normalizeTodoStatus(raw: unknown): TodoStatus {
  if (typeof raw !== 'string') return 'pending'
  const s = raw.toLowerCase().trim()
  if (s === 'in_progress' || s === 'in progress' || s === 'active' || s === 'doing' || s === 'started') return 'in_progress'
  if (s === 'completed' || s === 'done' || s === 'finished' || s === 'complete') return 'completed'
  return 'pending'
}

function normalizeTodoPriority(raw: unknown): TodoPriority {
  if (typeof raw !== 'string') return 'medium'
  const p = raw.toLowerCase().trim()
  if (p === 'high' || p === 'urgent' || p === 'critical') return 'high'
  if (p === 'low' || p === 'minor') return 'low'
  return 'medium'
}

// 从任意值里尝试解析出 todo 数组；识别不出返回 null（调用方回落为普通工具卡片）。
function parseTodoEntries(value: unknown): TodoEntry[] | null {
  if (Array.isArray(value)) {
    // value is already an array, proceed below
  } else if (typeof value === 'string') {
    const trimmed = value.trim()
    // 形如 "3 todos" 的计数描述不是清单，跳过；只解析 JSON 数组。
    if (!trimmed.startsWith('[')) return null
    try {
      const parsed = JSON.parse(trimmed)
      if (!Array.isArray(parsed)) return null
      value = parsed
    } catch {
      return null
    }
  } else {
    return null
  }
  const arr = value as unknown[]
  if (arr.length === 0) return null
  // 必须至少有一个元素具备 todo 形态（content 字符串 + status 字段），否则不算 todo。
  const looksLikeTodo = (arr as unknown[]).some(
    (e) => !!e && typeof e === 'object' && typeof (e as Record<string, unknown>)['content'] === 'string' && 'status' in (e as Record<string, unknown>),
  )
  if (!looksLikeTodo) return null
  return (arr as unknown[])
    .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
    .map((e) => ({
      content: typeof e['content'] === 'string' ? e['content'] : String(e['content'] ?? ''),
      status: normalizeTodoStatus(e['status']),
      priority: normalizeTodoPriority(e['priority'] ?? e['importance']),
    }))
}

function extractTodoList(inner: Record<string, unknown>): TodoEntry[] | null {
  // 先把所有候选字段(含 content/raw_input/raw_output)尝试直接解析。
  for (const field of TODO_ARRAY_FIELDS) {
    const v = inner[field]
    if (v === undefined || v === null) continue
    const entries = parseTodoEntries(v)
    if (entries) return entries
  }
  // 候选字段若本身是对象（如 raw_input: { todos: [...] }），递归一层找数组值，
  // 以兼容把 todo 数组包在入参对象里的上游（不绑定字段名）。
  for (const field of ['raw_input', 'raw_output', 'input', 'arguments', 'params', 'content']) {
    const v = inner[field]
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const val of Object.values(v as Record<string, unknown>)) {
        const entries = parseTodoEntries(val)
        if (entries) return entries
      }
    }
  }
  // 兜底：直接是数组（不带外层字段名）。
  return parseTodoEntries(inner)
}

// --- Classifier ---

// `SessionUpdateAction` 类型已移至 chatStore（供 applyReplayBatch 复用）。

const DROP_VARIANTS: ReadonlySet<string> = new Set([
  'SessionInfoUpdate', 'session_info_update',
])

const TOOL_VARIANTS: ReadonlySet<string> = new Set([
  'ToolCall', 'tool_call',
  'ToolCallUpdate', 'tool_call_update',
])

const THOUGHT_VARIANTS: ReadonlySet<string> = new Set([
  'AgentThoughtChunk', 'agent_thought_chunk',
])

// Claude 适配器在 session/load 重放时会把 transcript 里的内部标记当作
// `user_message_chunk` 回放（上游压缩续写的摘要、用户中断标记）。它们不是用户
// 发过的消息：落进 store 会被后续 replay sync 写成多余的 user 行（正式库
// 1e0b6777 / 50f5f430 实测）。只认已确认的 Claude 形态（§8 多实现兼容：其它
// 实现的注入文案不在猜测范围内，未知内容仍按原样保留）。
const COMPACTION_CONTINUATION_PREFIX =
  'This session is being continued from a previous conversation that ran out of context'
const SYNTHETIC_INTERRUPT_MARKERS: ReadonlySet<string> = new Set([
  '[Request interrupted by user]',
  '[Request interrupted by user for tool use]',
])

function isSyntheticReplayUserText(text: string): boolean {
  const trimmed = text.trim()
  return (
    trimmed.startsWith(COMPACTION_CONTINUATION_PREFIX) ||
    SYNTHETIC_INTERRUPT_MARKERS.has(trimmed)
  )
}

function classifySessionUpdate(
  update: unknown,
  filterSyntheticUserReplay = false,
): SessionUpdateAction {
  if (!update || typeof update !== 'object') return { kind: 'drop' }
  const obj = update as Record<string, unknown>

  // AgentMessageChunk → text / image
  const msgChunk = getVariantInner(obj, 'AgentMessageChunk')
  if (msgChunk) {
    const text = extractContentText(msgChunk['content']) ?? (typeof msgChunk['text'] === 'string' ? msgChunk['text'] : null)
    if (text !== null) return { kind: 'appendText', text }
    // 图片块是 agent 的可见输出（如截图/生成图）。此前没有分支接住它，会一路
    // 落到末尾的 pushSystem，在聊天流里多出一条 `[AgentMessageChunk]` 而图片消失。
    const image = extractContentImage(msgChunk['content'])
    if (image) return { kind: 'appendImage', ...image }
  }

  // UserMessageChunk → user message (ACP replay)
  const userMsgChunk = getVariantInner(obj, 'UserMessageChunk')
  if (userMsgChunk) {
    const rawMessageId = userMsgChunk['messageId']
    const messageId =
      typeof rawMessageId === 'string' && rawMessageId.length > 0 ? rawMessageId : undefined
    const text = extractContentText(userMsgChunk['content']) ?? (typeof userMsgChunk['text'] === 'string' ? userMsgChunk['text'] : null)
    if (text !== null) {
      // 合成文本只在 session/load 重放期间丢弃：live 帧与 RAW 历史解码仍原样保留，
      // 避免正常用户消息恰好以该前缀开头时被误删。
      if (filterSyntheticUserReplay && isSyntheticReplayUserText(text)) return { kind: 'drop' }
      return { kind: 'addUserMessage', text, messageId }
    }
    // 用户图片附件随重放以独立 image content block 回放（同 messageId，由 store 合并）。
    // 此前没有分支接住它，会一路落到末尾 pushSystem 生成 `[UserMessageChunk]` 假消息。
    const image = extractContentImage(userMsgChunk['content'])
    if (image) return { kind: 'addUserMessage', text: '', messageId, image }
    // 其它不认识的 content（如 resource_link）同样是重放内容而非系统事件：丢弃，
    // 不能变成 SYSTEM 气泡。
    return { kind: 'drop' }
  }

  // AgentThoughtChunk → thought
  const keys = Object.keys(obj)
  const variant = keys.length === 1 ? keys[0] : 'update'
  if (THOUGHT_VARIANTS.has(variant)) {
    const inner = getVariantInner(obj, variant) ?? obj
    const text = extractContentText(inner['content']) ?? (typeof inner['text'] === 'string' ? inner['text'] : null)
    if (text !== null) return { kind: 'appendThought', text }
  }

  // Vendor meta → mode。`_meta` 可能在顶层（variant 未包装）或单键 variant 的
  // inner 里（`sessionUpdate` 线格式经 `normalizeSessionUpdate` 包装后）。
  const innerMeta =
    keys.length === 1 && obj[keys[0]] && typeof obj[keys[0]] === 'object'
      ? (obj[keys[0]] as Record<string, unknown>)['_meta']
      : undefined
  const meta = obj['_meta'] ?? innerMeta
  if (meta && typeof meta === 'object') {
    // 宿主内联的 mid-turn SYSTEM 告知（后端 `TurnAccumulator::append_host_update`）。
    // 它藏在 `session_info_update` 的 `_meta.omnitermSystem` 里，必须在 vendor
    // 解析与最终 `pushSystem(variant)` 兜底之前识别，否则会被当成
    // `session_info_update` 丢掉。
    const omniSystem = (meta as Record<string, unknown>)['omnitermSystem']
    if (omniSystem && typeof omniSystem === 'object') {
      const o = omniSystem as Record<string, unknown>
      if (typeof o['label'] === 'string') {
        return {
          kind: 'appendSystemBlock',
          label: o['label'],
          detail:
            o['detail'] && typeof o['detail'] === 'object'
              ? (o['detail'] as SystemBlockDetail)
              : undefined,
          noticeId: typeof o['id'] === 'string' ? o['id'] : undefined,
        }
      }
    }
    for (const [metaKey, phaseField] of VENDOR_AGENT_PHASE_KEYS) {
      const block = (meta as Record<string, unknown>)[metaKey]
      if (block && typeof block === 'object') {
        const phase = (block as Record<string, unknown>)[phaseField]
        if (typeof phase === 'string') return { kind: 'setMode', mode: phase }
      }
    }
  }

  // CurrentModeUpdate
  if (variant === 'CurrentModeUpdate' || variant === 'current_mode_update') {
    // ACP v1 的线格式字段是 `currentModeId`（SessionUpdate::CurrentModeUpdate，
    // camelCase）；早期实现/旧测试用 `mode`。只认 `mode` 会让状态通知落到末尾的
    // `pushSystem` 兜底——live 列表多出一条 SYSTEM 消息、assistant 尾部被打断，
    // 同一 turn 被拆成多条消息后，前一条的尾随过程块永远露在折叠容器外
    // （2026-10-20 用户报告的「一段运行过程未折叠」即由此触发）。
    const inner = getVariantInner(obj, variant) ?? obj
    const mode =
      typeof inner['mode'] === 'string'
        ? inner['mode']
        : typeof inner['currentModeId'] === 'string'
          ? inner['currentModeId']
          : typeof inner['current_mode_id'] === 'string'
            ? inner['current_mode_id']
            : undefined
    if (mode) return { kind: 'setMode', mode }
    // 形状不认识 = 状态类通知，不是内容：丢弃，绝不渲染成 SYSTEM 消息。
    return { kind: 'drop' }
  }

  // ToolCall / ToolCallUpdate — both upsert by toolCallId. ToolCallUpdate is a
  // partial event: title/status are usually absent, so emit them as undefined and
  // let the store merge into the existing card rather than fan out into
  // [ToolCallUpdate] system chips.
  if (TOOL_VARIANTS.has(variant)) {
    const inner = getVariantInner(obj, variant) ?? obj
    const titleRaw = inner['title'] ?? inner['name'] ?? inner['toolName']
    const title = typeof titleRaw === 'string' && titleRaw ? titleRaw : undefined
    const idRaw = inner['toolCallId']
    const toolCallId = typeof idRaw === 'string' && idRaw ? idRaw : title
    if (toolCallId) {
      const statusRaw = inner['status']
      const status = typeof statusRaw === 'string' ? statusRaw : undefined
      const toolKind = typeof inner['kind'] === 'string' ? inner['kind'] : undefined
      const content = extractToolContent(inner)
      const locations = extractLocations(inner)
      // 工具调用内容若形如任务清单（todos / tasks），语义化为 TodoBlock，
      // 而非把 JSON 数组塞进普通工具卡片。识别失败则回落为普通工具调用。
      const todos = extractTodoList(inner)
      if (todos) {
        return { kind: 'setTodos', title, entries: todos }
      }
      // DEV 诊断：标题疑似 todo（"N todos"）却未识别，打印原始结构定位字段。
      if (import.meta.env.DEV && title && /\btodos?\b/i.test(title)) {
        console.debug('[ACP todo?] raw inner keys:', Object.keys(inner), '| sample:', JSON.stringify(inner).slice(0, 600))
      }
      return { kind: 'upsertTool', toolCallId, title, status, toolKind, content, locations }
    }
  }

  // Plan
  if (variant === 'Plan' || variant === 'plan') {
    const inner = getVariantInner(obj, variant) ?? obj
    const rawEntries = inner['entries']
    if (Array.isArray(rawEntries)) {
      const entries: PlanEntry[] = rawEntries
        .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
        .map((e) => ({
          content: typeof e['content'] === 'string' ? e['content'] : String(e['content'] ?? ''),
          status: e['status'] === 'completed' ? 'completed'
            : e['status'] === 'in_progress' ? 'in_progress'
            : 'pending',
        }))
      if (entries.length > 0) return { kind: 'setPlan', entries }
    }
  }

  // UsageUpdate
  if (variant === 'UsageUpdate' || variant === 'usage_update') {
    const inner = getVariantInner(obj, variant) ?? obj
    return { kind: 'setUsage', usage: inner }
  }

  // AvailableCommandsUpdate
  if (variant === 'AvailableCommandsUpdate' || variant === 'available_commands_update') {
    const inner = getVariantInner(obj, variant) ?? obj
    const rawCmds = inner['commands'] ?? inner['availableCommands']
    if (Array.isArray(rawCmds)) {
      const commands: SlashCommand[] = rawCmds
        .filter((c): c is Record<string, unknown> => !!c && typeof c === 'object')
        .map((c) => {
          const input = c['input'] as Record<string, unknown> | undefined
          return {
            name: String(c['name'] ?? ''),
            description: String(c['description'] ?? ''),
            hint: input && typeof input['hint'] === 'string' ? (input['hint'] as string) : undefined,
          }
        })
        .filter((c) => c.name)
      return { kind: 'setCommands', commands }
    }
    return { kind: 'drop' }
  }

  // ConfigOptionUpdate — ACP flattens `kind` (tag="type") into the option object,
  // so a select reads { id, name, category, type:"select", currentValue, options }.
  if (variant === 'ConfigOptionUpdate' || variant === 'config_option_update') {
    const inner = getVariantInner(obj, variant) ?? obj
    const rawOptions = inner['config_options'] ?? inner['configOptions']
    if (Array.isArray(rawOptions)) {
      return { kind: 'setConfigOptions', options: parseConfigOptions(rawOptions) }
    }
    return { kind: 'drop' }
  }

  if (DROP_VARIANTS.has(variant)) return { kind: 'drop' }

  return { kind: 'pushSystem', label: variant }
}

// --- Stored-frame decoding ---
//
// 后端把进行中/已完成的 assistant turn 以 `{"v":1,"frames":[<update>,...]}` 原始帧
// 包裹持久化（见 turn_accumulator.rs），而非 cooked ContentBlock[]。DB hydrate 与
// turn_snapshot 都要把这些原始帧还原成 blocks——复用同一套 live 分类器，杜绝
// TS/Rust 双份分类逻辑（AGENTS.md §8 / 禁 Copy-Paste）。

// 与后端 turn_accumulator 快照帧总数上界一致（改后端常量须同步）：
// MAX_FRAMES(2000 非 pin) + MAX_PINNED_NOTICES(64) + MAX_TURN_IMAGES(64 侧存图片)。
const BACKEND_MAX_FRAMES = 2000
const BACKEND_MAX_PINNED_NOTICES = 64
const BACKEND_MAX_TURN_IMAGES = 64
/** 只解码最近 N 帧：防御存量超大 blocks（修复前长 turn 可累积数万帧、上百 MB）在
 *  hydrate 时逐帧分类卡死浏览器；截断过低会把快照里 seq 最靠前的侧存图片裁掉
 *  （长 turn 丢旧图）。文本完整性由消息的 text 字段兜底。 */
export const MAX_BLOCKS_FRAMES =
  BACKEND_MAX_FRAMES + BACKEND_MAX_PINNED_NOTICES + BACKEND_MAX_TURN_IMAGES

/**
 * 后端累积器帧窗口按字节/帧数双限界、从头部驱逐（turn_accumulator.rs MAX_BLOCKS_BYTES），
 * 流式中刷新时早期正文只活在 text 列里。窗口帧重建出的正文（appendText 拼接）若恰好是
 * 全量 text 的精确后缀，差集即被驱逐的前缀，补成纯文本块。
 *
 * 单一守卫 `endsWith` 即充分：text 被 BoundedText 头尾折叠时，窗口 text 若仍是渲染值的
 * 后缀则照补——前缀带上用户可读的「已省略 N 字符」标记，text 列是唯一真相源；尾窗摊还
 * 修剪裁掉了比帧窗口更少的正文、或 text 语义漂移（见 2026-08-18 幽灵行根因 3）时后缀
 * 失配 → 不补。宁缺勿错：绝不补出错序/重复内容。appendText 取自与后端 agent_message_text
 * 同源的 AgentMessageChunk 分类，失配由守卫兜底。
 */
function prependEvictedProse(blocks: ContentBlock[], actions: SessionUpdateAction[], fullText: string | undefined): ContentBlock[] {
  if (!fullText || blocks.length === 0) return blocks
  let windowText = ''
  for (const a of actions) {
    if (a.kind === 'appendText') windowText += a.text
  }
  if (!fullText.endsWith(windowText)) return blocks
  const prefix = fullText.slice(0, fullText.length - windowText.length)
  if (!prefix.trim()) return blocks
  return [{ type: 'text', text: prefix }, ...blocks]
}

/** 把 `{"v":1,"frames":[...]}` 原始帧包裹还原成结构化 blocks（分类 → buildReplayMessages）。
 *  传入后端全量 `text`（hydrate 的 text 列 / turn_snapshot 的 text）时补被驱逐的正文前缀。 */
/** 重放中只同步状态、不进入消息列表的 action（suppress 与 overflow 分支共用）。 */
function isReplayStateSyncAction(action: SessionUpdateAction): boolean {
  return (
    action.kind === 'setConfigOptions' ||
    action.kind === 'setCommands' ||
    action.kind === 'setMode' ||
    action.kind === 'setUsage'
  )
}

function rawFramesToBlocks(wrapperJson: string, fullText?: string): ContentBlock[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(wrapperJson)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object') return []
  const frames = (parsed as Record<string, unknown>)['frames']
  if (!Array.isArray(frames)) return []
  const recent = frames.slice(-MAX_BLOCKS_FRAMES)
  const actions = recent.map((f) => classifySessionUpdate(normalizeSessionUpdate(f)))
  const blocks = buildReplayMessages(actions).flatMap((m) => m.blocks)
  return prependEvictedProse(blocks, actions, fullText)
}

/** 判定已 parse 的值是否为后端累积器的原始帧包裹形态（`{"v":1,"frames":[...]}`）。
 *  判定本身是纯 JSON 形状检查，与解码无关，故住在 `utils/storedMessages.ts`
 *  （hydrate 转换与导出转换都要用它，且 `utils/` 不反向依赖 `hooks/`）。 */

/** hydrate 入口：cooked 数组原样返回；原始帧包裹解码；未知形状返回 null（调用方回退纯文本）。
 *  `fullText` 为后端全量 text 列：RAW 包裹解码时用于补被驱逐的正文前缀（见 prependEvictedProse）。 */
export function decodeStoredBlocks(raw: string, fullText?: string): ContentBlock[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (Array.isArray(parsed)) return parsed as ContentBlock[]
  if (isFrameWrapperParsed(parsed)) {
    return rawFramesToBlocks(raw, fullText)
  }
  return null
}

// --- Hook ---

export function useAcpChat({ sessionId }: UseAcpChatOptions): UseAcpChatResult {
  const { t } = useTranslation()
  const [connectionState, setConnectionState] = useState<AcpConnectionState>('disconnected')
  const wsRef = useRef<WebSocket | null>(null)
  const sessionIdRef = useRef<string | null>(null)
  sessionIdRef.current = sessionId
  const isReplaying = useRef(false)
  const suppressReplay = useRef(false)
  const isManualRestore = useRef(false)
  // 手动恢复被断线打断后的自动续传（见 MAX_MANUAL_RESTORE_RETRIES）：
  // pending = 下一次 onopen 要补发 load_session；retry = 已重试次数。
  const pendingRestoreRetry = useRef(false)
  const restoreRetry = useRef(0)
  // 重放 staging 缓冲：重放帧全部攒在这里（不进渲染态），replay_end 时非空才
  // 原子提交（双缓冲）。重放失败/为空时丢弃，现有消息不受影响。有界（条数 +
  // UTF-8 字节，见 utils/replayBuffer.ts）：超限清空并置 overflowed，replay_end
  // 保留现有消息并显式告知，避免外部回放把内存/主线程拖垮（§P1）。
  const replayBuffer = useRef(new ReplayBuffer())
  // 手动恢复（`session/load`）重放开始前的**基线快照**：hydrate 已有 dbId 的 DB 行。
  // 手动恢复时 suppressReplay 恒为 false（DB 快照可能缺 thought/tool 块，必须让重放
  // 覆盖），replay_end 必走 commitReplay —— store 被从空白重建，hydrate 行的 dbId 全部
  // 丢失，随后的全量 syncToDb 只能发无 id 载荷，后端文本匹配因语义漂移必然失配 →
  // INSERT 重复 assistant 行（2026-09-19 计划 D4 / P1）。此快照让 replay_end 能把
  // 重放消息按 dbId 认回已在库里的行（见 alignReplaySyncPayload）。
  //
  // 为什么在这里快照而不是别处：replay_start 早于任何重放内容帧到达，此时 store 仍是
  // hydrate 的权威历史（commitReplay 尚未执行）；且 replay_start/replay_end 都在
  // HYDRATE_GATED_FRAMES 里，hydrate 必先落定，保证这里读到的就是带 dbId 的行。
  // ref 自身的边界见文件末尾「基线 ref 的有界性（P1）」；对齐扫描的显式预算
  // （ALIGN_SCAN_BUDGET）在 chatStore，与后端分页上限同量级。
  const manualReplayBaseline = useRef<ChatMessage[]>([])
  // 实时流式缓冲：文本/thinking chunk 高频到达时，攒进同一动画帧一次性提交，
  // 把「每 chunk 一次重渲染」降为「每帧最多一次」——IDE 文本流应有的朴素节流，
  // 非特效：输出速度不变，只是合并提交。工具/plan/权限等结构性 action 仍即时生效。
  //
  // 限界与合并规则在 `utils/liveBuffer.ts`（P1：条数 + 字节双上限，越界即 flush）。
  // 为何必须有上限：隐藏页/后台标签**不派发 rAF**，而 WS 消息照常投递——离开浏览器
  // 一小时，缓冲就累积一小时，回来时第一个 rAF 一次性提交上万条 action，
  // `applyActionsToMessages` 每个 action 全量浅拷贝 messages，主线程阻塞数秒。
  const liveBuffer = useRef(new LiveBuffer())
  // 图片缩略图任务：有界队列 + 小并发（P1/P4：张数与体积由 agent 决定）。
  // 只用于并发/字节预算；落库不等待它们——prompt_done / replay_end 立即回写，
  // 缩略图完成后再按 imageId 补写（见 attachImageThumb）。
  const thumbQueue = useRef<Array<{ bytes: number; job: () => Promise<void> }>>([])
  const thumbActive = useRef(0)
  const thumbPendingBytes = useRef(0)
  // 本 turn 已保留的图片张数/字节（turn_state active 与 prompt 终态重置）。
  const turnImageBudget = useRef({ count: 0, bytes: 0 })
  // replay 的写回快照：replay_end 先立即写回一次，之后迟到的缩略图仍能按同一
  // id 快照 + baseline 补写（不做首次写前的等待）。
  const replaySync = useRef<{
    sid: string
    ids: Set<string>
    baseline: ChatMessage[]
    wasManual: boolean
    retries: number
    failureNotified: boolean
  } | null>(null)
  const replayResyncTimer = useRef<number | null>(null)
  // 已定稿 turn 的 id 快照（rowId -> 会话 + 本 turn 消息 id）：迟到的缩略图回填后
  // 据此重同步该行。有界（MAX_COMPLETED_TURN_SYNCS），按插入序淘汰最旧。
  const completedTurnSyncs = useRef(new Map<string, { sid: string; ids: Set<string> }>())
  const resyncTimers = useRef(new Map<string, number>())
  const liveRaf = useRef<number | null>(null)
  // 重连续接：进行中 turn 的 seq 高水位。收到 turn_snapshot 或 live session_update
  // 时推高；prompt_done/turn_state(inactive) 清空。subscribe-before-snapshot 造成的
  // 重叠帧（seq<=水位）据此丢弃，避免重复渲染（见 §4 对账）。
  const inProgressSeq = useRef<number | null>(null)
  // 中途加入且快照不完整标记：收到 turn_snapshot 且 complete !== true 时置位。此时
  // store 的在建消息只含后端帧窗口残片（早期结构帧已被驱逐），终态 cooked 回写会用
  // 残缺 blocks 覆盖 DB 行、把早期内容永久固化丢失——故该 turn 的回写被跳过。
  // complete === true 的快照覆盖整轮结构（含图片侧存），回写照常进行，图片得以落库。
  const joinedMidTurn = useRef(false)
  // 崩溃看护与 dispatch_prompt Err 并发收尾时，可能收到同一 turn 的两条 prompt_error
  // （其中一条可能因竞速 finalize 输掉而缺 row_id）。首个无 row_id 错误先把本 turn 的
  // 消息 id 快照记在这里，后续带 row_id 的错误仍能据此完成 cooked 回写（markError 已
  // 把 streaming 清掉，turnSyncMessageIds 此时找不到目标）。单槽、随新 turn/终态复位。
  const pendingErrorTurnIds = useRef<{
    sid: string
    ids: string[]
    skip: boolean
  } | null>(null)
  // hydrate 门控：ChatView 的 GET /messages 落定前，把会影响消息列表的帧（turn_snapshot
  // /session_update/turn_state/prompt_*）攒在此缓冲，避免抢在 hydrate 之前建消息导致
  // hydrate 因 messages 非空而 bail（丢历史）。落定后按序回放。重连（无 remount）时
  // hydrated 已 true，帧即时派发不入缓冲。**有界**（PRE_HYDRATE_MAX_FRAMES/BYTES，
  // 2026-10-10 计划 ⑨a）：窗口 = 一次 GET 在飞，但 agent 高频输出 × 大页面 hydrate 慢
  // 时帧数无自然上限；越界丢最旧并置 needsCatchUp（内容从 DB 找回，见常量注释）。
  const preHydrateBuffer = useRef<{ frame: ServerFrame; bytes: number }[]>([])
  const preHydrateBytesRef = useRef(0)
  const hydratedRef = useRef(false)
  // 本次连接见过的审批 id（permission_request 帧累计）：permissions_synced 到达时
  // 用它对账——队列里不在集合内的 banner 是错过 resolved 广播的陈旧项，清除。
  const permIdsThisConnect = useRef<Set<string>>(new Set())
  // 本次连接已解决、但可能尚未见过对应请求帧的审批 id（tombstone，resolve 优先语义）：
  // `permission_resolved` 可能先于 `permission_request` 到达——两帧经后端两条独立
  // 广播通道 + 两个转发任务送达，无顺序保证（auto+「总是」档请求到达即自动应答，
  // 倒置窗口成为常态）。迟到的请求帧命中此集合时直接丢弃，否则会铸出永不清除的
  // 幽灵 banner（并残留 decision 提醒与 turn waiting 态）。随重连清空（新连接的
  // 重放/对账是权威）；上限见 MAX_RESOLVED_PERMISSION_TOMBSTONES。
  const resolvedPermIds = useRef<Set<string>>(new Set())
  const frameHandlerRef = useRef<((frame: ServerFrame) => void) | null>(null)
  const attention = useAttention()

  // ChatView hydrate 落定信号（每会话），用于放行 preHydrateBuffer。
  const hydrated = useChatStore((s) => (sessionId ? s.states[sessionId]?.hydrated : false) ?? false)

  const flushLiveBuffer = useCallback((sid?: string) => {
    liveRaf.current = null
    // 显式传 sid 时以它为准（2026-10-10 计划 ⑨b）：ws 生命周期 effect 的 cleanup
    // 里 sessionIdRef.current 已被 render 赋成新会话——此刻缓冲里积压的是**旧**
    // 会话的动作，落到旧会话的 store 才正确（ref 会把它们错投进新会话）。
    const target = sid ?? sessionIdRef.current
    if (!target) return
    // 空缓冲直接返回：兜底定时器每秒都会打到这里（隐藏页 rAF 停摆期间），
    // 不该为此付出一次 store 读取与空数组分配。
    if (liveBuffer.current.isEmpty()) return
    const batch = liveBuffer.current.take()
    useChatStore.getState().applyReplayBatch(target, batch)
  }, [])

  /** 入队一条实时动作。越界（条数/字节）时立即提交，不等下一个 rAF——
   *  隐藏页没有 rAF，兜底定时器也可能被浏览器节流到 1/min，只有「越界即 flush」
   *  能保证缓冲不随离开时长无限增长。 */
  const pushLiveAction = useCallback((action: SessionUpdateAction) => {
    if (liveBuffer.current.push(action)) flushLiveBuffer()
  }, [flushLiveBuffer])

  // 终止进行中的重放：丢弃 staging 已攒帧，复位全部重放状态，保留现有消息。
  // 两个调用点：① 后端以 error 帧代替 replay_end（load_failed）；② 重放期间 WS
  // 断开——replay_end 只会发进已死的旧连接，若不复位，重连后 isReplaying 仍为
  // true，所有 live 帧被无限期攒进 staging 永不提交，聊天界面冻结。
  // 基线快照一并清掉：失败的恢复不得把陈旧 baseline 泄漏给下一次成功恢复——
  // 那样下一次会把重放消息按上一轮的 dbId 对齐，UPDATE 到语义无关的行上。
  const abortReplay = useCallback((sid: string) => {
    if (!isReplaying.current) return
    isReplaying.current = false
    suppressReplay.current = false
    isManualRestore.current = false
    replayBuffer.current.reset()
    manualReplayBaseline.current = []
    replaySync.current = null
    if (replayResyncTimer.current !== null) {
      window.clearTimeout(replayResyncTimer.current)
      replayResyncTimer.current = null
    }
    useChatStore.getState().setReplaying(sid, false)
  }, [])

  // 把当前 store 的完整消息（含结构化 blocks）写回 DB，刷新后可还原。
  // 不再合并相邻 assistant——每条消息独立对应一行，与实时 insert_message 粒度一致，
  // 确保 sync_messages 的 (session, role, text) 去重能精确命中并 UPDATE blocks。
  // 过滤规则（undelivered 跳过、只 user/assistant 入库）抽到 chatStore.messagesToSyncPayload
  // 纯函数里，便于单测。POST 本体是共享入口 utils/syncMessages.ts（ChatView 的
  // 聚焦补拉 RAW 收敛也走它），此处只是包一层 useCallback 稳定引用。
  const postSync = useCallback((sid: string, payload: SyncMessagePayload[]): Promise<boolean> => {
    return postSyncPayload(sid, payload)
  }, [])

  // turn 结束时把本 turn 的 **cooked** blocks 回写到后端累积器建的那一行。
  //
  // 为什么要回写：后端落的是原始 ACP 帧（`{"v":1,"frames":[...]}`），而 cook 会把同一
  // toolCallId 的上千个 tool_call_update 折叠成一个 tool_call，每帧重复携带的 rawInput
  // 副本只剩一份——实测同库 cooked 行最大 114KB，未被覆盖的原始帧行达 9,150,950 字符。
  // 前端 cook 不是重复劳动，而是唯一的体积收敛路径（此前注释「前端不再回写」的前提
  // 「后端已落库」成立，但两者体积差两个数量级，见计划 D2）。窗口上限
  // （MAX_BLOCKS_BYTES / MAX_FRAME_BYTES）仍是必需兜底：前端不在线时无人 cook。
  //
  // 为什么按 id 快照而非 streaming 标记：prompt_done 需要先 markDone（否则
  // 「工作中」收不了尾），而 markDone 会清掉 streaming；用 markDone 前取的消息 id
  // 快照重建载荷。首次回写**立即**执行（不等待缩略图：延迟写会让聚焦补拉的消息
  // 替换从 id 层面击穿快照），迟到的缩略图到达后按同一快照再写一次该行。
  const syncTurnByIds = useCallback(
    (sid: string, rowId: string, ids: ReadonlySet<string>): Promise<boolean> => {
      const msgs = useChatStore.getState().states[sid]?.messages ?? []
      // 补偿写回前再核对快照：若 store 的消息已被 hydrate / 聚焦补拉替换（id 变化
      // 或消失），只写剩余 id 会得到「部分 turn」并覆盖整行——宁可不写。首次回写
      // 已在替换发生前完成，且补拉的 RAW 收敛会处理该行。
      const present = new Set(msgs.map((m) => m.id))
      for (const id of ids) if (!present.has(id)) return Promise.resolve(true)
      const payload = turnToSyncPayloadByIds(msgs, rowId, ids)
      if (payload.length === 0) return Promise.resolve(true)
      return postSync(sid, payload)
    },
    [postSync],
  )

  useEffect(() => {
    if (!sessionId) {
      setConnectionState('disconnected')
      return
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${proto}//${window.location.host}/api/v1/ws/acp/${encodeURIComponent(sessionId)}`

    // 自动重连脚手架：unmounted 区分「主动拆除」（session 切换 / 组件卸载）与网络断开；
    // retry 驱动指数退避（1→2→4→8…→cap 30s），onopen 成功归零。重连复用同一 dispatchFrame
    // 与 store（无 remount），进行中 turn 由后端 turn_snapshot / turn_state 无缝续接，
    // 故重连不重发 load_session（保持手动 restore）。见计划 §5。
    let unmounted = false
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let retry = 0
    // 隐藏期断连的延后重连标记：页面不可见时不排退避定时器（省资源口径同
    // useTerminal「聚焦才重连」），挂起等用户回来由下方 resume 监听补连。
    let reconnectDeferred = false

    // ── 心跳（半开连接检测） ──
    // 为何需要：ACP WS 两端原本没有任何保活字节，空闲连接 ~125s 被隧道/承载网重置，
    // 形态是 ResetWithoutClosingHandshake；而冻结页（移动端切后台 / bfcache）**不补派
    // onclose** —— 前端于是握着一条已死的 socket 而不自知，`sendPrompt` 见
    // `readyState !== OPEN` 直接静默 return：用户打字毫无反应，即「假死」。
    // 连续 N 个周期收不到 pong 即主动 close，让 onclose 走既有退避重连自愈。
    //
    // 页面隐藏即停发并清零计数：隐藏页定时器被节流（Chrome 5 分钟后 1/min、iOS 直接
    // 挂起），把「节流」误判成「半开」会白拆连接；移动后台白跑握手也是纯电量浪费。
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null
    let missedPongs = 0

    const stopHeartbeat = () => {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = null
      }
    }

    const startHeartbeat = (ws: WebSocket) => {
      stopHeartbeat()
      missedPongs = 0
      heartbeatTimer = setInterval(() => {
        if (document.hidden) {
          // 隐藏期暂停：不计 missed（节流不等于半开），也不发字节。
          missedPongs = 0
          return
        }
        if (ws.readyState !== WebSocket.OPEN) return
        try {
          ws.send(JSON.stringify({ type: 'ping' }))
        } catch {
          // 发送即抛 = 底层连接已坏；onclose 会跟进，这里不重复处置。
          return
        }
        missedPongs += 1
        if (missedPongs >= HEARTBEAT_MAX_MISSED) {
          // 半开：TCP 还可能被对端 ACK，但 WS 已死（空闲重置 / 网络切换）。
          // close() 是幂等的，重连由 onclose 统一调度（避免两条路径同时重连）。
          ws.close()
        }
      }, HEARTBEAT_INTERVAL_MS)
    }

    // 帧派发核心：live 路径与 preHydrateBuffer 回放共用。挂到 ref 供 hydrated 落定
    // 后的 flush effect 调用（闭包捕获当前连接的 ws）。
    /** 请求一次 rAF 批提交（已排定则不重复排）。 */
    const scheduleLiveFlush = () => {
      // 包一层：flushLiveBuffer 带 sid 参数（⑨b），不再兼容
      // FrameRequestCallback 的 (time: number) 签名。
      if (liveRaf.current === null) {
        liveRaf.current = requestAnimationFrame(() => flushLiveBuffer())
      }
    }

    /** 迟到的缩略图回填后，若该图片属于已定稿的 turn，重同步该行（防「同步时还没
     *  缩略图 → 占位块被永久固化」）。每个 rowId 合并成一次延迟写。 */
    const scheduleTurnResync = (
      sidForImage: string,
      rowId: string,
      ids: ReadonlySet<string>,
    ) => {
      if (resyncTimers.current.has(rowId)) return
      const timer = window.setTimeout(() => {
        resyncTimers.current.delete(rowId)
        // liveBuffer 是 hook 级共享缓冲（不按会话分区）：只有当前仍在该会话时才能
        // flush（flush 把缓冲里的动作投给显式传入的 sid）。切走后旧会话的缩略图
        // 已由 attachImageThumb 同步写入旧 store，新会话的缓冲绝不能错投给旧行。
        if (sessionIdRef.current === sidForImage) flushLiveBuffer(sidForImage)
        void syncTurnByIds(sidForImage, rowId, ids)
      }, SYNC_RESYNC_DEBOUNCE_MS)
      resyncTimers.current.set(rowId, timer)
    }

    /** replay 超时后迟到的缩略图 / 失败重试：合并成一次按快照的补写。 */
    const scheduleReplayResync = () => {
      if (replayResyncTimer.current !== null) return
      replayResyncTimer.current = window.setTimeout(() => {
        replayResyncTimer.current = null
        flushLiveBuffer()
        void runReplaySync()
      }, SYNC_RESYNC_DEBOUNCE_MS)
    }

    /** 按 replay 快照写回（对齐优先，失配退化为本次 replay 消息的全量无 id 写回）。
     *  写回失败（非 2xx / 网络异常 / 载荷超限）保留快照定时重试（有界次数），耗尽
     *  后发本地 SYNC 提示；不再把失败当作已同步静默吞掉。 */
    const runReplaySync = (): Promise<boolean> => {
      const snap = replaySync.current
      if (!snap) return Promise.resolve(true)
      const messages = useChatStore.getState().states[snap.sid]?.messages ?? []
      const present = new Set(messages.map((m) => m.id))
      for (const id of snap.ids) {
        if (!present.has(id)) {
          // 消息集合在等待期间被替换（hydrate / 聚焦补拉），宁可不写也不写残缺行。
          return Promise.resolve(true)
        }
      }
      const replayMessages = messages.filter((m) => snap.ids.has(m.id))
      const alignedSync =
        snap.wasManual && snap.baseline.length > 0
          ? alignReplaySyncPayload(replayMessages, snap.baseline)
          : []
      let request: Promise<boolean>
      if (alignedSync.length > 0) {
        request = postSync(snap.sid, alignedSync)
      } else {
        if ((alignedSync as { degraded?: boolean }).degraded) {
          console.warn(
            `[acp] manual restore alignment degraded (total comparison budget spent); fell back to full id-less sync for session ${snap.sid}`,
          )
        }
        request = postSync(snap.sid, messagesToSyncPayload(replayMessages, { replay: true }))
      }
      return request
        .catch((err) => {
          console.warn('[acp] replay sync request threw', err)
          return false
        })
        .then((ok) => {
        if (replaySync.current !== snap) return ok
        if (ok) {
          snap.retries = 0
          snap.failureNotified = false
          return true
        }
        if (snap.retries < MAX_REPLAY_SYNC_RETRIES) {
          snap.retries += 1
          scheduleReplayResync()
        } else if (!snap.failureNotified) {
          snap.failureNotified = true
          useChatStore.getState().pushSystemEvent(snap.sid, 'chat.replay.syncFailed')
        }
        return false
      })
    }

    /** 缩略图异步完成 → 原位回填到对应消息的图片块（落库用）。
     *  会话已切换时直接落到旧会话 store（其 state 还在）；state 已不存在则静默丢失。 */
    const attachImageThumb = (sidForImage: string, imageId: string, thumb: ImageThumb) => {
      if (sessionIdRef.current === sidForImage) {
        pushLiveAction({ kind: 'attachImageThumb', imageId, thumb })
        scheduleLiveFlush()
      } else if (useChatStore.getState().states[sidForImage]) {
        useChatStore
          .getState()
          .applyReplayBatch(sidForImage, [{ kind: 'attachImageThumb', imageId, thumb }])
      }
      // 找到图片所在消息：它属于已定稿 turn 时触发该行补偿同步。
      const messages = useChatStore.getState().states[sidForImage]?.messages ?? []
      // 图片属于最近的 turn，从尾部向前找（避免每张图都从头扫整个会话）。
      let owner: ChatMessage | undefined
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].blocks.some((b) => b.type === 'image' && b.imageId === imageId)) {
          owner = messages[i]
          break
        }
      }
      if (!owner) return
      // 重放完成后迟到的缩略图按同一快照补写（首次写回失败时也借此重试）；
      // staging 期间 replaySync 为空，这次 attach 会随 commit 一起写进去。
      const replaySnap = replaySync.current
      if (replaySnap && replaySnap.sid === sidForImage && replaySnap.ids.has(owner.id)) {
        scheduleReplayResync()
        return
      }
      for (const [rowId, snap] of completedTurnSyncs.current) {
        // 迟到的回填需要按该 turn 的 id 快照补偿写回（首次写回失败时同样重试）。
        if (snap.sid === sidForImage && snap.ids.has(owner.id)) {
          scheduleTurnResync(sidForImage, rowId, snap.ids)
          return
        }
      }
    }

    const pumpThumbQueue = () => {
      while (thumbActive.current < MAX_CONCURRENT_THUMBS && thumbQueue.current.length > 0) {
        const entry = thumbQueue.current.shift()!
        thumbActive.current += 1
        void entry.job().finally(() => {
          thumbActive.current -= 1
          pumpThumbQueue()
        })
      }
    }

    /**
     * 排队生成缩略图（小并发 + 队列上限）。返回的任务只表达「回填动作已入队并
     * 完成」，失败一律 resolve（缩略图是持久化优化，不是渲染前置条件）。
     * `actionRef` 用于重放 staging：thumb 在 `commitReplay` 前完成时直接写进 action。
     */
    const requestThumbnail = (
      sidForImage: string,
      imageId: string,
      data: string,
      mimeType: string,
      actionRef?: { thumb?: ImageThumb },
    ): Promise<void> => {
      // 入队前先挡掉单张超限（不要等 job 真正执行才检查——排队期间仍持有 base64）。
      if (
        !thumbnailQueueHasRoom(
          thumbQueue.current.length + thumbActive.current,
          thumbPendingBytes.current,
          data.length,
        )
      ) {
        if (import.meta.env.DEV) {
          console.debug('[ACP image] thumbnail queue budget spent; skipping', imageId)
        }
        return Promise.resolve()
      }
      thumbPendingBytes.current += data.length
      const run = async () => {
        let timer: number | undefined
        const controller = new AbortController()
        try {
          const timedOut = new Promise<null>((resolve) => {
            timer = window.setTimeout(() => {
              // 超时同时取消底层 fetch（AbortSignal）；createImageBitmap 不可取消，
              // makeThumbnailFromBase64 会在解码完成后检查 signal 并丢弃位图。
              controller.abort()
              resolve(null)
            }, THUMBNAIL_TIMEOUT_MS)
          })
          const thumb = await Promise.race([
            makeThumbnailFromBase64(data, mimeType, controller.signal),
            timedOut,
          ])
          if (!thumb) return
          if (actionRef) actionRef.thumb = thumb
          attachImageThumb(sidForImage, imageId, thumb)
        } finally {
          if (timer !== undefined) window.clearTimeout(timer)
          // 正常完成时 signal 未 abort；不额外 abort 以免误伤已返回的调用链。
        }
      }
      const task = new Promise<void>((resolve) => {
        thumbQueue.current.push({
          bytes: data.length,
          job: async () => {
            try {
              await run()
            } catch (err) {
              // makeThumbnail 内部已 catch；这里兜底防未处理 rejection，且保持可诊断。
              if (import.meta.env.DEV) console.debug('[ACP image] thumbnail job failed', err)
            } finally {
              resolve()
            }
          },
        })
        pumpThumbQueue()
      })
      void task.finally(() => {
        thumbPendingBytes.current = Math.max(0, thumbPendingBytes.current - data.length)
      })
      return task
    }

    /** prompt_done 的 turn 回写：**立即**写（文本/工具/已就绪的缩略图；未就绪的
     *  图片按无缩略图兜底），不等待缩略图——延迟写会让聚焦补拉把消息 id 换掉，
     *  从快照层面击穿回写。迟到的缩略图由 `attachImageThumb` 触发该行补偿写回。 */
    const syncCompletedTurn = (
      sidForImage: string,
      rowId: string,
      ids: ReadonlySet<string>,
    ) => {
      flushLiveBuffer()
      void syncTurnByIds(sidForImage, rowId, ids)
    }

    /** 登记已定稿 turn 的 id 快照（有界：只保留最近几个 turn）。 */
    const registerCompletedTurn = (sidForImage: string, rowId: string, ids: string[]) => {
      completedTurnSyncs.current.set(rowId, {
        sid: sidForImage,
        ids: new Set(ids),
      })
      while (completedTurnSyncs.current.size > MAX_COMPLETED_TURN_SYNCS) {
        const oldest = completedTurnSyncs.current.keys().next().value
        if (oldest === undefined) break
        completedTurnSyncs.current.delete(oldest)
        const timer = resyncTimers.current.get(oldest)
        if (timer !== undefined) {
          window.clearTimeout(timer)
          resyncTimers.current.delete(oldest)
        }
      }
    }

    /** 终态帧（prompt_done / prompt_error）共用的 turn 回写：flush 残留流式动作 →
     *  在改写消息状态前取本 turn 消息 id 快照 → 立即写回 cooked blocks（不等待
     *  缩略图；迟到的缩略图由 attachImageThumb 按 completedTurnSyncs 补偿写回）。
     *  `joinedMidTurn` 只对不完整快照跳过回写；无论是否回写都复位标记。
     *  `captureErrorIds`：无 row_id 的 prompt_error 先缓存本 turn 消息 id，供同一
     *  turn 迟到的带 row_id 错误补做回写（见 pendingErrorTurnIds 注释）。 */
    const syncCompletedTurnOnTerminal = (
      sidForTurn: string,
      rowId: string | undefined,
      captureErrorIds = false,
    ): string[] => {
      if (liveRaf.current !== null) {
        cancelAnimationFrame(liveRaf.current)
        liveRaf.current = null
      }
      flushLiveBuffer()
      // flushLiveBuffer 刚把积压动作提交进 store，必须重新取 state。
      const currentMsgs = useChatStore.getState().states[sidForTurn]?.messages ?? []
      const streamingIds = turnSyncMessageIds(currentMsgs)
      if (!rowId) {
        if (captureErrorIds) {
          pendingErrorTurnIds.current = {
            sid: sidForTurn,
            ids: streamingIds,
            skip: joinedMidTurn.current,
          }
        } else {
          pendingErrorTurnIds.current = null
        }
        joinedMidTurn.current = false
        return []
      }
      const skipWriteback = joinedMidTurn.current
      let turnIds = streamingIds
      if (!skipWriteback && captureErrorIds) {
        // 首个无 row_id 错误可能已把 streaming assistant 定稿，但若本 turn 还留有条
        // 独立 system notice（turnSyncMessageIds 会返回它），streamingIds 非空会盖
        // 掉「需要回写」的判断；这里把缓存 id 并集进来（仍受 sid/skip 守卫）。
        const pending = pendingErrorTurnIds.current
        if (pending && pending.sid === sidForTurn && !pending.skip && pending.ids.length > 0) {
          turnIds = [...new Set([...turnIds, ...pending.ids])]
        }
      }
      pendingErrorTurnIds.current = null
      joinedMidTurn.current = false
      if (!skipWriteback && turnIds.length > 0) {
        registerCompletedTurn(sidForTurn, rowId, turnIds)
        syncCompletedTurn(sidForTurn, rowId, new Set(turnIds))
      }
      return turnIds
    }

    /** 快照解码后的图片块补 imageId 与落库缩略图任务（快照图片此前没有 live 路径
     *  的 appendImage 处理，不补的话大图无缩略图 → 回写退化占位块）。同时用快照
     *  图片重置本 turn 图片预算，避免重连后新图绕过每 turn 总量。 */
    const prepareSnapshotBlocks = (
      sidForImage: string,
      decoded: ContentBlock[],
      omittedImages = 0,
    ): ContentBlock[] => {
      let count = 0
      let bytes = 0
      const blocks = decoded.map((b) => {
        if (b.type !== 'image' || b.omitted || b.data.length === 0) return b
        count += 1
        bytes += b.data.length
        const imageId = b.imageId ?? newImageId()
        const prepared = b.imageId ? b : { ...b, imageId }
        void requestThumbnail(sidForImage, imageId, b.data, b.mimeType)
        return prepared
      })
      if (omittedImages > 0) {
        // 后端本 turn 已有图片被预算拒收（>64 张 / >32MiB 原始帧字节）：补回一个
        // 合并占位块保持 live 语义，并把本连接图片预算视为已耗尽（后端仍会拒新）。
        blocks.push({
          type: 'image',
          mimeType: 'image/*',
          data: '',
          omitted: true,
          omittedReason: 'limit',
          omittedCount: omittedImages,
        })
        count = Math.max(count, MAX_AGENT_IMAGES_PER_MESSAGE)
        bytes = MAX_AGENT_IMAGE_BYTES_PER_MESSAGE
      }
      turnImageBudget.current = { count, bytes }
      return blocks
    }

    const dispatchFrame = (frame: ServerFrame) => {
      const sid = sessionIdRef.current
      if (!sid) return
      const s = useChatStore.getState()
      switch (frame.type) {
        case 'session_update': {
          const canonical = normalizeSessionUpdate(frame.data?.update)
          const replaying = isReplaying.current
          const action = classifySessionUpdate(canonical, replaying)
          if (replaying && suppressReplay.current) {
            // 已有历史：丢弃重放的内容帧，但放行配置/命令/模式等状态同步帧。
            if (isReplayStateSyncAction(action)) {
              useChatStore.getState().applyReplayBatch(sid, [action])
            }
            break
          }
          // 重放期间：全部攒进 staging 缓冲，replay_end 时一次性原子提交。
          // 图片同样生成缩略图（replay 内的原图可能很大；不生成会让回写把已有
          // 缩略图覆盖成占位/原图）。thumb 在 commit 前完成就直接写进 action；
          // 之后完成则由 attachImageThumb 回填 store 并按 replay 快照补写该行。
          if (replaying && !suppressReplay.current) {
            // 已判定超限：staging 已清空，只让状态同步帧继续生效（内容帧丢弃，
            // 由 replay_end 保留现有消息并提示 chat.replay.tooLarge）。
            if (replayBuffer.current.isOverflowed) {
              if (isReplayStateSyncAction(action)) {
                useChatStore.getState().applyReplayBatch(sid, [action])
              }
              break
            }
            if (action.kind === 'appendImage') {
              const imageId = newImageId()
              const stagedAction = { ...action, imageId }
              if (replayBuffer.current.push(stagedAction)) {
                void requestThumbnail(sid, imageId, action.data, action.mimeType, stagedAction)
              }
            } else if (action.kind === 'addUserMessage' && action.image) {
              const imageId = newImageId()
              const stagedImage = { ...action.image, imageId }
              const stagedAction = { ...action, image: stagedImage }
              if (replayBuffer.current.push(stagedAction)) {
                void requestThumbnail(sid, imageId, stagedImage.data, stagedImage.mimeType, stagedImage)
              }
            } else if (!replayBuffer.current.push(action) && isReplayStateSyncAction(action)) {
              // 这一帧恰好触发超限（state 帧体积小，通常不会，但语义上必须让
              // 状态同步仍生效）。
              useChatStore.getState().applyReplayBatch(sid, [action])
            }
            break
          }
          // seq 去重：subscribe-before-snapshot 的重叠窗口会重复推送 seq<=水位 的帧，
          // 已在 turn_snapshot 中体现，丢弃避免重复渲染。无 seq 的帧（config/commands）
          // 不受门控，正常放行。
          if (
            inProgressSeq.current != null &&
            typeof frame.seq === 'number' &&
            frame.seq <= inProgressSeq.current
          ) {
            if (import.meta.env.DEV) console.debug('[ACP seq-drop]', frame.seq, '<=', inProgressSeq.current)
            break
          }
          if (typeof frame.seq === 'number') inProgressSeq.current = frame.seq
          // ALL actions → live buffer, flushed once per rAF frame via
          // applyReplayBatch (single set() call = one re-render per frame).
          switch (action.kind) {
            case 'appendText':
            case 'appendThought':
            case 'upsertTool':
            case 'setPlan':
            case 'setTodos':
            case 'setMode':
            case 'setUsage':
            case 'setCommands':
            case 'setConfigOptions':
            case 'appendSystemBlock':
            case 'pushSystem':
            case 'attachImageThumb':
              pushLiveAction(action)
              scheduleLiveFlush()
              break
            case 'appendImage': {
              // 本 turn 的图片预算（按 turn 而非按消息：mid-turn SYSTEM 把同一
              // turn 拆成多条 assistant 消息时，不能每条都重新获得配额）。
              if (!consumeTurnImageBudget(turnImageBudget.current, action.data.length)) {
                pushLiveAction({
                  kind: 'appendImage',
                  mimeType: action.mimeType,
                  data: '',
                  omittedReason: 'limit',
                })
                scheduleLiveFlush()
                break
              }
              // 先按原图落块（立即显示，不阻塞后续 text/thought 帧的顺序），同时
              // 排队生成落库缩略图；完成后按 imageId 原位回填。缩略图失败/超限
              // 不影响 live 渲染，落库侧按预算写占位块。
              const imageId = newImageId()
              pushLiveAction({ ...action, imageId })
              scheduleLiveFlush()
              void requestThumbnail(sid, imageId, action.data, action.mimeType)
              break
            }
            case 'drop':
              if (import.meta.env.DEV) console.debug('[ACP drop]', frame.data?.update)
              break
          }
          break
        }
        case 'prompt_done': {
          // helper 先取消挂起 rAF 并 flush 残留流式 chunk，再在 markDone 之前取
          // 本 turn 消息 id 快照立即回写 cooked blocks（不完整快照自动跳过）。
          syncCompletedTurnOnTerminal(sid, frame.row_id)
          // duration：后端定稿时刻结算的读数（工作 / 等审批 / 工具耗时 / 速率 /
          // 定稿时刻），随帧下发 → 读数当场出现（不等刷新 hydrate）。tool_ms/tps/
          // ttft_ms/finished_at 缺省 = 该读数为空（ttft_ms 缺省即本轮无非空文本输出）。
          // row_id：把本 turn 的 DB 行 id 落到定稿消息的 dbId 上，聚焦补拉合并
          // （mergeLatestMessages）才能按 dbId 精确命中此行而非文本猜测。
          s.markDone(
            sid,
            frame.duration
              ? {
                  workMs: frame.duration.work_ms,
                  waitMs: frame.duration.wait_ms,
                  toolMs: frame.duration.tool_ms ?? null,
                  tps: frame.duration.tps ?? null,
                  ttftMs: frame.duration.ttft_ms ?? null,
                  finishedAt: frame.duration.finished_at ?? null,
                }
              : undefined,
            frame.row_id,
          )
          // 实时读数随 turn 定稿作废：清掉缓存，避免下一轮 starting 的消息在首个
          // turn_stats 帧到达前短暂显示上一轮的旧读数（prompt_done 与新 turn 之间
          // 仍是同一会话键）。
          clearLiveTurnStats(sid)
          // assistant turn 由后端累积器实时落库**原始帧**，前端在此把 cooked blocks
          // 回写到同一行以收敛体积（见 syncCompletedTurn）。清空 seq 水位，下一 turn 从零
          // 开始（不做 seq 门控）。
          inProgressSeq.current = null
          turnImageBudget.current = { count: 0, bytes: 0 }
          // Drain queued follow-up: 用户在 agent 忙碌期按回车存到 chatStore.queuedMessage
          // 的下一条消息在 agent 跑完这一轮后自动发出。N=1 语义：只有一条可排队，发完即清空。
          // 与 useChatStore.addUserMessage/sendPrompt 等价的内联逻辑：避免调用 useCallback
          // （避免 TDZ + 闭包陈旧值）。见 docs/architecture/adr/0001-acp-queue-drain-location.md。
          {
            // 判定顺序：queued 续发 > cancel > abnormal > done。
            //
            // **queued 续发优先并让整条链空转**（本 turn 结束时刚好有一条排队消息要发）：
            // 排队续发意味着新 turn 立刻开始，此刻**不** fire 任何 attention。这是
            // HEAD 起就有的既有行为（见 git show HEAD 的同一分支：`if (queued…) {…
            // attention.clearAlert(sid); fresh.beginPrompt(sid) } else if (!cancel) fire
            // 'done'`），本次只把 else 链从「done / 无」扩成「error / done / 无」，
            // 未改动 queued 分支本身——非正常结束 + 有排队消息时不 fire error 是**保留
            // 的既有缺口，不是本次引入的回归**：失败的可见痕迹仍由后端 system_message
            // 落库并广播（D2），attention 只是第二信号。
            // （另一处现实约束：queued 分支成功时会调 attention.clearAlert(sid)，
            //  若想在此补 fire('error') 必须排到 clearAlert 之前才不会被自己清掉。）
            const fresh = useChatStore.getState()
            const queued = fresh.states[sid]?.queuedMessage
            if (queued && queued.trim()) {
              const trimmed = queued.trim()
              fresh.clearQueuedMessage(sid)
              fresh.addUserMessage(sid, trimmed)
              try {
                const cur = wsRef.current
                if (!cur) throw new Error('socket unavailable')
                cur.send(JSON.stringify({ type: 'prompt', text: trimmed }))
                // 排队续发同样代表用户在本会话继续输入：清除旧通知（发送成功才清）。
                attention.clearAlert(sid)
                fresh.beginPrompt(sid)
              } catch {
                fresh.markError(sid, 'Failed to send queued message — connection unavailable')
              }
            } else if (frame.stop_reason === 'Superseded') {
              // 顶替定稿（后端合成，见 AcpClient::mark_prompt_active）：旧 turn 未回
              // 结束信号就被新 prompt 顶掉，后端补发本帧让气泡与计时收敛（上面的
              // markDone 已停表）。这不是用户可感知的「完成」——新 turn 的
              // turn_state{active:true} 紧随其后、计时随即重开，此刻 fire 'done'
              // 只会造成假提醒（用户正在输入，不需要被叫回来）。
            } else if (frame.stop_reason?.toLowerCase().includes('cancel')) {
              // 用户主动取消：abnormal 也可能为 true（D1 把 cancelled 归入非正常），
              // 但取消是**用户自己的动作**，不该按错误打扰。故 cancel 判定优先于
              // abnormal：既保住了无 abnormal 字段的旧后端表现，也挡住了"取消却响
              // 错误提示音"。
              //
              // 两者靠 D1 的白名单判定天然不冲突：后端对 cancelled 单独走
              // system.turnFailed.cancelled 文案（不按错误语义处理），abnormal 字段
              // 本就是给"错误语义"用的；此处再挡一层是为防后端某天把 cancelled 也标成
              // abnormal 时前端静默误报。
            } else if (frame.abnormal === true) {
              // 非正常结束（refusal / `_` 前缀自定义值 / 无法识别的值，判定口径见
              // D1）：与 prompt_error 一致走 attention 的 error 语义——错误提示音 +
              // 左侧错误态，用户侧一眼看出这一轮没成。
              //
              // 这里**不**再自己渲染失败提示：后端已把 system 消息落库并广播
              // （`system_message` frame → SystemBlockView），那是唯一载体。前端
              // 若在此补一条提示，hydrate 后会与库里的记录重复成两条气泡
              // （离线失败尤其明显：prompt_done 根本没送达，提示只该来自库里那条）。
              attention.fire(sid, sid, 'error')
            } else {
              // 与 tmux 链路表现一致（Sidebar 在 running→idle 转换 fire 'done'）。
              attention.fire(sid, sid, 'done')
            }
          }
          break
        }
        case 'prompt_error': {
          // 先 flush 再报错，与 prompt_done 同一路径：终态帧必须先把 liveBuffer 里
          // 已到的流式 prose 同步提交，再改 turn 状态，否则 markError 会把残留
          // streaming 消息 finalize 而 prose 无处可挂（分裂气泡 + 孤儿流式残影）。
          // 错误路径同样带 row_id（send_prompt 失败 / agent 崩溃）：立即回写 cooked
          // blocks 把 live 内存里的图片缩略图/占位写入该行，刷新后不丢图；中途加入
          // 且快照不完整时 helper 自动跳过。markError 同时把 row_id 落到 dbId。
          const errIds = syncCompletedTurnOnTerminal(sid, frame.row_id, true)
          s.markError(sid, frame.message ?? 'prompt failed', frame.row_id, errIds)
          // 实时读数随 turn 报错作废（同 prompt_done 的理由，见该分支注释）。
          clearLiveTurnStats(sid)
          inProgressSeq.current = null
          turnImageBudget.current = { count: 0, bytes: 0 }
          // 与 tmux 链路的 attention_reason=error 表现一致
          attention.fire(sid, sid, 'error')
          break
        }
        case 'system_message':
          // 后端主动产生的系统通知（权限超时回收告知等）：以 system 消息显示在聊天流。
          // 断线期间产生的通知已由后端落库，hydrate 补上；此帧只服务在线连接。
          //
          // 先 flush 再 push：后端 system_notice 与 session_update 是两条独立
          // broadcast + 两个独立 tokio task，各自 mpsc 进同一个 notify_tx，跨通道
          // 顺序无保证——system 帧可能先于本 turn 的 prompt_done 抵达。而流式 prose
          // 要等 flushLiveBuffer 的 rAF 才进 store，若此处直接 append，提示会插在
          // 它应该跟随的正文之前。故先把已到的 prose 同步提交进 store，再 append。
          //
          // mid-turn 告知（带 notice_id）已由后端内联进 assistant 行的有序帧窗口：
          // live 这里仍以独立 SYSTEM 消息显示；turn_snapshot / 聚焦补拉把同一告知
          // 从 assistant 行解出后，会按 noticeId 去掉这份独立消息。
          if (frame.label) {
            flushLiveBuffer()
            useChatStore.getState().pushSystemEvent(sid, frame.label, frame.detail, frame.notice_id)
          }
          break
        case 'error':
          // 重放中途失败（如 load_failed 时后端以 error 代替 replay_end）：
          // 终止 staging 丢弃已攒帧，保留现有消息，解除「恢复中」状态。
          // 同时清掉手动恢复状态：load_failed 不自动重试（重试也不会变好），
          // 用户显式点恢复时 restore() 会重新开始。
          abortReplay(sid)
          isManualRestore.current = false
          pendingRestoreRetry.current = false
          restoreRetry.current = 0
          if (frame.code === 'session_not_found') {
            s.markEnded(sid)
          } else {
            s.setError(sid, frame.message ?? 'server error')
          }
          break
        case 'terminal_activity':
          s.upsertTerminalActivity(sid, {
            id: frame.id ?? '',
            command: frame.command ?? '',
            args: frame.args ?? [],
            status: frame.status === 'exited' ? 'exited' : 'created',
            exit_code: frame.exit_code ?? null,
          })
          break
        case 'replay_start': {
          isReplaying.current = true
          replayBuffer.current.reset()
          replaySync.current = null
          if (replayResyncTimer.current !== null) {
            window.clearTimeout(replayResyncTimer.current)
            replayResyncTimer.current = null
          }
          const msgs = s.states[sid]?.messages
          // 手动恢复前快照 hydrate 的权威行：此刻 commitReplay 还没执行，store 仍是
          // 带 dbId 的 DB 历史。快照在 suppressReplay 判定**之前**取，与判定结果无关
          // —— 非手动恢复（连接即重放）时此处取到的快照在 replay_end 不会被用到
          // （那边按 wasManual 分支），失败恢复的清理见 abortReplay。
          manualReplayBaseline.current =
            isManualRestore.current && msgs ? [...msgs] : []
          // 手动 restore 必须走完整重放（DB hydrate 的旧快照不完整）。
          suppressReplay.current = !isManualRestore.current && !!(msgs && msgs.length > 0)
          if (!suppressReplay.current) {
            // 不清空现有消息：重放帧进 staging，replay_end 非空才原子替换（双缓冲）。
            // 重放失败/为空（agent 可能不推历史）时保留原内容，不会出现空白空窗。
            // 该分支等价于「内容将从空白重建」（手动恢复，或 store 为空的首次连接），
            // 旧浏览位置失去参照，清掉会话位置记忆。suppress 的「连接即重放」不碰
            // store，故不清——否则空闲约 125s 一次的 WS 重连会抹掉用户正在用的位置。
            clearChatScrollMemory(sid)
            useChatStore.getState().setReplaying(sid, true)
          }
          break
        }
        case 'replay_end': {
          // 恢复成功：本次手动恢复的重试计数清零（含断线续传路径）。
          restoreRetry.current = 0
          pendingRestoreRetry.current = false
          const wasSuppressed = suppressReplay.current
          const wasManual = isManualRestore.current
          isReplaying.current = false
          suppressReplay.current = false
          isManualRestore.current = false
          const replayOverflowed = replayBuffer.current.isOverflowed
          const staged = replayBuffer.current.take()
          // 基线快照只用一次：无论走哪条分支，本次恢复的对账到此结束。
          const baseline = manualReplayBaseline.current
          manualReplayBaseline.current = []
          if (!wasSuppressed) {
            if (replayOverflowed) {
              // 外部回放超过 staging 上限：绝不提交残缺历史（无法区分本来短与被
              // 截断），保留现有消息并显式告知，用户可刷新从 DB 恢复。
              useChatStore.getState().pushSystemEvent(sid, 'chat.replay.tooLarge')
            } else if (buildReplayMessages(staged).length > 0) {
              useChatStore.getState().commitReplay(sid, staged)
              // 重放历史只活在内存 store，刷新即丢 —— 写回 DB。
              //
              // 手动恢复且拿到过基线时，改走**带 dbId 的对齐写回**：commitReplay 已把
              // store 从空白重建，hydrate 行的 dbId 全部丢失；不重新认回这些行的话，
              // 全量 syncToDb 发的就是无 id 载荷，后端按 (session, role, text) 匹配
              // 必然失配（重放 text 与累积器 text 语义已漂移）→ INSERT 重复 assistant
              // 行（2026-09-19 计划 P1 的事故形态）。
              // 降级路径：非手动恢复 / 基线为空 / 对齐结果为空 / 整场扫描超出总量预算
              // → 原样全量写回，行为与今天完全一致（这正是翻盘条件要保留的兜底）。
              //
              // 图片缩略图是异步的，但写回不能因此延迟：延迟窗口内聚焦补拉会把
              // 消息换成 DB 行（id 变化），快照失配会让整次写回被跳过。故提交后
              // **立即**按本次重放的消息 id 快照写回一次（未就绪的图片按无缩略图
              // 兜底）；迟到的缩略图由 attachImageThumb 按同一快照补写该行，仍走
              // 对齐写回，不另起全量同步（后者会绕开对齐、制造幽灵行）。
              replaySync.current = {
                sid,
                ids: new Set(
                  (useChatStore.getState().states[sid]?.messages ?? []).map((m) => m.id),
                ),
                baseline,
                wasManual,
                retries: 0,
                failureNotified: false,
              }
              flushLiveBuffer()
              void runReplaySync()
            } else {
              // 空重放：session/load 是否重放历史为 agent 可选行为，保留现有消息，
              // 仅应用状态同步帧；手动恢复时提示用户历史未返回。
              const stateActions = staged.filter(
                (a) =>
                  a.kind === 'setMode' ||
                  a.kind === 'setUsage' ||
                  a.kind === 'setCommands' ||
                  a.kind === 'setConfigOptions',
              )
              if (stateActions.length > 0) {
                useChatStore.getState().applyReplayBatch(sid, stateActions)
              }
              if (wasManual) {
                useChatStore.getState().pushSystemEvent(sid, 'chat.replay.empty')
              }
            }
          }
          useChatStore.getState().setReplaying(sid, false)
          s.clearEnded(sid)
          break
        }
        case 'permission_request': {
          const req = frame.request ?? {}
          if (frame.id) {
            // resolve 先到（顺序倒置）：后端该审批已应答/取消，迟到请求帧无 UI 归属。
            if (resolvedPermIds.current.has(frame.id)) break
            permIdsThisConnect.current.add(frame.id)
            s.setPermission(sid, { id: frame.id, ...parsePermissionRequest(req) })
            // 「自动推进 + 总是」档下后端 reaper 在请求到达时即代为应答（Notify 唤醒，
            // 2026-10-09 勘误）——用户永远无需决策，decision 通知没有接收人，跳过
            // （声音/标题闪/侧栏徽标三件套全免）。设置可热更新，必须经 getState() 读
            // 当前值而非闭包旧值（本闭包随连接长存，连接期间设置可能已改）。
            const { permTimeoutMode, permTimeoutSecs } = useAppStore.getState()
            if (!permDecisionNoticeExempt(permTimeoutMode, permTimeoutSecs)) {
              // 触发持续闪烁提醒：agent 在等用户决策（对应后端 requires_action 语义）
              attention.fire(sid, sid, 'decision')
            }
          }
          break
        }
        case 'permission_resolved':
          // 审批已在别处解决（其他标签页/设备应答、session cancel 批量取消、auto 档
          // 后端代为应答、或本端应答了已失效的审批时后端的收敛回发）：按 id 出队，
          // 队列空了才清提醒。先记 tombstone 再出队——对应请求帧若此后才到（两帧
          // 顺序无保证），须按「已解决」丢弃而不是重新挂起。
          if (frame.id) {
            resolvedPermIds.current.add(frame.id)
            if (resolvedPermIds.current.size > MAX_RESOLVED_PERMISSION_TOMBSTONES) {
              const oldest = resolvedPermIds.current.values().next().value
              if (oldest !== undefined) resolvedPermIds.current.delete(oldest)
            }
            s.removePermission(sid, frame.id)
            if ((useChatStore.getState().states[sid]?.pendingPermissions ?? []).length === 0) {
              attention.clearAlert(sid)
            }
          }
          break
        case 'permissions_synced': {
          // 后端 pending 集合重放完毕：对账清掉错过 resolved 广播的陈旧 banner
          // （断连窗口过期项 / restore 后旧 client 遗留项）。
          const seen = new Set(permIdsThisConnect.current)
          s.reconcilePermissions(sid, seen)
          if ((useChatStore.getState().states[sid]?.pendingPermissions ?? []).length === 0) {
            attention.clearAlert(sid)
          }
          break
        }
        case 'process_alive':
          // 后端进程存活状态事件驱动更新（替代轮询）：即时刷新指示灯。
          if (typeof frame.alive === 'boolean') {
            useAppStore.getState().setAcpProcessAlive(sid, frame.alive)
          }
          break
        case 'capabilities':
          // F03: agent 是否支持图片 prompt（initialize 的 promptCapabilities.image）
          if (typeof frame.image === 'boolean') {
            useChatStore.getState().setImageSupported(sid, frame.image)
          }
          // 文件附件门控（promptCapabilities.embeddedContext）
          if (typeof frame.embedded_context === 'boolean') {
            useChatStore.getState().setEmbeddedContextSupported(sid, frame.embedded_context)
          }
          // 删除确认弹窗「同时永久删除 agent 侧会话记录」的能力门控
          // （sessionCapabilities.delete，存在即支持）。
          if (typeof frame.agent_delete === 'boolean') {
            useChatStore.getState().setAgentDeleteSupported(sid, frame.agent_delete)
          }
          // 聊天气泡显示 agent 身份：后端下发所用 agent 的 display_name
          if (typeof frame.agent_name === 'string') {
            useChatStore.getState().setAgentName(sid, frame.agent_name)
          }
          break
        case 'turn_snapshot': {
          // 重连续接：用进行中 turn 的快照按 row_id 替换/收编在建 assistant 消息，
          // 并把 seq 水位置为快照 seq——后续 live 帧 seq 需大于它才应用（丢弃
          // subscribe-before-snapshot 的重叠重复帧）。text 传给 rawFramesToBlocks：
          // 后端帧窗口从头部驱逐，快照 blocks 缺早期正文，用全量 text 补前缀。
          const decoded = frame.blocks ? rawFramesToBlocks(frame.blocks, frame.text) : []
          // 后端快照已把图片侧存按 seq 合并回来；补 imageId + 缩略图任务（落库用）、
          // 补回被预算拒收的合并占位块，并重置本 turn 图片预算。
          const blocks = prepareSnapshotBlocks(sid, decoded, frame.omitted_images ?? 0)
          // complete=true 表示快照覆盖整轮结构，可以照常 cooked 回写；只有残缺快照
          // 才置 joinedMidTurn 跳过回写（避免把残缺 blocks 固化进 DB 行）。
          joinedMidTurn.current = frame.complete !== true
          pendingErrorTurnIds.current = null
          // 快照存在即进行中 turn：确保 sending 为真（即使同连接缓存的 turn_state
          // 因任何原因缺失/被驱逐），ChatInput 不会误判空闲而允许 supersede。
          s.beginPrompt(sid)
          s.applyTurnSnapshot(sid, {
            rowId: frame.row_id ?? '',
            text: frame.text ?? '',
            blocks,
          })
          // 计时与工具跟踪全在后端累积器（估算的唯一真相源）：连接时若 turn 活跃，
          // WS 任务的首个 tick 会立刻推一帧 `turn_stats`，前端不重开任何观测窗、
          // 也不从快照 blocks 反推执行状态（卡片状态有显示兜底，不能当执行证据）。
          if (typeof frame.seq === 'number') inProgressSeq.current = frame.seq
          break
        }
        case 'turn_stats':
          // 进行中 turn 的实时读数（后端约 1Hz 推送，前端只显示不计算，见 turnStats）。
          setLiveTurnStats(sid, {
            workMs: frame.work_ms ?? 0,
            toolMs: frame.tool_ms ?? null,
            tps: frame.tps ?? null,
            ttftMs: frame.ttft_ms ?? null,
          })
          break
        case 'pong':
          // 心跳应答：链路健康。清零「未收到 pong」计数——半开判定只看连续缺失。
          missedPongs = 0
          break
        case 'turn_state':
          if (frame.active === false) {
            // turn 在断连期间已结束的兜底：定稿任何残留 streaming 消息。
            s.markDone(sid)
            inProgressSeq.current = null
            joinedMidTurn.current = false
            pendingErrorTurnIds.current = null
            clearLiveTurnStats(sid)
            turnImageBudget.current = { count: 0, bytes: 0 }
          } else if (frame.active === true) {
            // 重连到进行中 turn：置 sending 以显示思考指示器；实时读数由后端
            // 的 `turn_stats` 推送补齐（Started 后立刻一帧，不必等本端做任何事）。
            // 新 turn 的图片预算从零开始（重连到进行中 turn 时也已计过零帧/重连
            // 后的图片从本连接重新计数）。
            turnImageBudget.current = { count: 0, bytes: 0 }
            pendingErrorTurnIds.current = null
            s.beginPrompt(sid)
          }
          break
        default:
          // 未识别的帧类型：不静默吞掉，记录以便发现协议/版本漂移或 agent 私有扩展。
          console.warn(
            '[ACP RX] unknown frame type:',
            formatAcpRxType((frame as { type?: unknown }).type),
            '[keys]',
            Object.keys(frame)
              .slice(0, 8)
              .join(','),
          )
          break
      }
    }
    frameHandlerRef.current = dispatchFrame

    const connect = () => {
      if (unmounted) return
      setConnectionState('connecting')
      useChatStore.getState().setError(sessionId, null)

      const ws = new WebSocket(url)
      wsRef.current = ws
      inProgressSeq.current = null
      joinedMidTurn.current = false
      pendingErrorTurnIds.current = null
      preHydrateBuffer.current = []
      preHydrateBytesRef.current = 0
      permIdsThisConnect.current.clear()
      resolvedPermIds.current.clear()

      ws.onopen = () => {
        if (unmounted) { ws.close(); return }
        retry = 0
        setConnectionState('connected')
        const sid = sessionIdRef.current
        if (sid) useChatStore.getState().setError(sid, null)
        startHeartbeat(ws)
        // 上一次手动恢复的重放被断线打断：连接恢复后自动补发 load_session。
        // 重放是幂等的（前端只在 replay_end 原子提交），不需要用户再点恢复。
        if (pendingRestoreRetry.current && sid) {
          pendingRestoreRetry.current = false
          isManualRestore.current = true
          try {
            ws.send(JSON.stringify({ type: 'load_session' }))
          } catch {
            // 发送即抛 = 底层连接已坏；交给 onclose 重新排队。
            pendingRestoreRetry.current = true
          }
        }
      }

      ws.onmessage = (ev) => {
        const sid = sessionIdRef.current
        if (!sid) return
        let frame: ServerFrame
        try {
          frame = typeof ev.data === 'string'
            ? JSON.parse(ev.data)
            : { type: 'error', message: 'non-text frame' }
        } catch {
          useChatStore.getState().setError(sid, 'malformed frame')
          return
        }
        if (import.meta.env.DEV) {
          const { type, payload } = formatAcpRxDebug(frame.type, ev.data)
          console.debug('[ACP RX]', type, payload)
        }

        // hydrate 门控：GET /messages 落定前，会改动消息列表的帧（session_update /
        // turn_snapshot / turn_state / prompt_* / replay_start / replay_end，见
        // HYDRATE_GATED_FRAMES）先入缓冲按序回放，避免抢跑 hydrate。其余帧
        // （capabilities/process_alive/terminal_activity/permission_request/error）
        // 不触碰 hydrate 守卫，即时派发。
        if (!hydratedRef.current && HYDRATE_GATED_FRAMES.has(frame.type)) {
          const bytes = utf8Bytes(ev.data)
          preHydrateBuffer.current.push({ frame, bytes })
          preHydrateBytesRef.current += bytes
          // 越界丢最旧 + 置聚焦补拉标记：被丢帧的内容后端已落库，补拉的幂等合并
          // 会从 DB 找回（宁走一次显式找回路径，不无界累积、也不静默丢弃）。
          let dropped = false
          // 驱逐优先级：可重放的 session_update 先丢；turn_snapshot 与状态/终态控制帧
          // （turn_state / prompt_* / replay_*）不可被驱逐——否则 >2MiB 的图片快照
          // 会把随后的终态帧与 turn_state 全挤掉（sending 恒 false、终态丢失）。仅剩
          // 不可丢帧时允许超字节预算退出（峰值 = 一条超大快照/单帧 + 少量控制帧）。
          // 控制帧只有自身是常规体量（≤64KB）才豁免驱逐：单条超大错误消息等仍按
          // 原字节预算策略丢弃（P1：单帧大小不受控）；turn_snapshot 无条件保留。
          const isProtectedFrame = (entry: { frame: ServerFrame; bytes: number }) =>
            entry.frame.type === 'turn_snapshot' ||
            (entry.bytes <= PRE_HYDRATE_PROTECTED_MAX_BYTES &&
              (entry.frame.type === 'turn_state' ||
                entry.frame.type === 'prompt_done' ||
                entry.frame.type === 'prompt_error' ||
                entry.frame.type === 'replay_start' ||
                entry.frame.type === 'replay_end'))
          while (preHydrateBuffer.current.length > PRE_HYDRATE_MAX_FRAMES) {
            // 条数越界沿用「丢最旧」；只有最旧恰是 turn_snapshot 时跳过它（它是
            // 一次性续接源，不能被后续高频帧挤出）。
            let dropIdx = 0
            if (preHydrateBuffer.current[0]?.frame.type === 'turn_snapshot') {
              const next = preHydrateBuffer.current.findIndex(
                (entry) => entry.frame.type !== 'turn_snapshot',
              )
              if (next < 0) break
              dropIdx = next
            }
            const [head] = preHydrateBuffer.current.splice(dropIdx, 1)
            preHydrateBytesRef.current -= head.bytes
            dropped = true
          }
          while (
            preHydrateBuffer.current.length > 1 &&
            preHydrateBytesRef.current > PRE_HYDRATE_MAX_BYTES
          ) {
            let idx = preHydrateBuffer.current.findIndex((entry) => !isProtectedFrame(entry))
            if (idx < 0) {
              // 只剩 turn_snapshot（可超预算）与保护控制帧：给控制帧总字节封顶，
              // 超出按到达序丢最旧控制帧（仍保留 turn_snapshot）。
              const controlBytes = preHydrateBuffer.current.reduce(
                (sum, entry) => (entry.frame.type === 'turn_snapshot' ? sum : sum + entry.bytes),
                0,
              )
              if (controlBytes <= PRE_HYDRATE_CONTROL_BUDGET_BYTES) break
              idx = preHydrateBuffer.current.findIndex(
                (entry) => entry.frame.type !== 'turn_snapshot',
              )
              if (idx < 0) break
            }
            const [head] = preHydrateBuffer.current.splice(idx, 1)
            preHydrateBytesRef.current -= head.bytes
            dropped = true
          }
          if (dropped) {
            const sid = sessionIdRef.current
            if (sid) useChatStore.getState().setNeedsCatchUp(sid, true)
          }
          return
        }
        dispatchFrame(frame)
      }

      ws.onerror = () => {
        if (wsRef.current !== ws) return
        const sid = sessionIdRef.current
        if (sid) {
          const st = useChatStore.getState().states[sid]
          // 若仍在等待回复，连接已不可达 → 复位 sending 并报错，避免占位永久卡死
          if (st?.sending && !st.sessionEnded) {
            useChatStore.getState().markError(sid, 'WebSocket error')
            // markError 清了审批队列，对应的 decision 提醒一并清除
            attention.clearAlert(sid)
          } else {
            useChatStore.getState().setError(sid, 'WebSocket error')
          }
        }
        setConnectionState('error')
      }

      ws.onclose = () => {
        // 陈旧 socket（已被后继连接替换）的迟到 onclose：忽略，避免重复调度重连。
        if (wsRef.current !== ws) return
        // 手动恢复（含 load_session 已发出、replay_start 尚未到达的窗口）被断线
        // 打断：记下来，重连成功后自动补发 load_session。必须在 abortReplay /
        // 复位 manual 标记之前取。
        const interruptedManualReplay = isManualRestore.current
        isManualRestore.current = false
        setConnectionState('disconnected')
        wsRef.current = null
        stopHeartbeat()
        const sid = sessionIdRef.current
        if (sid && !unmounted) {
          // 断连标记（聚焦补拉的触发条件）：broadcast 帧无补发，离线窗口内后端
          // 落库的内容不会随重连回到 store（hydrate 每页面生命周期只跑一次、
          // load_session 只走手动恢复）→ 置位让 ChatView 在聚焦/可见性恢复时
          // 补拉最新一页合并。主动拆除（切会话 / 卸载）由 unmounted 排除。
          // 规则与取舍见 docs/dev/plans/2026-10-01-acp-refocus-latest-merge.md D1。
          useChatStore.getState().setNeedsCatchUp(sid, true)
          // 重放中断线：replay_end 已不可能到达（发进死连接），终止 staging
          // 防止重连后 live 帧被无限期缓冲（聊天冻结）。
          abortReplay(sid)
          if (interruptedManualReplay && restoreRetry.current < MAX_MANUAL_RESTORE_RETRIES) {
            restoreRetry.current += 1
            pendingRestoreRetry.current = true
            if (import.meta.env.DEV) {
              console.debug(
                '[ACP restore] interrupted by disconnect; will retry on reconnect',
                restoreRetry.current,
              )
            }
          }
          const st = useChatStore.getState().states[sid]
          // 等待回复期间连接断开 → 复位 sending 并报错，避免「思考中」占位假死
          if (st?.sending && !st.sessionEnded) {
            useChatStore.getState().markError(sid, 'Connection lost — message may not have been delivered')
            // markError 清了审批队列，对应的 decision 提醒一并清除
            attention.clearAlert(sid)
          }
          // 5.3=C 路径：连接断时如果队列里有未发的消息，把它写入 chat history 作为
          // 「undelivered」留痕（仅在内存，不入 DB），并清空队列槽位。连接恢复后
          // 用户可基于这条留痕手动决定是否重打。
          const queued = st?.queuedMessage
          if (queued && queued.trim()) {
            useChatStore.getState().addUndeliveredMessage(sid, queued.trim())
            useChatStore.getState().clearQueuedMessage(sid)
          }
        }
        // 非主动拆除 → 指数退避重连。进行中 turn 由后端权威持久化 + turn_snapshot
        // 续接，故重连无需重发 prompt / load_session。
        //
        // 页面隐藏期间**不排定时器**：隐藏页的退避重连是移动后台白跑握手（重连成功也
        // 没人看），且定时器被节流到 1/min 后「指数退避」本就失真。改为挂起
        // （reconnectDeferred），由下方 resume 监听在页面回来时立即补连并重置退避——
        // 与 useTerminal「聚焦页面才重连」同一口径，那条链路已按此运行多版。
        if (!unmounted) {
          if (document.hidden) {
            reconnectDeferred = true
            if (import.meta.env.DEV) console.debug('[ACP reconnect] hidden — deferred until resume')
          } else {
            const delay = Math.min(1000 * 2 ** retry, 30000)
            retry += 1
            if (import.meta.env.DEV) console.debug('[ACP reconnect] scheduling in', delay, 'ms (attempt', retry, ')')
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null
              // 退避窗内被隐藏：这一拍也不握手，转挂起等用户回来（useTerminal 的回调里
              // 同样有这道检查——只在下单时判一次 hidden 挡不住「排定后又切走」）。
              if (document.hidden) {
                reconnectDeferred = true
                return
              }
              connect()
            }, delay)
          }
        }
      }
    }

    // 页面回来（可见 / 聚焦 / bfcache 恢复）：补上隐藏期被挂起的重连。
    // 三个事件分别覆盖：切回标签页（visibilitychange）、双屏焦点回来（focus）、
    // iOS 切 app 回来（pageshow，persisted 与普通都补——普通恢复同样可能是隐藏期断的）。
    const resumeReconnect = () => {
      if (document.hidden || unmounted || !reconnectDeferred) return
      reconnectDeferred = false
      // 用户回来 = 新一轮退避（隐藏期积累的计数不作数），与 useTerminal 一致。
      retry = 0
      // 已有连接在途（CONNECTING/OPEN）时不重复建：那会是另一条被弃养的 socket。
      const cur = wsRef.current
      if (cur && cur.readyState !== WebSocket.CLOSED && cur.readyState !== WebSocket.CLOSING) return
      connect()
    }
    document.addEventListener('visibilitychange', resumeReconnect)
    window.addEventListener('focus', resumeReconnect)
    window.addEventListener('pageshow', resumeReconnect)

    connect()

    return () => {
      unmounted = true
      document.removeEventListener('visibilitychange', resumeReconnect)
      window.removeEventListener('focus', resumeReconnect)
      window.removeEventListener('pageshow', resumeReconnect)
      stopHeartbeat()
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      if (liveRaf.current !== null) {
        cancelAnimationFrame(liveRaf.current)
        liveRaf.current = null
      }
      // 显式传本 effect 的 sessionId（而非 ref）：切会话触发的 cleanup 运行时
      // ref 已指向新会话，缓冲里的积压动作属于旧会话（⑨b，防跨会话错投）。
      flushLiveBuffer(sessionId)
      frameHandlerRef.current = null
      // 缩略图队列收尾：未开始的排队任务丢弃（释放其持有的 base64，并只从字节账
      // 扣掉这些未运行任务；运行中的 ≤2 个任务完成时会自行扣账）。运行中的任务
      // 继续完成并回填到旧会话 store + 按保留的 completedTurnSyncs 补偿写回旧行
      // （切会话不再一律丢弃在途缩略图）。`thumbActive` 不复位防并发计数变负、
      // 放宽新会话上限。
      for (const queued of thumbQueue.current) {
        thumbPendingBytes.current = Math.max(0, thumbPendingBytes.current - queued.bytes)
      }
      thumbQueue.current = []
      // 切会话时丢弃未提交的重放 staging：否则旧 replay 的 base64 图块滞留内存，
      // 且 isReplaying 残留会让新会话的 live 帧继续被攒进 staging。
      abortReplay(sessionId)
      // 手动恢复已发出 load_session 但 replay_start 未到达时 abortReplay 会早退；
      // 这些标记/计数属于旧连接，无条件复位，避免泄漏给下一个会话。已定稿 turn
      // 的补偿快照/定时器**刻意保留**：有界（MAX_COMPLETED_TURN_SYNCS），且切会话
      // 后在途缩略图完成时仍需据此补写旧会话的那一行。
      isManualRestore.current = false
      pendingRestoreRetry.current = false
      restoreRetry.current = 0
      if (replayResyncTimer.current !== null) {
        window.clearTimeout(replayResyncTimer.current)
        replayResyncTimer.current = null
      }
      replaySync.current = null
      pendingErrorTurnIds.current = null
      turnImageBudget.current = { count: 0, bytes: 0 }
      const ws = wsRef.current
      if (ws && ws.readyState === WebSocket.OPEN) ws.close()
      wsRef.current = null
    }
  }, [sessionId, abortReplay])

  // hydrate 落定 → 放行 preHydrateBuffer：按序回放缓冲帧到当前连接的派发器。
  // 重连（无 remount）时 hydrated 早已 true，缓冲恒空，此 effect 为 no-op。
  useEffect(() => {
    if (!hydrated) return
    hydratedRef.current = true
    // 方案 B（2026-08-18 计划 P0）：hydrate 落定后，把 RAW 残留行收敛成 cooked。
    // 残留来源：turn 结束时前端 WS 不在线（切走/关页面），prompt_done 的
    // syncCompletedTurn 无人执行，该行停在原始帧包裹态（{"v":1,"frames":[...]}，
    // 体积比 cooked 大两个数量级）。hydrate 已把包裹解码成 cooked blocks，此处带
    // dbId 回写——后端 id 路径只 UPDATE blocks 不 INSERT（不产生幽灵行）。streaming
    // 行跳过：后端累积器仍在写它，prompt_done 的正常路径会接管。每会话只执行一次。
    const sid = sessionIdRef.current
    if (sid) {
      const msgs = useChatStore.getState().states[sid]?.messages ?? []
      const payload: SyncMessagePayload[] = []
      for (const m of msgs) {
        const entry = storedRawRowToSyncPayload(m)
        if (entry) payload.push(entry)
      }
      void postSync(sid, payload)
    }
    const buffered = preHydrateBuffer.current
    if (buffered.length === 0) return
    preHydrateBuffer.current = []
    preHydrateBytesRef.current = 0
    const handler = frameHandlerRef.current
    if (handler) for (const { frame } of buffered) handler(frame)
  }, [hydrated, postSync])

  // rAF 停摆兜底：隐藏页 / 最小化窗口 / 后台标签都不派发 rAF（动画帧随渲染一起
  // 停），而 WS 消息照常投递——只靠 rAF 的 flush 会让实时缓冲在用户离开期间只进不出。
  // 这里补一条 1s 定时器：可见时 rAF 早在 16ms 内 flush，定时器命中空缓冲即 no-op；
  // 不可见时它把积压分批提交，避免「回来时一帧吐完半小时」。
  //
  // 它只是第二道防线：隐藏页定时器会被 Chrome 节流到 1/min（5 分钟后 intensive
  // throttling）、iOS 直接挂起，那时真正的硬上限是 LiveBuffer 的「越界即 flush」
  // （utils/liveBuffer.ts）——缓冲不可能随离开时长无限增长。
  useEffect(() => {
    // 包一层：flushLiveBuffer 带 sid 参数（⑨b），直接传会给 setInterval 回调注入
    // delay number 当 sid。
    const id = window.setInterval(() => flushLiveBuffer(), LIVE_BUFFER_FLUSH_FALLBACK_MS)
    return () => window.clearInterval(id)
  }, [flushLiveBuffer])

  const sendPrompt = useCallback((text: string, images?: ImageAttachment[], files?: FileAttachment[]) => {
    const ws = wsRef.current
    const sid = sessionIdRef.current
    const trimmed = text.trim()
    const hasImages = !!images && images.length > 0
    const hasFiles = !!files && files.length > 0
    // 纯附件消息（无文字）合法：粘贴截图 / 只发一个文件直接发送。
    // 空输入是正常的用户输入守卫，静默返回（2026-10-10 计划 ①：不是失败）。
    // !sid 同理静默：无会话上下文时无处展示错误，也与「连接失败」不同类。
    if ((!trimmed && !hasImages && !hasFiles) || !sid) return
    // socket 不可用 = 失败，必须留下可见痕迹（2026-10-10 计划 ①）：旧行为静默
    // return，用户侧「能打字、回车毫无反应」，与假死完全同形。落 store error
    // （错误条渲染路径），不插用户气泡（历史里不该出现从未发出的消息）、不 toast
    // （与既有断连留痕重复打扰）。文案分档读 connectionState：connecting 态提示
    // 重连中而非「未发送」，避免误报失败。
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      useChatStore.getState().setError(
        sid,
        connectionState === 'connecting'
          ? t('chat.sendFail.reconnecting')
          : t('chat.sendFail.disconnected'),
      )
      return
    }
    // 恢复/重放尚未结束：此时发送的 prompt 会与 load_session 竞态，后端可能把它
    // 交给未就绪的 agent 并落出空 assistant 行。输入框已禁用，这里兜底直连/竞态。
    if (isReplaying.current) return
    const s = useChatStore.getState()
    const imageBlocks = images?.map((img) => ({
      type: 'image' as const,
      mimeType: img.mimeType,
      data: img.data,
      thumb: img.thumb,
    }))
    const fileBlocks = files?.map((f) => ({
      type: 'file' as const,
      name: f.name,
      mimeType: f.mimeType,
      size: f.size,
    }))
    s.addUserMessage(sid, trimmed, imageBlocks, fileBlocks)
    try {
      const frame: Record<string, unknown> = { type: 'prompt', text: trimmed }
      if (hasImages) {
        frame.images = images.map((img) => ({
          data: img.data,
          mime_type: img.mimeType,
          // 缩略图只用于落库/历史渲染，转发给 agent 的仍是原图。
          ...(img.thumb
            ? { thumb: { data: img.thumb.data, mime_type: img.thumb.mimeType } }
            : {}),
        }))
      }
      if (hasFiles) {
        frame.files = files.map((f) => ({
          name: f.name,
          mime_type: f.mimeType,
          size: f.size,
          data: f.data,
        }))
      }
      ws.send(JSON.stringify(frame))
      // 新 turn 开始：重置本 turn 的图片预算（turn_state active 到达前也可能先有帧）。
      turnImageBudget.current = { count: 0, bytes: 0 }
      pendingErrorTurnIds.current = null
      // 用户已回到本会话继续输入 → 知晓最新状况，清除旧通知（done/error/decision）。
      // 清除放在 send 成功之后：发送失败时用户正面对错误提示，通知语义不破坏。
      attention.clearAlert(sid)
      s.beginPrompt(sid)
    } catch {
      // send 失败（底层缓冲满 / 连接已坏）：不乐观置 sending，直接报错
      s.markError(sid, 'Failed to send message — connection unavailable')
    }
  }, [attention, connectionState, t])

  const cancel = useCallback(() => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    ws.send(JSON.stringify({ type: 'cancel' }))
  }, [])

  const restore = useCallback(() => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    // 用户显式点恢复 = 新一轮恢复，重置断线续传计数。
    restoreRetry.current = 0
    pendingRestoreRetry.current = false
    isManualRestore.current = true
    ws.send(JSON.stringify({ type: 'load_session' }))
  }, [])

  const respondPermission = useCallback((id: string, optionId: string) => {
    const ws = wsRef.current
    const sid = sessionIdRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN || !sid) return
    try {
      ws.send(JSON.stringify({ type: 'permission_response', id, option_id: optionId }))
    } catch {
      // 发送失败不清队列：审批仍在后端挂着，保留 banner 供重试
      useChatStore.getState().setError(sid, 'Failed to send permission response — connection unavailable')
      return
    }
    // 乐观出队：后端 resolve 成功会广播 permission_resolved（幂等 no-op）；
    // resolve 失败（审批已失效）后端会向本连接回发 permission_resolved 收敛。
    const store = useChatStore.getState()
    store.removePermission(sid, id)
    if ((store.states[sid]?.pendingPermissions ?? []).length === 0) {
      attention.clearAlert(sid)
    }
  }, [attention])

  const setConfigOption = useCallback((configId: string, value: string) => {
    const ws = wsRef.current
    const sid = sessionIdRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN || !sid) return
    useChatStore.getState().patchConfigOptionValue(sid, configId, value)
    ws.send(JSON.stringify({ type: 'set_config_option', config_id: configId, value }))
  }, [])

  return { connectionState, sendPrompt, cancel, restore, respondPermission, setConfigOption }
}

// --- 基线 ref 的有界性（docs/dev/performance-and-safety.md §P1）---
//
// `manualReplayBaseline` 是「每会话一条、单次恢复有效」的数组，按红线三问回答：
//
// 1. **上限是什么**：不复刻第二套数字上限，直接复用 store 自身 messages 的上界——
//    `GET /messages` 的 hydrate 页由后端按条数 + 字节**双预算**切页
//    （`MESSAGES_PAGE_MAX_LIMIT` / `MESSAGES_PAGE_MAX_BYTES`），用户上拉才前插更多页，
//    而 baseline 只在「hydrate 已落定后用户点恢复」这一刻存在，取的就是那一刻已加载
//    的那些行。即上限 = 后端分页预算 × 用户已加载页数，与 store.messages 严格同源。
//    **刻意不加独立 cap**：再写一个 `MAX_BASELINE = N` 会与后端的页预算分叉（一个变
//    另一个不变时，cap 要么提前截断对齐窗口、要么形同虚设），且这里的消息对象是引用
//    拷贝（`[...msgs]`），不额外持有 blocks 副本，内存成本就是 store 已付出的那一份。
// 2. **超限怎么办**：ref 自身不需要超限策略——它不是持续 push 的累积结构，写入点只有
//    replay_start（整份覆盖）与 abortReplay/replay_end（整份清空），生命周期严格包在
//    一次重放内，不可能无界增长。**但消费它的操作需要**：只读扫描在全失配时是
//    O(replay × baseline)，上游分页上限只界住输入不界住这次计算，故扫描本身另有显式
//    预算 `ALIGN_SCAN_BUDGET`（chatStore，取值 = 后端默认页大小；与
//    `MESSAGES_PAGE_MAX_LIMIT` 无直接关系）。
// 3. **用什么测试守住**：`useAcpChat.alignreplay.test.tsx` 的两条集成用例：
//    「恢复失败后基线被清空」（abortReplay 路径，失败的下一次恢复不按陈旧基线对齐）
//    与「空基线时退化为既有全量写回」（基线为空不会被当成可对齐输入）。
//    纯函数侧另由 `chatStore.alignreplay.test.ts` 守住「失配降级为无 id」这条安全边界
//    （含后缀形态的重放仍能对齐、同一基线行不被消费两次、漂移态受扫描预算封顶）。
