import { create } from 'zustand'
import { useGitStore } from './gitStore'
import type { ImageThumb } from '../utils/imageAttachment'

// --- Content block types (Phase 7 structured rendering) ---

export interface TextBlock {
  type: 'text'
  text: string
}

export interface ThoughtBlock {
  type: 'thought'
  text: string
}

export interface ToolCallBlock {
  type: 'tool_call'
  toolCallId: string
  title?: string
  status: 'running' | 'completed' | 'failed' | 'updating'
  kind?: string
  content?: string
  locations?: string[]
}

/** Partial tool-call event; undefined fields preserve the existing card's values. */
export interface ToolCallUpdate {
  toolCallId: string
  title?: string
  status?: ToolCallBlock['status']
  kind?: string
  content?: string
  locations?: string[]
}

export interface PlanEntry {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

export interface PlanBlock {
  type: 'plan'
  entries: PlanEntry[]
}

// �����嵥��todos / task list������ ACP ��׼���塪���� agent ˽��Լ��
// ��OpenCode �ù��ߵ��� + JSON ������أ����� agent ������Ƕ�ı����Զ���֪ͨ����
// �ʰ� ��8 ��ʵ�ּ����ԣ���������̬ʶ�𣬶� status/priority ����ʽ���ˣ����󶨵�һʵ�֡�
export type TodoStatus = 'pending' | 'in_progress' | 'completed'
export type TodoPriority = 'low' | 'medium' | 'high'

export interface TodoEntry {
  content: string
  status: TodoStatus
  priority: TodoPriority
}

export interface TodoBlock {
  type: 'todo'
  /** ��ѡ���⣨�� agent �����嵥������ȱʧʱ UI �ü������ס� */
  title?: string
  entries: TodoEntry[]
}

export interface SystemBlock {
  type: 'system'
  label: string
  /** 可选结构化详情（权限超时行动说明"错过了什么"）：缺失时按纯文案渲染
   *  （2026-08-18 起的历史 system 行只有 label）。 */
  detail?: SystemBlockDetail
  /** mid-turn 内联告知的去重 id（与后端帧 `_meta.omnitermSystem.id` 同值）。
   *  live 时它是独立的 system 消息；turn_snapshot / 聚焦补拉把同一告知从
   *  assistant 行解出后，按此 id 去掉重复的独立消息。独立 system 行（turn
   *  失败等）没有该字段。 */
  noticeId?: string
}

/** system 消息的结构化详情（后端 reaper 权限超时行动 / turn 非正常结束判定下发，前端本地化渲染）。
 *  turn 失败载荷只有 `stop_reason`（协议 snake_case 原值），渲染侧据此区分要不要展开权限详情区。 */
export interface SystemBlockDetail {
  /** 本轮结束的协议原值（refusal / cancelled / end_turn / `_`前缀自定义值…），
   *  未知值原样透出（AGENTS.md §8）——`system.turnFailed.*` 文案经 {{reason}} 插值引用。 */
  stop_reason?: string
  /** 超时时长（秒；2026-10-01 起的后端载荷，0 = 「总是」档）。 */
  seconds?: number
  /** 超时时长（分钟）。只存在于 2026-10-01 之前写入的历史行，渲染时按
   *  minutes × 60 回退成秒（见 `utils/permTimeout.ts`）；新写入不再产出此字段。 */
  minutes?: number
  /** 触发审批的工具名/标题。 */
  tool?: string
  /** 工具类型（execute / read / edit …）。 */
  kind?: string
  /** 请求内容预览（后端已截断）。 */
  content?: string
  /** 内容预览被省略的字符数（0/缺失 = 未截断）。 */
  content_omitted?: number
  /** 当时的可选项标签（协议原序）。 */
  options?: string[]
  /** auto 模式自动选中的选项标签；abort 模式缺失。 */
  selected?: string
  /** 同期处理但未展开详情的其他未决审批数。 */
  extra?: number
  /** 后台任务（Workflow / 后台 Bash）名称；由 ACP `async_task_*` 扩展产生。 */
  async_task_name?: string
  /** 后台任务类型（workflow / shell / monitor …）。 */
  async_task_type?: string
  /** 后台任务状态（running / paused / completed / failed / stopped）。 */
  async_task_state?: string
  /** 任务结束摘要（agent 提供，已截断）。 */
  async_task_summary?: string
}

// 图片块：user 气泡是用户附件（F03）；assistant 气泡是 agent 输出里的
// `ContentBlock::Image`（如截图/生成图）。两处共用同一渲染与落库口径。
export interface ImageBlock {
  type: 'image'
  mimeType: string
  /** Base64 数据（不含 data URI 前缀）。 */
  data: string
  /** 缩略图（落库/渲染用）；无则渲染原图（旧数据或后端回退存了原图）。 */
  thumb?: ImageThumb
  /** live 帧的块定位 id（异步回填缩略图用）；落库时丢弃。 */
  imageId?: string
  /** 落库超限，只保留占位：历史行显示提示而不是图片，避免原图撑爆分页预算。 */
  omitted?: boolean
  /** 占位原因（决定提示文案）：`size` = 落库体积超限；`limit` = 本轮图片数量/总量超限。 */
  omittedReason?: 'size' | 'limit'
  /** 被合并进这一个占位块的超限图片数（`limit` 占位用）。超限后**不再逐帧追加块**：
   *  帧数由 agent 决定，逐帧占位等于把无界增长从图片数据换成块数量（§P1）。 */
  omittedCount?: number
}

// 文件附件：用户消息的普通文件（对应 ACP `ContentBlock::Resource` 的 blob 形态）。
// 只保留元数据——文件内容不落库（历史气泡只需文件名 chip），与图片只落缩略图同理。
export interface FileBlock {
  type: 'file'
  name: string
  mimeType: string
  /** 原始字节数，chip 展示用。 */
  size: number
}

export type ContentBlock = TextBlock | ThoughtBlock | ToolCallBlock | PlanBlock | TodoBlock | SystemBlock | ImageBlock | FileBlock

// --- Agent terminal activity (from ACP `terminal/create`) ---
// Surfaces commands the agent runs in background terminals so they aren't silent.

export interface TerminalActivity {
  id: string
  command: string
  args: string[]
  status: 'created' | 'exited'
  exit_code: number | null
}

// --- Permission request (ephemeral, not persisted as a message block) ---

export interface PermissionOption {
  option_id: string
  kind: string
  name?: string
}

export interface PendingPermission {
  id: string
  options: PermissionOption[]
  toolName?: string
  toolKind?: string
  /** 预览文本：unified diff 或工具入参（来自 toolCall.content / rawInput），缺省时 banner 降级为纯文本 */
  content?: string
  locations?: string[]
}

/** 未决审批队列上限（防无界累积红线）：超限丢弃新到达项并 warn——实践中 agent
 *  并发审批数远小于此值，触发即上游异常，保留已展示的旧项比静默丢新项更安全。 */
export const MAX_PENDING_PERMISSIONS = 16

/**
 * 单个 assistant 消息内保留的 agent 图片张数上限。图片张数/总体积由 agent 决定
 * （performance-and-safety §P1/P4：不能只限单张），超限的图片以显式占位块落地，
 * 不让一条消息无限持有原图 base64。实践中一轮输出远小于此值。
 */
export const MAX_AGENT_IMAGES_PER_MESSAGE = 64

/** 单个 assistant 消息内保留的 agent 图片 base64 总字节上限（ASCII 字符数）。 */
export const MAX_AGENT_IMAGE_BYTES_PER_MESSAGE = 32 * 1024 * 1024

// --- Replay batching ---
//
// 重放（replay）期间后端会把历史记录逐帧以大批量 `session_update` 推回。若前端�?
// 每一帧各调一�? store action，数百条消息 = 数百次整列表重渲染，导致重放极慢�?
// 因此提供 `applyReplayBatch`：前端把一帧内（或一动画帧内攒下的）多条重放帧先
// 分类�? `SessionUpdateAction`，再一次性提交，store 内部只做一�? state 变换 +
// 一次重渲染，把重放成本�? O(N 次渲�?) 降到 O(渲染帧数)�?

export type SessionUpdateAction =
  | { kind: 'appendText'; text: string }
  | { kind: 'appendThought'; text: string }
  /** agent 输出的图片（ACP `AgentMessageChunk` 的 image content block）。
   *  `omittedReason:'limit'` = 调用方已判定本轮图片预算超限，仅落占位块。 */
  | { kind: 'appendImage'; mimeType: string; data: string; imageId?: string; thumb?: ImageThumb; omittedReason?: 'limit' }
  /** live 图片的缩略图异步回填（只用于落库，按 `imageId` 定位）。 */
  | { kind: 'attachImageThumb'; imageId: string; thumb: ImageThumb }
  | { kind: 'setMode'; mode: string }
  | { kind: 'upsertTool'; toolCallId: string; title?: string; status?: string; toolKind?: string; content?: string; locations?: string[] }
  | { kind: 'setPlan'; entries: PlanEntry[] }
  | { kind: 'setTodos'; title?: string; entries: TodoEntry[] }
  | { kind: 'setUsage'; usage: Record<string, unknown> }
  | { kind: 'setCommands'; commands: SlashCommand[] }
  | { kind: 'setConfigOptions'; options: ConfigOption[] }
  /** ACP `UserMessageChunk`（session/load 重放）：文字与图片分片共享同一
   *  `messageId`，store 按 `messageId` 合并成一条用户消息。 */
  | {
      kind: 'addUserMessage'
      text: string
      messageId?: string
      /** `UserMessageChunk` 的 image content block（重放的用户图片附件）。 */
      image?: { mimeType: string; data: string; imageId?: string; thumb?: ImageThumb }
    }
  /** mid-turn SYSTEM 告知：内联进尾部 assistant 消息（随过程容器折叠）。 */
  | { kind: 'appendSystemBlock'; label: string; detail?: SystemBlockDetail; noticeId?: string }
  /** 独立 SYSTEM 消息（turn 失败 / 无活跃 turn 的兜底告知）。 */
  | { kind: 'pushSystem'; label: string; detail?: SystemBlockDetail; noticeId?: string }
  | { kind: 'drop' }

// --- Config options (mode / model / thinking level selectors) ---

export interface ConfigSelectOption {
  value: string
  name: string
  /** Agent 提供的选项说明（ACP `SessionConfigSelectOption.description`），
   *  同名选项的唯一区分信息——如模型消耗倍率 "x0.05 credits"。
   *  只在点开后的选项列表渲染；常驻的配置按钮 / 「高级」行头不显示。 */
  description?: string
}

export interface ConfigOption {
  id: string
  name: string
  category: string
  currentValue: string
  options: ConfigSelectOption[]
}

// --- Slash commands (agent-advertised via AvailableCommandsUpdate) ---

export interface SlashCommand {
  name: string
  description: string
  hint?: string
}

// --- Message model ---

/**
 * 一个 turn 定稿结算出的读数，随 WS `prompt_done` 帧下发（`duration` 字段）：
 * `workMs` = agent 工作时间，`waitMs` = 其中等真人审批的时间；
 * `toolMs`/`tps` = 工具耗时与输出速率估算（null = 该读数为空：工具跟踪失效 /
 * 无可测流式窗口）；`finishedAt` = turn 定稿时刻（RFC3339，底部读数主段
 * 「结束于 14:32」据此显示）；`ttftMs` = 首字延迟 TTFT（null/缺省 = 本轮无非空文本
 * 输出）。全部由后端累积器结算（前端不计算，见 work-time 计划 E23/E28）。
 */
export interface TurnDuration {
  workMs: number
  waitMs: number
  toolMs?: number | null
  tps?: number | null
  ttftMs?: number | null
  finishedAt?: string | null
}

export interface ChatMessage {
  id: string
  /**
   * The real `chat_messages.id` row id, when known. Set for hydrated messages
   * (`GET /messages` returns row ids) and for the in-progress turn once the
   * backend pushes its `row_id` down (`turn_snapshot` / `prompt_done`). Absent
   * for messages the frontend minted itself (live streaming before any snapshot,
   * replay reconstruction) — their `id` is a local `genId()` value that does not
   * exist in the DB.
   *
   * Why a separate field instead of reusing `id`: the sync endpoint treats a
   * supplied id as authoritative and updates exactly that row, so claiming a
   * local id is a DB id would silently target nothing. See
   * `messagesToSyncPayload` and `chat_persistence::sync_messages`.
   */
  dbId?: string
  role: 'user' | 'assistant' | 'system'
  /** Plain-text accumulator �? kept for persistence hydration compatibility. */
  text: string
  /** Structured content blocks for rich rendering. */
  blocks: ContentBlock[]
  createdAt: number
  streaming?: boolean
  /**
   * True for queued follow-up messages that were lost on disconnect (see
   * `addUndeliveredMessage`). Renders with a visual marker so the user knows
   * the text is recorded but was never delivered to the agent. Never persisted
   * to DB (filtered out in `useAcpChat.syncToDb`); lives only in the
   * in-memory chatStore until the session unmounts.
   */
  undelivered?: boolean
  /**
   * True when this row's `blocks` came from the backend accumulator's raw-frame
   * wrapper (`{"v":1,"frames":[...]}`) and decoded to a non-empty structure.
   * Set only by the hydrate conversion (`ChatView.toChatMessages`); used by
   * `useAcpChat`'s hydrate-settled effect to write the cooked blocks back with
   * the real `dbId` (see `storedRawRowToSyncPayload`). Rows whose frames
   * decoded to nothing are left unmarked — overwriting them with the text
   * fallback would destroy frames a future classifier could interpret.
   */
  rawStored?: boolean
  /**
   * 该 turn 的**结算**工作时长（ms，已扣除 `waitMs`）。来源只有两个：hydrate 路径
   * （`GET /messages`）与 `markDone` 收到的 `prompt_done` 帧载荷。定稿值恒由后端算。
   *
   * 流式期间气泡底部跳动的数字是另一回事：`utils/turnStats` 缓存的后端
   * `turn_stats` 推送读数（前端只显示不计算），`prompt_done` 一到即被本字段取代。
   *
   * `undefined` = 未知（迁移前的历史行、或尚未定稿的在建消息），
   * 语义上区别于 `0`（确实零时长）。
   */
  durationMs?: number | null
  /** 该 turn 内等真人审批的挂起时长（ms）。同上，`undefined` = 未知。 */
  waitMs?: number | null
  /**
   * 该 turn 可归因于工具执行的时长（ms，后端估算并落库）。来源同 `durationMs`；
   * hydrate 自 `chat_messages.tool_ms`（刷新后常驻），`prompt_done` 时由后端结算
   * 下发。`undefined`/`null` = 无读数（历史行 / 跟踪越界失效），0 同样不渲染。
   */
  toolMs?: number | null
  /**
   * 该 turn 的输出速率估算（tokens/s，后端结算并落库）。来源同 `durationMs`；
   * `undefined`/`null` = 无可测流式窗口（历史行 / 未测得）。仅用于显示。
   */
  tps?: number | null
  /**
   * 该 turn 的首字延迟 TTFT（ms，后端在工作坐标上实测并落库，已扣审批等待）。来源同
   * `durationMs`；`undefined`/`null` = 迁移前历史行或本轮无非空文本输出，不渲染。
   */
  ttftMs?: number | null
  /**
   * 该 turn 的定稿时刻（RFC3339，UTC 墙钟）。来源同 `durationMs`；hydrate 自
   * `chat_messages.finished_at`，`prompt_done` 时由后端结算下发（与落库同一值，
   * 刷新前后显示一致）。底部读数主段「结束于 14:32」由它格式化（`formatHoverTime`：
   * 今天 → HH:mm，跨天带日期）。`undefined`/`null` = 迁移前的历史行 —— 该段不渲染
   * （用户拍板不为老数据回退「已工作」，见 work-time 计划 E25）。
   */
  finishedAt?: string | null
  /**
   * mid-turn SYSTEM 告知归属的 turn 行 id（= 目标 assistant 行的 `dbId`）。
   * `GET /messages` 的 `turnRowId` 透传；null/缺省 = 无归属（turn 失败等终态告知）
   * 或迁移前的历史行。`relocateOrphanSystemMessages` 据此把独立 system 行归块进
   * 对应 turn 的过程容器（计划 2026-10-26 D2）。
   */
  turnRowId?: string | null
}

interface ChatSessionState {
  messages: ChatMessage[]
  sending: boolean
  error: string | null
  mode: string | null
  sessionEnded: boolean
  /** 正在从后端重放历史记录（replay_start �? replay_end 之间），�? UI 显示恢复指示�? */
  replaying: boolean
  /**
   * 未决审批队列（按到达序；UI 只显示队首，应答后出队露出下一个）。
   * 后端 PermissionManager 支持并发多个 request_permission，单槽会互相覆盖
   * 导致被覆盖项无 UI 入口、会话卡死。权威清除路径只有 permission_resolved
   * 帧、permissions_synced 对账与 markError（turn 出错 / 连接死亡）。
   */
  pendingPermissions: PendingPermission[]
  usage: Record<string, unknown> | null
  commands: SlashCommand[]
  configOptions: ConfigOption[]
  /**
   * 配置栏置灰只读标志：true = 当前 configOptions 来自 hydrate 注入的快照
   * （GET /messages 下发，会话已结束无活 agent），仅作展示、不可交互。
   * 解除的唯一路径是后续任一 live/replay 的 setConfigOptions 配置帧
   * （applyTopLevelActions 合并时一并置 false）——恢复会话后配置栏自动点亮。
   */
  configReadOnly?: boolean
  terminalEvents: TerminalActivity[]
  /** 当前待办列表看板数据（独立于 messages，固定在输入框上方展示）。 */
  todos: TodoEntry[]
  todosTitle: string | undefined
  /**
   * Queued follow-up message — N=1 single-slot buffer for the next user prompt
   * to send after the current in-flight prompt finishes. Drained automatically
   * by `useAcpChat` on `prompt_done`; never crosses the WS on its own. Cleared
   * by `clearQueuedMessage` (chip ✕ click) or overwritten by the next
   * `enqueueMessage`. Mirrored to `sessionStorage` so F5 in the same tab does
   * not drop the user's next message.
   */
  queuedMessage: string | null
  /**
   * F03: agent 是否声明 `promptCapabilities.image`（后端 capabilities 帧下发）。
   * undefined = 尚未收到声明，UI 按不支持处理（保守降级）。
   */
  imageSupported?: boolean
  /**
   * agent 是否声明 `promptCapabilities.embeddedContext`（后端 capabilities 帧下发）。
   * 文件附件的门控（@path 引用共用此能力，但那条链在缺失时降级内联）。undefined =
   * 尚未收到声明，UI 按不支持处理（保守降级）。
   */
  embeddedContextSupported?: boolean
  /**
   * agent 是否声明 `sessionCapabilities.delete`（后端 capabilities 帧下发）：
   * 删除该会话时能否顺带抹掉 agent 侧记录。
   *
   * 三态语义（缺一不可，undefined 与 false 必须区分）：
   * - `true`：已知支持 → 删除确认弹窗可勾选；
   * - `false`：已知**不支持**（连接过、initialize 明确未声明）→ 勾选框禁用；
   * - `undefined`：未知（本浏览器从未连过该会话 / 后端重启后未恢复）→ 同样禁用，
   *   文案按「未确认支持」表述。宁可漏删、不可谎报已删（计划 D3）。
   */
  agentDeleteSupported?: boolean
  /** 当前会话所用 agent 的 display_name，用于聊天气泡显示 agent 身份（后端 capabilities 帧下发）。 */
  agentName?: string
  /**
   * ChatView 的 GET /messages hydrate 是否已落定。useAcpChat 据此放行
   * preHydrateBuffer：落定前会改动消息列表的帧先缓冲，避免抢跑 hydrate 丢历史。
   */
  hydrated?: boolean
  /**
   * 本页面生命周期内该会话发生过 WS 断连（广播帧无补发，store 可能已陈旧）。
   * useAcpChat 在 onclose（非主动拆除）时置 true；ChatView 在聚焦/可见性恢复
   * （或挂载）时据此决定是否补拉最新一页合并，成功后置 false。chatStore 无
   * persist，刷新即清零——而刷新本身会重新 hydrate，语义自洽。
   * 规则与取舍见 docs/dev/plans/2026-10-01-acp-refocus-latest-merge.md D1。
   */
  needsCatchUp?: boolean
  /**
   * 历史分页游标（后端 `nextCursor`）：指向比已加载的最旧一条更早的那页。
   * `null`/`undefined` = 已到历史开头，不再上拉加载。唯一信号源，不另存 hasMore。
   */
  historyCursor?: string | null
  /** 上拉加载更早历史的 in-flight 标志（防重入 + 顶部加载指示）。 */
  loadingHistory?: boolean
}

interface ChatActions {
  appendChunk: (sessionId: string, chunk: string) => void
  /** 重放批量提交：一次性把多条重放帧合并进 state，只触发一次重渲染�? */
  applyReplayBatch: (sessionId: string, actions: SessionUpdateAction[]) => void
  appendThought: (sessionId: string, chunk: string) => void
  upsertToolCall: (sessionId: string, entry: ToolCallUpdate) => void
  setPlan: (sessionId: string, entries: PlanEntry[]) => void
  setTodos: (sessionId: string, title: string | undefined, entries: TodoEntry[]) => void
  pushSystemEvent: (sessionId: string, label: string, detail?: SystemBlockDetail, noticeId?: string) => void
  addUserMessage: (sessionId: string, text: string, images?: ImageBlock[], files?: FileBlock[]) => void
  /** Add a queued message that was lost on disconnect (e.g. WS closed before `prompt_done`).
   *  Renders as a normal user message with `undelivered: true` so the user can see what
   *  they tried to send. Not persisted to DB; cleared on session remount. */
  addUndeliveredMessage: (sessionId: string, text: string) => void
  markDone: (sessionId: string, timing?: TurnDuration, rowId?: string) => void
  markError: (sessionId: string, message: string, rowId?: string, rowIds?: readonly string[]) => void
  beginPrompt: (sessionId: string) => void
  /** Store the next user message in the N=1 queue slot. Trimmed; empty text is a no-op.
   *  Mirrored to sessionStorage. */
  enqueueMessage: (sessionId: string, text: string) => void
  /** Clear the queue slot (called on chip ✕ click or after successful drain). Removes
   *  the sessionStorage mirror as well. */
  clearQueuedMessage: (sessionId: string) => void
  /** Hydrate the queue slot from sessionStorage on ChatInput mount. No-op if the slot
   *  is already populated (a fresh `enqueueMessage` should win over a stale cache). */
  hydrateQueuedMessage: (sessionId: string, text: string) => void
  setMode: (sessionId: string, mode: string) => void
  setError: (sessionId: string, message: string | null) => void
  hydrate: (sessionId: string, messages: ChatMessage[], historyCursor?: string | null) => void
  /** 上拉加载更早历史：置 in-flight 标志（防重入）。 */
  beginLoadHistory: (sessionId: string) => void
  /** 前插更早的一页历史并推进游标，同时清 in-flight 标志（单次 set 原子提交）。
   *  消息为空时仍推游标（可能整页被后端去重/过滤），避免上拉卡死。 */
  prependMessages: (
    sessionId: string,
    messages: ChatMessage[],
    historyCursor: string | null,
  ) => void
  /**
   * 消息窗口**整体替换**（F06 定位页，plan D8）：把窗口换成定位页的内容，并把
   * 历史游标重置为该页最旧行——替换后「继续上翻加载更早」从该页最旧行接上，
   * 语义正确。
   *
   * 为什么是替换而不是前插：前插会让目标消息与已加载的新消息之间出现空洞
   * （中间那几页没加载），滚动位置计算随之失真。
   *
   * 不动 todo 板：它是会话级产物（由完整消息推导），窗口替换只是换了可见范围，
   * 不是会话内容变了——与 `prependMessages` 的口径一致。
   */
  replaceMessages: (
    sessionId: string,
    messages: ChatMessage[],
    historyCursor: string | null,
  ) => void
  /** 置会话 hydrate 落定标志：ChatView 的 GET /messages 落定后调用，放行 useAcpChat 缓冲。 */
  setHydrated: (sessionId: string, hydrated: boolean) => void
  /** 断连标记：本页面生命周期内该会话 WS 断过（广播无补发，store 可能陈旧）。
   *  ChatView 聚焦/可见性恢复时据此补拉最新一页；useAcpChat onclose 置位。 */
  setNeedsCatchUp: (sessionId: string, needs: boolean) => void
  /** 聚焦/断连恢复后把 GET /messages 最新一页合并进 store（DB 权威；只读消息
   *  列表，不触发任何回写）。合并规则见 mergeLatestMessages 实现注释。 */
  mergeLatestMessages: (sessionId: string, messages: ChatMessage[]) => void
  /** 重连续接：用进行中 turn 的快照（已解码 blocks）按 rowId 替换/收编在建 assistant
   *  消息，无匹配则收编末尾 streaming assistant，再无则追加。置 streaming 供 live 帧续接。 */
  applyTurnSnapshot: (
    sessionId: string,
    snapshot: { rowId: string; text: string; blocks: ContentBlock[] },
  ) => void
  /** D7「引用到输入框」通道：写入待插入文本，ChatInput 挂载时按 sessionId 消费。 */
  requestInsert: (sessionId: string, text: string) => void
  /** 消费 pendingInsert（ChatInput 用掉后立即清空，避免切会话后旧引用复活）。 */
  consumeInsert: () => void
  /** 文件拖拽到输入框：写入待插入的 @ 引用绝对路径（空数组 no-op）。 */
  requestMention: (sessionId: string, paths: string[]) => void
  /** 原子消费 pendingMention：匹配 sessionId 时取出并清空，否则返回 null。 */
  consumeMention: (sessionId: string) => string[] | null
  markEnded: (sessionId: string) => void
  clearEnded: (sessionId: string) => void
  /** 审批入队（upsert）：id 已存在则原位替换（重放/重发不产生重复项），否则追加。 */
  setPermission: (sessionId: string, permission: PendingPermission) => void
  /** 按 id 出队（permission_resolved / 用户应答）。 */
  removePermission: (sessionId: string, id: string) => void
  /** 对账：只保留 id 在集合内的审批（permissions_synced 帧携带后端权威 pending 集合）。 */
  reconcilePermissions: (sessionId: string, ids: ReadonlySet<string>) => void
  setReplaying: (sessionId: string, replaying: boolean) => void
  /** 双缓冲原子提交：用攒齐的重放帧从空白状态重建会话，staged 为空时不动现有状态。
   *  等价「清空 + 重放 + finalize」，但不存在清空后无回填的空窗。 */
  commitReplay: (sessionId: string, actions: SessionUpdateAction[]) => void
  setUsage: (sessionId: string, usage: Record<string, unknown>) => void
  setCommands: (sessionId: string, commands: SlashCommand[]) => void
  /**
   * 注入 hydrate 快照（GET /messages 的 configOptions 字段）：已结束会话的
   * 最后已知配置状态。readOnly=true 时配置栏置灰只读；活会话刷新（agentLive）
   * 也注入值以消除配置栏空窗，但不置灰。live/replay 配置帧经
   * applyTopLevelActions 覆盖时自动解除只读，无独立 setConfigOptions setter
   * （防绕过不变式；原零调用的独立 setter 已删，live 路径一直走 applyReplayBatch）。
   */
  setConfigSnapshot: (sessionId: string, options: ConfigOption[], readOnly: boolean) => void
  /** F03: 记录 agent 是否支持图片 prompt（后端 capabilities 帧）。 */
  setImageSupported: (sessionId: string, supported: boolean) => void
  /** 记录 agent 是否支持 embeddedContext（文件附件门控，后端 capabilities 帧）。 */
  setEmbeddedContextSupported: (sessionId: string, supported: boolean) => void
  /** 记录 agent 是否声明 `sessionCapabilities.delete`（删除确认勾选框的能力门控）。 */
  setAgentDeleteSupported: (sessionId: string, supported: boolean) => void
  /** 设置当前会话 agent 的显示名（后端 capabilities 帧下发）。 */
  setAgentName: (sessionId: string, name: string) => void
  patchConfigOptionValue: (sessionId: string, configId: string, value: string) => void
  upsertTerminalActivity: (sessionId: string, event: TerminalActivity) => void
  reset: (sessionId: string) => void
}

const EMPTY: ChatSessionState = {
  messages: [],
  sending: false,
  error: null,
  mode: null,
  sessionEnded: false,
  replaying: false,
  pendingPermissions: [],
  usage: null,
  commands: [],
  configOptions: [],
  terminalEvents: [],
  todos: [],
  todosTitle: undefined,
  queuedMessage: null,
}

const QUEUE_STORAGE_PREFIX = 'omniterm_chat_queue:'
const queueStorageKey = (sessionId: string) => `${QUEUE_STORAGE_PREFIX}${sessionId}`

/**
 * `alignReplaySyncPayload` 单条重放消息最多检查的基线行数。
 *
 * ## 为什么需要它
 *
 * 对齐扫描是「只读不提交」的（见该函数 doc-comment 的安全说明）：失配时指针不动，
 * 于是**全失配**这一退路径上每条重放消息都要重扫剩余基线 —— O(replay × baseline) 次
 * `startsWith`，每次还在多 KB 文本上跑。上游的分页预算只界住**输入**（单页行数），
 * 不界住**这次操作**：用户上拉加载过 P 页历史后 `store.messages` 可达 100·P 行，一次
 * 恢复要在主线程上同步扫完它们 —— 正是 D4 翻盘条件预料的「各实现重放与累积器行无法
 * 稳定对齐」那种多实现漂移场景，也是用户最需要 UI 有响应的时刻（罕见的手动操作 +
 * 正在等他看到结果）。
 *
 * ## 取值的依据
 *
 * 等于后端**默认**每页行数 `MESSAGES_PAGE_DEFAULT_LIMIT`（=100）：前端拉 `/messages`
 * 刻意不传 limit（`ChatView.tsx`：页大小与字节预算由后端守），故一次恢复的基线通常
 * 就是一页 hydrate 行（≈100 行）。而 1:1 对齐的回合每条消息只检查 ~1 个候选（第一个
 * 候选即命中，命中即 `break`、`examined` 每条重新计数）—— 所以 100 是「单页正常会话
 * 绝不被截断」与「漂移态不至于拖垮主线程」之间的一个宽裕中点。
 *
 * 它与 `MESSAGES_PAGE_MAX_LIMIT`（=500，客户端自选 limit 的硬上限）**无直接关系**：
 * 两者不同源，真正的同源量是后端默认页大小。若后端改默认页大小，这里应同步重估。
 *
 * ## 这是安全阀，不是正确性机制
 *
 * 预算耗尽 = 该条消息放弃搜索、降级为**不带 id**（既有且已被测试固化的行为）。
 * 它不改变任何一条**本该命中**的消息能否命中：`examined` 每条消息重新计数、命中即
 * break，故 1:1 形态下计数器恒为 1，与基线总量、用户上拉过多少页**完全无关**
 * （实测 150 轮 / 300 条完全对齐的多页重放：300 条全部命中，无一条被预算砍掉）。
 * 预算只让「本来就会连续失配的消息早点失配」——除非同一角色下连续 100 行都不是它，
 * 那已属于上述漂移退路径。
 */
const ALIGN_SCAN_BUDGET = 100

/**
 * 从列表**尾部向前**的有界候选扫描：返回最后一条通过 `pred` 的元素下标，无命中或
 * 检查数耗尽 `ALIGN_SCAN_BUDGET` 时返回 -1。
 *
 * 服务于 `mergeLatestMessages` 的 rule 3/4 候选匹配（user echo 去重 / assistant 前缀
 * 对账）：与 `alignReplaySyncPayload` 的对齐扫描是**同族操作**（在基线里逐条比较文本、
 * 命中即停、靠「从最近处开始」控制常见成本），故共用同一预算常量与同一「超限即降级」
 * 语义——预算耗尽 = 放弃该条候选匹配，调用方走既有的 `createdAt` 顺序插入（宁添不缺
 * 的安全路径），不中断整体合并。
 *
 * 全失配时它是 O(扫描宽度 × 文本长度) 的同步主线程工作，与对齐侧被同一条 §P1 红线
 * 界住：补拉的 incoming 行数由后端分页预算界住（≤500），但每条要扫的 `merged` 是
 * 用户上拉过 P 页后的全列表（100·P 行），无预算时两者相乘就是几十万次 `startsWith`。
 *
 * 不抽成 align 也调用的「共享扫描体」：对齐扫描从 cursor 向后（更旧方向）、还叠加
 * 整场总量预算与指针提交，方向相反、维度不同，强行参数化方向是为共享而共享。
 */
function boundedTailScan<T>(items: readonly T[], pred: (item: T) => boolean): number {
  let examined = 0
  for (let i = items.length - 1; i >= 0 && examined < ALIGN_SCAN_BUDGET; i--) {
    examined += 1
    if (pred(items[i])) return i
  }
  return -1
}

/**
 * `alignReplaySyncPayload` **整场**扫描的候选检查总量上限（`MAX_ALIGN_COMPARISONS`
 * = `replay × baseline × 文本长度` 这个积里，唯一还没被界住的那一维）。
 *
 * ## 为什么 ALIGN_SCAN_BUDGET 不够（上限维度必须匹配真实增长维度，§P1 三问 1）
 *
 * 单条预算只压住「一次扫描」的宽度，压不住扫描的**次数**：总量 = 重放条数 × 每条预算
 * × 每次比较的文本长度。三个乘数中：
 * - 每条预算由 `ALIGN_SCAN_BUDGET` 界住（100）；
 * - 文本长度由 `MAX_TEXT_BYTES` / 分页字节预算间接界住（KB 量级）；
 * - **重放条数完全无上限** —— `session/load` 重放的是**完整历史**，与后端分页预算
 *   无关：用户上拉加载过 P 页历史后，基线有 100·P 行，而重放条数同样可达 100·P。
 *   全失配（同一角色连续都不是它）时，两者相乘就是几十万次同步 `startsWith`，
 *   全部卡在主线程上。
 *
 * 独立审查实测（2026-09，agent 不重放 user prompt 时 DB 即纯 assistant 行 + 4.8KB
 * 公共前缀）：replay=1000 → **1404ms** 冻结；4KB 共享前缀 × 5000 条 → **3498ms**。
 * 而「正常漂移形态」（文本短、不共享前缀）只要 3ms —— 也就是说只测后者的测量看
 * 不出问题，但用户在长会话上做的是同一次手动恢复：**冻结秒级 = 界面无响应**。
 *
 * ## 取值依据
 *
 * 5000。三条约束的交集：
 * 1. **正常会话永远摸不到**：1:1 对齐时每条消息第一个候选即命中即 break，总量 ≈ 重放
 *    条数（每条只花 1 次比较）。5000 条比较覆盖 ≈5000 条重放消息，远超任何真实会话的
 *    单次恢复规模（一条重放消息 = DB 里一行，前端 100·P 行的基线对应同样量级的重放，
 *    而 hydrate 首屏就已是 100 行）。
 * 2. **病态形态仍可感知地快**：候选检查是 `startsWith`，最坏情况下每次在 KB 级文本上
 *    跑。5000 次 × 数 KB ≈ 30-140ms 量级的同步开销，是「用户点了一次恢复、顿一下」而
 *    不是「界面冻结数秒」。
 * 3. **与 `ALIGN_SCAN_BUDGET` 的关系**：它是这个常量的「条数维度」补全 —— 100 是宽度、
 *    这里是总量，两者共同给出 `O(min(重放, 5000) × min(基线, 100))` 的有界工作量。
 *    不写成 `ALIGN_SCAN_BUDGET × N`：那样只是在两个常数间再造一个派生常数，看不出
 *    「它界住的是总量」这层意图。
 *
 * ## 超限策略：**整场降级**，不是单条降级
 *
 * 总量耗尽即**放弃整场对齐**，降级为「不带任何 id 的全量写回」——也就是
 * `messagesToSyncPayload` 的既有行为（无 id → 后端文本匹配 → INSERT）。选择整场而不是
 * 单条降级：走到这里说明这场重放的形状已经病态（全失配 × 大体量），此时继续逐条对齐
 * 只会让每条都带上「碰巧通过守卫」的 id，收益低而风险高（守卫是对的，但病态形态下
 * 副产品不可预期）；而全量无 id 写回是今天已存在、已被两条集成测试固化的路径，最坏
 * 结果只是可能 INSERT 重复行（可发现、用户可删会话），绝不是不可恢复的数据损坏。
 *
 * ## 信号怎么传给调用方：**挂在载荷数组上的 `degraded` 布尔属性**
 *
 * `alignReplaySyncPayload` 返回的仍是 `SyncMessagePayload[]`（**不改返回类型**，
 * 调用方 `useAcpChat.ts:1009` 的 `alignedSync.length > 0` 分支因此不用动），另加一个
 * 同对象的布尔属性 `degraded`：`true` = 总量超限、已整场降级。
 *
 * 为什么不用「返回空数组」表达降级：那条路径在本函数里几乎不可达 —— user/assistant
 * 消息只要有一条就产生一个 entry，纯失配不会让载荷为空（`alignedSync.length === 0`
 * 只在 replay 本身为空时成立，而那由外层 `buildReplayMessages(...).length > 0` 门控
 * 先拦掉了）。把降级编码成空数组 = 依赖一条碰巧的路径，超限时调用方无法与「对齐结果
 * 为空」区分，只能静默落到别的分支。显式属性让调用方能区分两者（且将来要接这个信号
 * 时不必再改返回类型），测试也能直接断言超限语义而不断言内部计数器。
 *
 * 挂在数组上而不是 `{ payload, degraded }`：调用方现在读到的是一个数组字面量，
 * `JSON.stringify({ messages })` 与 `[...]` 展开都只看到数组自身，行为与改动前逐字节
 * 一致（已由下方既有用例与 hook 集成测试固化）。代价是这个属性不参与结构化类型检查 ——
 * 故用模块私有类型 `AlignedSyncPayload` 收口，让超限信号的读点只有一处。
 */
const MAX_ALIGN_COMPARISONS = 5000

/**
 * `alignReplaySyncPayload` 的返回类型：**载荷数组本体 + 一个 `degraded` 只读属性**。
 *
 * 为什么信号挂在数组上而不是返回 `{ payload, degraded }`：
 * 1. 调用方 `useAcpChat.ts:1009` 读的是 `alignedSync.length`，`postSync` 序列化的是
 *    数组本身。保持「返回数组」让调用点与请求体逐字节不变。
 * 2. 超限信号**不能省略**：调用方必须能区分「对齐结果为空」与「总量超限、整场降级」，
 *    否则只能依赖「失配恰好让载荷为空」这条几乎不可达的路径（§P1 三问 2）。
 *
 * 为什么用**不可枚举**属性（`Object.defineProperty` 而非直接赋值）：可枚举的附加属性
 * 会被 `toEqual` / `JSON.stringify` / `Object.keys` 全部看见，把既有「载荷逐字节不变」
 * 的断言打破。不可枚举属性对这三者透明（`Object.keys` 只有 `'0','1',…`），于是数据面
 * 与信号面彻底分离：数组照旧是载荷，`degraded` 只是给读点的旁路标记。
 *
 * 模块私有：超限信号的读点应当收敛（将来要按 `degraded` 走显式降级时），不 export
 * 以免扩散成「谁都能读一个藏在数组上的属性」的隐式契约。类型上 `&
 * { readonly degraded: boolean }` 让把返回值当普通数组用的地方仍拿到数组语义。
 */
type AlignedSyncPayload = SyncMessagePayload[] & { readonly degraded: boolean }

/**
 * 在载荷数组上挂 `degraded` 标志并返回。抽成函数是为了「挂标志」只有一处实现
 * （工程准则 7①），且调用点读作 `withDegradedFlag(payload, false)` 时意图自明。
 *
 * `enumerable: false` 是整个设计的关键，理由见 [`AlignedSyncPayload`]。
 */
function withDegradedFlag(payload: SyncMessagePayload[], degraded: boolean): AlignedSyncPayload {
  Object.defineProperty(payload, 'degraded', {
    value: degraded,
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return payload as AlignedSyncPayload
}

/** Best-effort sessionStorage read — swallows quota / private-mode errors. */
function readQueuedFromStorage(sessionId: string): string | null {
  try {
    return sessionStorage.getItem(queueStorageKey(sessionId))
  } catch {
    return null
  }
}

/** Best-effort sessionStorage write — swallows quota / private-mode errors. */
function writeQueuedToStorage(sessionId: string, text: string): void {
  try {
    sessionStorage.setItem(queueStorageKey(sessionId), text)
  } catch {
    // Ignore storage errors (quota, private mode, etc.)
  }
}

/** Best-effort sessionStorage clear. */
function removeQueuedFromStorage(sessionId: string): void {
  try {
    sessionStorage.removeItem(queueStorageKey(sessionId))
  } catch {
    // Ignore storage errors
  }
}

interface ChatStoreState {
  states: Record<string, ChatSessionState>
  /**
   * D7「引用到输入框」：跨会话一次性插入信号。ChatInput 挂载时以 effect 消费
   * （仅当 sessionId 匹配自身），随后置 null。放顶层而非 per-session，因为它
   * 是「注入输入框」的显式信号，不是会话状态的一部分。
   */
  pendingInsert: { sessionId: string; text: string } | null
  /**
   * 文件拖拽到输入框：待插入的 @ 引用绝对路径。与 pendingInsert 同为顶层一次性
   * 信号；ChatInput 通过 `consumeMention` 原子消费，防 StrictMode effect 双跑重复插入。
   */
  pendingMention: { sessionId: string; paths: string[] } | null
}

type ChatStore = ChatStoreState & ChatActions

const get = (state: ChatStoreState, sessionId: string): ChatSessionState =>
  state.states[sessionId] ?? EMPTY

const patch = (
  state: ChatStoreState,
  sessionId: string,
  next: Partial<ChatSessionState>,
): ChatStoreState => {
  const current = get(state, sessionId)
  return {
    ...state,
    states: {
      ...state.states,
      [sessionId]: { ...current, ...next },
    },
  }
}

const genId = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `msg-${Date.now()}-${Math.floor(Math.random() * 1e6)}`

/** 流式 prose（正文/思考）块类型；它们之间可跨类型累积，见 appendProseBlock。 */
type ProseKind = 'text' | 'thought'

/**
 * 把一段流式正文（text）或思考（thought）追加进当前消息的 blocks。
 *
 * 合并策略是「同一 prose 区域内按类型累积」，**不是**「只与紧邻块合并」：
 * 部分 ACP 实现（实测 codebuddy）把同一 turn 的 reasoning 与 message 两条逻辑流
 * 按 token 粒度交错下发——`agent_thought_chunk` 与 `agent_message_chunk` 逐词交替，
 * 且两条流共用同一 `messageId`。只跟紧邻块比较时，一段连续思考会被切成成百上千个
 * 「◆ thinking」块（tps 越高交错越密，用户报告的现象），并在中间夹出大量短正文块。
 * 按类型累积后，一段思考 = 一个 thinking 块（现有调用方的 append 路径共用本函数，
 * 保证 live / replay / hydrate 三条路径渲染一致）。
 *
 * prose 区域 = 连续的 text/thought 块；遇到 tool_call / plan / todo / system / image
 * 等结构化块即终止。**跨区域不合并**：工具调用前后的推理是彼此独立的段落，合并会
 * 打乱「想→做→想」的转录顺序（差异只针对已确证的这类交错，见 AGENTS.md 工程准则 8）。
 *
 * 空串/纯空白 chunk：区域内已有同类块则照常追加（保留流式正文里的空格与换行）；
 * 没有同类块承接时丢弃——追加空串本就是 no-op，独立成块只会渲染成空气泡，并把
 * 前后思考切断（这正是「思考被分段」的另一条成因）。
 *
 * 返回同一数组引用表示「无变化」（调用方据此做整体 no-op）。
 */
const appendProseBlock = (blocks: ContentBlock[], kind: ProseKind, chunk: string): ContentBlock[] => {
  let idx = blocks.length - 1
  while (idx >= 0) {
    const b = blocks[idx]
    if (b.type !== 'text' && b.type !== 'thought') break
    if (b.type === kind) {
      const merged = [...blocks]
      merged[idx] = { ...b, text: b.text + chunk }
      return merged
    }
    idx--
  }
  if (chunk.trim() === '') return blocks
  return [...blocks, { type: kind, text: chunk }]
}

/**
 * 迟到帧（settled）并入尾部 assistant 消息的判定；非 settled（活跃 turn）只认
 * `streaming` 消息，与历史行为一致。
 *
 * settled 模式额外排除 **DB 权威行**：hydrate / turn_snapshot 生成的行
 * `id === dbId`（见 ChatView.toChatMessages 与 applyTurnSnapshot），内容权威在库，
 * 迟到帧的原文很可能已折进该行——并入会造成重复或错拼。本端 live 帧铸出的消息
 * （id=genId，dbId 为空或定稿时晚到的 row_id）才允许收编：chunk1 → prompt_done
 * → chunk2 的尾帧据此并回同一气泡，而 hydrate 行之后的迟到帧另起已定稿消息。
 */
const canAttachToTail = (tail: ChatMessage | undefined, settled: boolean): tail is ChatMessage =>
  !!tail && tail.role === 'assistant' && (tail.streaming || (settled && tail.id !== tail.dbId))

/**
 * 把一段流式正文/思考追加到消息列表末尾的在建 assistant 消息（`streaming`），
 * 没有则新建一条。合并语义见 appendProseBlock；结果与 `appendChunk` /
 * `appendThought` 单块 action 完全一致，三个入口共用，避免策略漂移。
 *
 * `settled=true`（会话无活跃 turn，帧在终态之后迟到）：可并入的消息按
 * canAttachToTail 判定（尾部 DB 权威行除外），需新建时置 `streaming: false`。
 * 迟到帧绝不能铸出 `streaming=true` 气泡：终态（prompt_done/prompt_error）不会
 * 再来第二次，这种孤儿气泡永远停在「工作中」实时计时（后端的排空帧与前端处理
 * 分属两条无顺序保证的广播链路，迟到是结构性的，不是异常）。
 */
const appendProseToMessages = (
  messages: ChatMessage[],
  kind: ProseKind,
  chunk: string,
  settled = false,
): ChatMessage[] => {
  if (chunk === '') return messages
  const next = [...messages]
  const last = next[next.length - 1]
  if (canAttachToTail(last, settled)) {
    const blocks = appendProseBlock(last.blocks, kind, chunk)
    if (blocks === last.blocks) return messages
    next[next.length - 1] = kind === 'text'
      ? { ...last, text: last.text + chunk, blocks }
      : { ...last, blocks }
    return next
  }
  const blocks = appendProseBlock([], kind, chunk)
  if (blocks.length === 0) return messages
  next.push({
    id: genId(),
    role: 'assistant',
    text: kind === 'text' ? chunk : '',
    blocks,
    createdAt: Date.now(),
    streaming: !settled,
  })
  return next
}

/**
 * 从消息列表尾部向前扫最后一个 TodoBlock，作为看板数据。hydrate 与聚焦补拉合并
 * （mergeLatestMessages）共用同一扫描，避免两份「看板真相源」漂移。
 * 语义：只认 assistant 行、跳过 entries 为空的 todo 块（空块不构成有效看板）。
 */
const scanTodoBoard = (
  messages: readonly ChatMessage[],
): { todos: TodoEntry[]; todosTitle: string | undefined } => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role !== 'assistant' || !m.blocks) continue
    for (let j = m.blocks.length - 1; j >= 0; j--) {
      const b = m.blocks[j]
      if (b.type === 'todo' && b.entries.length > 0) {
        return { todos: b.entries, todosTitle: b.title }
      }
    }
  }
  return { todos: [], todosTitle: undefined }
}

/**
 * 纯函数：把多条重放帧合并进现有 messages（追加文本 / 合并 tool / plan / thought
 * 等），返回新的 messages 数组。语义与 `appendChunk` 等单块 action 一致，但只做
 * 一次全量浅拷贝。重放的历史回合视为已完成，新追加的 assistant 消息 `streaming`
 * 保持 true（重放提交时由 `commitReplay` 统一置 false）。
 *
 * `settled=true`：会话无活跃 turn 时的迟到帧通道（由 applyReplayBatch 按
 * `sending` 判定）。所有「可能新建 assistant 消息」的分支（prose / tool_call）
 * 一律不得置 `streaming=true`；可并入的尾部消息按 canAttachToTail 判定
 * （DB 权威行除外，见该函数说明）。
 */
type ImageBudgetStats = {
  count: number
  bytes: number
  limitIdx: number
}

type ImageAppendInput = {
  mimeType: string
  data: string
  imageId?: string
  thumb?: ImageThumb
  /** 调用方已判定该图必须省略（如后端快照的 omittedImages 汇总块）。 */
  forceOmit?: boolean
}

/** 扫描消息内图片块，得到单条消息张数/总字节预算与 limit 占位块下标。 */
function scanImageBudget(blocks: readonly ContentBlock[]): ImageBudgetStats {
  let count = 0
  let bytes = 0
  let limitIdx = -1
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    if (b.type !== 'image') continue
    count += 1
    bytes += b.data.length
    if (b.omitted && b.omittedReason === 'limit') limitIdx = i
  }
  return { count, bytes, limitIdx }
}

/**
 * 在单条消息的图片预算内追加一张图片（assistant live/replay 与 user replay 共用
 * 的唯一实现，§P1/P4）。超限时合并进**一个**带 `omittedCount` 的 limit 占位块，
 * 而不是每帧追加——否则无界增长只是从 base64 换成块数量；占位块随最新一次超限
 * 移到尾部，保持「丢失发生位置」的时间序。
 */
function appendImageWithinBudget(
  blocks: readonly ContentBlock[],
  image: ImageAppendInput,
  stats: ImageBudgetStats = scanImageBudget(blocks),
): { blocks: ContentBlock[]; stats: ImageBudgetStats } {
  const overLimit =
    image.forceOmit === true ||
    stats.count >= MAX_AGENT_IMAGES_PER_MESSAGE ||
    stats.bytes + image.data.length > MAX_AGENT_IMAGE_BYTES_PER_MESSAGE
  const next = blocks.slice()
  if (!overLimit) {
    next.push({
      type: 'image',
      mimeType: image.mimeType,
      data: image.data,
      ...(image.imageId ? { imageId: image.imageId } : null),
      ...(image.thumb ? { thumb: image.thumb } : null),
    })
    return {
      blocks: next,
      stats: { count: stats.count + 1, bytes: stats.bytes + image.data.length, limitIdx: stats.limitIdx },
    }
  }
  if (stats.limitIdx >= 0) {
    const prev = next[stats.limitIdx] as ImageBlock
    next.splice(stats.limitIdx, 1)
    next.push({ ...prev, omittedCount: (prev.omittedCount ?? 1) + 1 })
    return { blocks: next, stats: { ...stats, limitIdx: next.length - 1 } }
  }
  next.push({
    type: 'image',
    mimeType: image.mimeType,
    data: '',
    omitted: true,
    omittedReason: 'limit',
    omittedCount: 1,
  })
  return {
    blocks: next,
    stats: { count: stats.count + 1, bytes: stats.bytes, limitIdx: next.length - 1 },
  }
}

const applyActionsToMessages = (
  messages: ChatMessage[],
  actions: SessionUpdateAction[],
  settled = false,
): ChatMessage[] => {
  // 浅拷贝一次兜底：非 prose 分支就地改 `next`，prose 分支则整段替换为新数组。
  let next = [...messages]
  // 尾部消息的图片统计缓存（同一条消息在单次批处理内多次交错图片/文本时复用）：
  // 每次 over-limit 都全量扫描 blocks 查找占位块是 O(块数) 的 CPU 放大（极端
  // 数千次交错可感知）；其它分支只追加/原地更新尾部块，不改变既有图片块下标，
  // 故缓存仅在尾消息 id 变化时重建、图片分支内增量维护。
  let tailImageStats: { msgId: string; stats: ImageBudgetStats } | null = null
  // 同一次批处理内按 messageId 合并重放用户消息的文字/图片分片（Claude 适配器
  // 每个 content block 发一帧 `user_message_chunk`，共享同一 messageId）。
  // 只在本次调用内有效：重放提交是整批一次 buildReplayMessages。
  const userMsgIndexByMessageId = new Map<string, number>()
  for (const action of actions) {
    if (action.kind === 'appendText') {
      next = appendProseToMessages(next, 'text', action.text, settled)
    } else if (action.kind === 'appendThought') {
      next = appendProseToMessages(next, 'thought', action.text, settled)
    } else if (action.kind === 'appendImage') {
      const last = next[next.length - 1]
      const attachable = canAttachToTail(last, settled)
      if (attachable && (!tailImageStats || tailImageStats.msgId !== last.id)) {
        tailImageStats = { msgId: last.id, stats: scanImageBudget(last.blocks) }
      }
      const image: ImageAppendInput = {
        mimeType: action.mimeType,
        data: action.data,
        imageId: action.imageId,
        thumb: action.thumb,
        forceOmit: action.omittedReason === 'limit',
      }
      if (attachable && tailImageStats) {
        const { blocks, stats } = appendImageWithinBudget(
          last.blocks,
          image,
          tailImageStats.stats,
        )
        next[next.length - 1] = { ...last, blocks }
        tailImageStats = { msgId: last.id, stats }
      } else {
        const { blocks, stats } = appendImageWithinBudget([], image)
        const id = genId()
        next.push({
          id,
          role: 'assistant',
          text: '',
          blocks,
          createdAt: Date.now(),
          streaming: !settled,
        })
        tailImageStats = { msgId: id, stats }
      }
    } else if (action.kind === 'attachImageThumb') {
      // 从尾部向前找：图片通常在当前 turn 的 assistant 行里，但缩略图异步完成时
      // 可能已经过了一次工具卡（同一行仍是尾行）；跨行也接受，找不到就静默
      // no-op（消息可能已随会话切换被清掉）。
      // 不限定 role：替用户消息重放回的图片附件回填缩略图时 owner 是 user。
      for (let i = next.length - 1; i >= 0; i--) {
        const m = next[i]
        const idx = m.blocks.findIndex(
          (b) => b.type === 'image' && b.imageId === action.imageId,
        )
        if (idx < 0) continue
        const blocks = [...m.blocks]
        blocks[idx] = { ...(blocks[idx] as ImageBlock), thumb: action.thumb }
        next[i] = { ...m, blocks }
        break
      }
    } else if (action.kind === 'upsertTool') {
      // ADR-4: 编辑类工具完成 → 提示 git 面板刷新
      if (action.status === 'completed') {
        const lastMsg = next[next.length - 1]
        const prevBlock = lastMsg?.blocks.find(
          (b) => b.type === 'tool_call' && b.toolCallId === action.toolCallId,
        ) as ToolCallBlock | undefined
        const k = action.toolKind ?? prevBlock?.kind
        if (k === 'edit' || k === 'delete' || k === 'move') {
          useGitStore.getState().notifyExternalChange()
        }
      }
      const last = next[next.length - 1]
      if (canAttachToTail(last, settled)) {
        const toBlock = (prev?: ToolCallBlock): ToolCallBlock => ({
          type: 'tool_call',
          toolCallId: action.toolCallId,
          title: action.title ?? prev?.title,
          status: (action.status as ToolCallBlock['status']) ?? prev?.status ?? 'running',
          kind: action.toolKind ?? prev?.kind,
          content: action.content ?? prev?.content,
          locations: action.locations ?? prev?.locations,
        })
        const blocks = [...last.blocks]
        const idx = blocks.findIndex(
          (b) => b.type === 'tool_call' && b.toolCallId === action.toolCallId,
        )
        if (idx >= 0) {
          blocks[idx] = toBlock(blocks[idx] as ToolCallBlock)
        } else {
          blocks.push(toBlock())
        }
        next[next.length - 1] = { ...last, blocks }
      } else {
        next.push({
          id: genId(),
          role: 'assistant',
          text: '',
          blocks: [
            {
              type: 'tool_call',
              toolCallId: action.toolCallId,
              title: action.title,
              status: (action.status as ToolCallBlock['status']) ?? 'running',
              kind: action.toolKind,
              content: action.content,
              locations: action.locations,
            },
          ],
          createdAt: Date.now(),
          streaming: !settled,
        })
      }
    } else if (action.kind === 'setPlan') {
      const last = next[next.length - 1]
      if (canAttachToTail(last, settled)) {
        const blocks = [...last.blocks]
        const idx = blocks.findIndex((b) => b.type === 'plan')
        if (idx >= 0) {
          blocks[idx] = { type: 'plan', entries: action.entries }
        } else {
          blocks.push({ type: 'plan', entries: action.entries })
        }
        next[next.length - 1] = { ...last, blocks }
      }
    } else if (action.kind === 'setTodos') {
      const last = next[next.length - 1]
      if (canAttachToTail(last, settled)) {
        const blocks = [...last.blocks]
        const idx = blocks.findIndex((b) => b.type === 'todo')
        if (idx >= 0) {
          blocks[idx] = { type: 'todo', title: action.title, entries: action.entries }
        } else {
          blocks.push({ type: 'todo', title: action.title, entries: action.entries })
        }
        next[next.length - 1] = { ...last, blocks }
      }
    } else if (action.kind === 'addUserMessage') {
      const messageId = action.messageId ? action.messageId : undefined
      const existingIdx =
        messageId !== undefined ? userMsgIndexByMessageId.get(messageId) : undefined
      if (existingIdx !== undefined) {
        // 同一 messageId 的后续分片：并入既有用户消息（文字追加、图片追加块），
        // 不再按 text 相等去重（否则纯图片分片 text='' 会被误判丢弃/重复）。
        const existing = next[existingIdx]
        let text = existing.text
        let blocks = existing.blocks
        if (action.text !== '') {
          // 文本分片是无分隔的 streaming 片段，无条件拼接（内容恰好相同的两片也是
          // 两次输出，不能因相等跳过，否则正文丢字且 sync 文本失配）。
          text += action.text
          blocks = blocks.slice()
          const textIdx = blocks.findIndex((b) => b.type === 'text')
          if (textIdx >= 0) {
            blocks[textIdx] = { type: 'text', text }
          } else {
            blocks = [{ type: 'text', text }, ...blocks]
          }
        }
        if (action.image) blocks = appendImageWithinBudget(blocks, action.image).blocks
        next[existingIdx] = { ...existing, text, blocks }
        continue
      }
      let blocks: ContentBlock[] = []
      if (action.text !== '' || !action.image) {
        blocks.push({ type: 'text', text: action.text })
      }
      if (action.image) blocks = appendImageWithinBudget(blocks, action.image).blocks
      next.push({
        id: genId(),
        role: 'user',
        text: action.text,
        blocks,
        createdAt: Date.now(),
      })
      if (messageId !== undefined) {
        userMsgIndexByMessageId.set(messageId, next.length - 1)
      }
    } else if (action.kind === 'appendSystemBlock') {
      const last = next[next.length - 1]
      const block = {
        type: 'system' as const,
        label: action.label,
        detail: action.detail,
        ...(action.noticeId ? { noticeId: action.noticeId } : null),
      }
      // 同一 noticeId 的帧重复到达（seq 去重之外的第二道守卫）：不重复插块。
      if (
        action.noticeId &&
        last?.role === 'assistant' &&
        last.blocks.some((b) => b.type === 'system' && b.noticeId === action.noticeId)
      ) {
        continue
      }
      if (canAttachToTail(last, settled)) {
        next[next.length - 1] = { ...last, blocks: [...last.blocks, block] }
      } else {
        next.push({
          id: genId(),
          role: 'assistant',
          text: '',
          blocks: [block],
          createdAt: Date.now(),
          streaming: !settled,
        })
      }
    } else if (action.kind === 'pushSystem') {
      next.push({
        id: genId(),
        role: 'system',
        text: `[${action.label}]`,
        blocks: [{
          type: 'system',
          label: action.label,
          detail: action.detail,
          ...(action.noticeId ? { noticeId: action.noticeId } : null),
        }],
        createdAt: Date.now(),
      })
    }
    // drop / setMode / setUsage / setCommands / setConfigOptions 不进 messages�?
    // 由下�? applyReplayBatch 在顶层字段处理�?
  }
  return next
}

/** 纯函数：从空白消息列表重建重放结果。双缓冲提交前用于判断 staged 是否为空。 */
export const buildReplayMessages = (actions: SessionUpdateAction[]): ChatMessage[] =>
  applyActionsToMessages([], actions)

/**
 * 去掉已被 assistant 行内联（同 `noticeId`）的独立 SYSTEM 消息。
 *
 * mid-turn SYSTEM 告知是双轨的：assistant 行内联一份有序帧（保证 turn 内顺序），
 * 独立 system 行一份兜底（帧窗口驱逐 / 旧数据）。两边可能同时出现在消息列表里
 * （hydrate 分页、turn_snapshot、聚焦补拉、上拉前插），统一按 noticeId 收敛为
 * 一份；assistant 行解不出该 id（帧被逐出）时保留独立行，宁可在列表位置上回落，
 * 也不丢内容。
 */
export function dropInlinedSystemMessages(messages: ChatMessage[]): ChatMessage[] {
  const inlineNoticeIds = new Set<string>()
  for (const m of messages) {
    if (m.role !== 'assistant') continue
    for (const b of m.blocks) {
      if (b.type === 'system' && b.noticeId) inlineNoticeIds.add(b.noticeId)
    }
  }
  if (inlineNoticeIds.size === 0) return messages
  return messages.filter(
    (m) =>
      !(
        m.role === 'system' &&
        m.blocks.some(
          (b) => b.type === 'system' && b.noticeId && inlineNoticeIds.has(b.noticeId),
        )
      ),
  )
}

/** 终态告知的 label 前缀：turn 非正常结束的失败提示必须留在消息流可见位，
 *  不归块进过程容器（归了会被默认折叠成只剩一个箭头，弱化可见性）。 */
const TURN_FAILED_LABEL_PREFIX = 'system.turnFailed'
/** 可启发式归块的历史告知 label 前缀（计划 2026-10-26 D2）：只有权限超时类
 *  mid-turn 告知有归块收益；未来新增类型走 `turnRowId`，不在此列。 */
const RELOCATABLE_LABEL_PREFIX = 'system.permTimeout'

/**
 * 把「属于某 turn、却按 `created_at` 沉在消息流底部」的独立 SYSTEM 告知归块进该
 * turn 的过程容器（计划 2026-10-26 D2）。
 *
 * 背景：assistant 行一行一 turn、`created_at` 锚定 turn 起点；mid-turn 告知（权限
 * 超时自动放行等）各占独立 system 行、时间戳各自更晚 → 时间序展示下整批沉底，
 * agent 最终输出被顶出视野（正式库会话 `1362afb6` 实测 41 条）。内联帧 + noticeId
 * 去重本可吸收它们，但帧窗口驱逐后去重失效——归属改由落库字段承载，不再依赖
 * 易失的帧窗口。
 *
 * 归块条件（命中其一）：
 *  1. `turnRowId` 命中某 assistant 行的 `dbId`（2026-10-26 起的新数据）；
 *  2. 历史行（无 `turnRowId`）：label 前缀 `system.permTimeout.` 且 `createdAt`
 *     落在该 turn 的 `[createdAt, finishedAt]` 内（`finishedAt` 缺失的 turn 不匹配，
 *     保守保留独立行）。
 *
 * 归块动作：system 块插入目标 blocks 的**最终 text 块之前**（过程区末尾，多条按
 * `createdAt` 升序），随过程容器折叠；同 `noticeId` 已在 blocks 时只移除独立行。
 * 位置是近似（块没有时间戳，插不回真实时点）——知情取舍，比沉底好；翻盘条件见
 * 计划「不纳入」。幂等：独立行移除后再次调用无操作。
 *
 * 不归块：`system.turnFailed.*` 等终态告知（见 [`TURN_FAILED_LABEL_PREFIX`]）、
 * 无法确定归属的行——维持整行独立渲染的既有形态。
 */
export function relocateOrphanSystemMessages(messages: ChatMessage[]): ChatMessage[] {
  const assistants = messages.filter((m) => m.role === 'assistant')
  const dropped = new Set<ChatMessage>()
  // 归块候选（按 createdAt 升序）：一次遍历收集，之后只做不可变重组。
  const relocations = new Map<ChatMessage, ChatMessage[]>() // target → 已按 createdAt 升序

  for (const m of messages) {
    if (m.role !== 'system') continue
    const block = m.blocks.find((b): b is SystemBlock => b.type === 'system')
    if (!block) continue
    if (block.label.startsWith(TURN_FAILED_LABEL_PREFIX)) continue

    let target: ChatMessage | undefined
    if (m.turnRowId) {
      target = assistants.find((a) => a.dbId === m.turnRowId)
    } else if (block.label.startsWith(RELOCATABLE_LABEL_PREFIX)) {
      const t = m.createdAt
      target = assistants.find((a) => {
        if (!a.finishedAt) return false
        const end = Date.parse(a.finishedAt)
        return Number.isFinite(end) && a.createdAt <= t && t <= end
      })
    }
    if (!target) continue

    dropped.add(m)
    // 同 noticeId 已内联 → 只去重不再插块（dropInlinedSystemMessages 也覆盖这条，
    // 但归块路径要自足：顺序上本函数先跑）。
    if (block.noticeId && target.blocks.some((b) => b.type === 'system' && b.noticeId === block.noticeId)) {
      continue
    }
    const list = relocations.get(target) ?? []
    list.push(m)
    relocations.set(target, list)
  }

  if (dropped.size === 0) return messages

  return messages
    .filter((m) => !dropped.has(m))
    .map((m) => {
      const pending = relocations.get(m)
      if (!pending) return m
      // 最终 text 结论的下标：其前为过程区（归组规则见 ChatMessage）。无 text 块时
      // 过程区即整个块流，插到末尾。
      let finalTextIdx = m.blocks.length
      for (let i = 0; i < m.blocks.length; i++) {
        if (m.blocks[i].type === 'text') finalTextIdx = i
      }
      // 多条告知按 createdAt 升序、整批插入同一锚点，保持彼此相对顺序。
      const insertBlocks: ContentBlock[] = pending
        .slice()
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((s) => {
          const b = s.blocks.find((x): x is SystemBlock => x.type === 'system')
          // 上面已 find 到过，必存在。
          return b as SystemBlock
        })
      const blocks = m.blocks.slice()
      blocks.splice(finalTextIdx, 0, ...insertBlocks)
      return { ...m, blocks }
    })
}

/**
 * 收口入口：先把归属明确的独立 SYSTEM 告知归块进 turn 过程容器
 * （[`relocateOrphanSystemMessages`]），再按 `noticeId` 去掉重复的独立行
 * （[`dropInlinedSystemMessages`]）。hydrate / 上拉前插 / turn_snapshot / 聚焦补拉
 * 一律走这里——两个动作都是「同一告知只出现一次、且尽量跟着 turn 走」，拆开
 * 调用迟早漏一边（工程准则 7①）。
 */
export function absorbSystemNotices(messages: ChatMessage[]): ChatMessage[] {
  return dropInlinedSystemMessages(relocateOrphanSystemMessages(messages))
}

/** 把 mode/usage/commands/configOptions/todos 等顶层字段 action 合并进 state。 */
const applyTopLevelActions = (
  state: ChatStoreState,
  sessionId: string,
  actions: SessionUpdateAction[],
): ChatStoreState => {
  let next = state
  for (const action of actions) {
    if (action.kind === 'setMode') {
      next = patch(next, sessionId, { mode: action.mode })
    } else if (action.kind === 'setUsage') {
      next = patch(next, sessionId, { usage: action.usage })
    } else if (action.kind === 'setCommands') {
      next = patch(next, sessionId, { commands: action.commands })
    } else if (action.kind === 'setConfigOptions') {
      // live/replay 配置帧是权威来源：覆盖值的同时解除快照只读态。
      next = patch(next, sessionId, { configOptions: action.options, configReadOnly: false })
    } else if (action.kind === 'setTodos') {
      next = patch(next, sessionId, { todos: action.entries, todosTitle: action.title })
    }
  }
  return next
}

export const useChatStore = create<ChatStore>((set, getStore) => ({
  states: {},
  pendingInsert: null,
  pendingMention: null,

  appendChunk: (sessionId, chunk) =>
    set((state) => {
      const current = get(state, sessionId)
      const messages = appendProseToMessages(current.messages, 'text', chunk)
      if (messages === current.messages) return state
      return patch(state, sessionId, { messages })
    }),

  appendThought: (sessionId, chunk) =>
    set((state) => {
      const current = get(state, sessionId)
      const messages = appendProseToMessages(current.messages, 'thought', chunk)
      if (messages === current.messages) return state
      return patch(state, sessionId, { messages })
    }),

  upsertToolCall: (sessionId, entry) =>
    set((state) => {
      const current = get(state, sessionId)
      const messages = [...current.messages]
      const last = messages[messages.length - 1]
      const toBlock = (prev?: ToolCallBlock): ToolCallBlock => ({
        type: 'tool_call',
        toolCallId: entry.toolCallId,
        title: entry.title ?? prev?.title,
        status: entry.status ?? prev?.status ?? 'running',
        kind: entry.kind ?? prev?.kind,
        content: entry.content ?? prev?.content,
        locations: entry.locations ?? prev?.locations,
      })
      if (last && last.role === 'assistant' && last.streaming) {
        const blocks = [...last.blocks]
        const idx = blocks.findIndex(
          (b) => b.type === 'tool_call' && b.toolCallId === entry.toolCallId,
        )
        if (idx >= 0) {
          blocks[idx] = toBlock(blocks[idx] as ToolCallBlock)
        } else {
          blocks.push(toBlock())
        }
        messages[messages.length - 1] = { ...last, blocks }
      } else {
        messages.push({
          id: genId(),
          role: 'assistant',
          text: '',
          blocks: [toBlock()],
          createdAt: Date.now(),
          streaming: true,
        })
      }
      return patch(state, sessionId, { messages })
    }),

  setPlan: (sessionId, entries) =>
    set((state) => {
      const current = get(state, sessionId)
      const messages = [...current.messages]
      const last = messages[messages.length - 1]
      if (last && last.role === 'assistant' && last.streaming) {
        const blocks = [...last.blocks]
        const idx = blocks.findIndex((b) => b.type === 'plan')
        if (idx >= 0) {
          blocks[idx] = { type: 'plan', entries }
        } else {
          blocks.push({ type: 'plan', entries })
        }
        messages[messages.length - 1] = { ...last, blocks }
      }
      return patch(state, sessionId, { messages })
    }),

  setTodos: (sessionId, title, entries) =>
    set((state) => {
      const current = get(state, sessionId)
      const messages = [...current.messages]
      const last = messages[messages.length - 1]
      if (last && last.role === 'assistant' && last.streaming) {
        const blocks = [...last.blocks]
        const idx = blocks.findIndex((b) => b.type === 'todo')
        if (idx >= 0) {
          blocks[idx] = { type: 'todo', title, entries }
        } else {
          blocks.push({ type: 'todo', title, entries })
        }
        messages[messages.length - 1] = { ...last, blocks }
      }
      return patch(state, sessionId, { messages, todos: entries, todosTitle: title })
    }),

  pushSystemEvent: (sessionId, label, detail, noticeId) =>
    set((state) => {
      const current = get(state, sessionId)
      const messages = [
        ...current.messages,
        {
          id: genId(),
          role: 'system' as const,
          text: `[${label}]`,
          blocks: [{
            type: 'system' as const,
            label,
            detail,
            ...(noticeId ? { noticeId } : null),
          }],
          createdAt: Date.now(),
        },
      ]
      return patch(state, sessionId, { messages })
    }),

  addUserMessage: (sessionId, text, images, files) =>
    set((state) => {
      const current = get(state, sessionId)
      // 纯附件消息不塞空 text block（渲染与落库都无意义）。
      const blocks: ContentBlock[] = text !== '' || (!images?.length && !files?.length)
        ? [{ type: 'text' as const, text }]
        : []
      if (images) blocks.push(...images)
      if (files) blocks.push(...files)
      return patch(state, sessionId, {
        messages: [
          ...current.messages,
          {
            id: genId(),
            role: 'user',
            text,
            blocks,
            createdAt: Date.now(),
          },
        ],
      })
    }),

  addUndeliveredMessage: (sessionId, text) =>
    set((state) => {
      const current = get(state, sessionId)
      return patch(state, sessionId, {
        messages: [
          ...current.messages,
          {
            id: genId(),
            role: 'user',
            text,
            blocks: [{ type: 'text' as const, text }],
            createdAt: Date.now(),
            undelivered: true,
          },
        ],
      })
    }),

  enqueueMessage: (sessionId, text) =>
    set((state) => {
      const trimmed = text.trim()
      if (!trimmed) return state
      writeQueuedToStorage(sessionId, trimmed)
      return patch(state, sessionId, { queuedMessage: trimmed })
    }),

  clearQueuedMessage: (sessionId) =>
    set((state) => {
      const current = get(state, sessionId)
      if (current.queuedMessage === null) return state
      removeQueuedFromStorage(sessionId)
      return patch(state, sessionId, { queuedMessage: null })
    }),

  hydrateQueuedMessage: (sessionId, text) =>
    set((state) => {
      const trimmed = text.trim()
      if (!trimmed) return state
      // 不覆盖已存在的值：活跃的 enqueueMessage 永远比 sessionStorage 缓存新
      const current = get(state, sessionId)
      if (current.queuedMessage !== null) return state
      return patch(state, sessionId, { queuedMessage: trimmed })
    }),

  applyReplayBatch: (sessionId, actions) =>
    set((state) => {
      if (actions.length === 0) return state
      const current = get(state, sessionId)
      // 无活跃 turn（sending=false）按「已定稿」模式合并：终态帧之后迟到的
      // session_update 不允许铸出 streaming 气泡（孤儿永不收尾，见
      // appendProseToMessages 的 settled 说明）。发送方向（sending=true）维持
      // 原有流式语义。
      const messages = applyActionsToMessages(current.messages, actions, !current.sending)
      // 顶层字段（mode/usage/commands/configOptions/todos）一次性合并
      return applyTopLevelActions(patch(state, sessionId, { messages }), sessionId, actions)
    }),

  commitReplay: (sessionId, actions) =>
    set((state) => {
      const messages = applyActionsToMessages([], actions).map((m) =>
        m.role === 'assistant' && m.streaming ? { ...m, streaming: false } : m,
      )
      // staged 为空不提交：保留现有消息（agent 可能不重放历史），由调用方回退。
      if (messages.length === 0) return state
      const prev = state.states[sessionId]
      // 从空白状态重建（等价旧「reset + 重放」语义），但保留连接期已到达的
      // capabilities 信息（imageSupported/embeddedContextSupported/
      // agentDeleteSupported/agentName 不随重放下发）。
      const cleared = { ...state.states }
      delete cleared[sessionId]
      removeQueuedFromStorage(sessionId)
      const base = patch({ ...state, states: cleared }, sessionId, {
        messages,
        imageSupported: prev?.imageSupported,
        embeddedContextSupported: prev?.embeddedContextSupported,
        agentDeleteSupported: prev?.agentDeleteSupported,
        agentName: prev?.agentName,
        hydrated: prev?.hydrated,
        // usage 与上面几项同类：agent 按 turn 推送、不随 session/load 重放。
        // 不保留的话每次重放（恢复进程 / 重连 / 刷新后拉历史）都把用量圆环抹掉，
        // 直到下一个 turn 才重新出现（用户观感「时有时无」）。重放帧真带了
        // usage 更新时，下面的 applyTopLevelActions 会用新值覆盖这里的旧值。
        usage: prev?.usage,
        // 重放是 agent 侧的完整历史，重建后已无「更早一页」可取；显式置 null
        // 而非靠 delete 后的 undefined，以免误读为遗漏。
        historyCursor: null,
      })
      return applyTopLevelActions(base, sessionId, actions)
    }),

  markDone: (sessionId, timing, rowId) =>
    set((state) => {
      const current = get(state, sessionId)
      // 同一 turn 可能被 system 通知 / 工具卡切成多条 streaming 消息（它们共同
      // 对应后端同一行，turn 回写也是按 turn 合并的）。结算读数
      // 属于整个 turn，只落到最后一条：逐条写入会让同一组「结束于 … · 工具 … ·
      // … tok/s」在多条气泡底部重复显示（2026-10-18 用户报告截图）。
      let lastStreamingIdx = -1
      for (let i = current.messages.length - 1; i >= 0; i--) {
        const m = current.messages[i]
        if (m.role === 'assistant' && m.streaming) {
          lastStreamingIdx = i
          break
        }
      }
      const messages = current.messages.map((m, i) =>
        m.role === 'assistant' && m.streaming
          ? {
              ...m,
              streaming: false,
              // prompt_done 携带本 turn 的行 id：定稿即落到消息上，此后聚焦补拉的
              // DB 合并（mergeLatestMessages）才能按 dbId 精确命中这一行，而不是
              // 靠文本猜测（同 text assistant 行可合法多条，见 2026-08-10 Phase 0）。
              // 不传 rowId（turn_state(false) 等路径）时保留原值，绝不清零。
              ...(rowId ? { dbId: rowId } : {}),
              // 后端定稿即随 prompt_done 下发读数（工作 / 工具 / 速率 / 定稿时刻），
              // 让数字当场出现（不等刷新 hydrate）。定稿读数恒以后端结算为准。
              ...(i === lastStreamingIdx
                ? {
                    durationMs: timing?.workMs ?? m.durationMs,
                    waitMs: timing?.waitMs ?? m.waitMs,
                    toolMs: timing?.toolMs ?? m.toolMs,
                    tps: timing?.tps ?? m.tps,
                    // 有定稿载荷时 ttftMs 为权威结算值（null = 本轮无非空文本输出，清掉
                    // 旧值）；无 timing（turn_state(false) 离线兜底）时保留已有值。
                    ttftMs: timing ? (timing.ttftMs ?? null) : m.ttftMs,
                    finishedAt: timing?.finishedAt ?? m.finishedAt,
                  }
                : null),
            }
          : m,
      )
      // 不清 pendingPermissions：turn 结束不代表未决审批失效——审批可能属于仍挂在
      // request_permission 上的更早 turn（后端会持续重放它）。未决审批的权威在
      // 后端 PermissionManager，合法清除路径只有 permission_resolved 广播
      // （resolve / cancel_all）、permissions_synced 对账与 markError（turn 出错 /
      // 连接死亡）。曾在 markDone 清除导致重放 banner 被抹掉、会话卡死无法应答。
      return patch(state, sessionId, { messages, sending: false })
    }),

  markError: (sessionId, message, rowId, rowIds) =>
    set((state) => {
      const current = get(state, sessionId)
      const rowIdSet = rowIds && rowIds.length > 0 ? new Set(rowIds) : null
      const messages = current.messages.map((m) =>
        m.role === 'assistant' && (m.streaming || rowIdSet?.has(m.id))
          ? { ...m, streaming: false, ...(rowId ? { dbId: rowId } : {}) }
          : m,
      )
      return patch(state, sessionId, { messages, sending: false, error: message, pendingPermissions: [] })
    }),

  beginPrompt: (sessionId) =>
    set((state) => patch(state, sessionId, { sending: true, error: null })),

  setMode: (sessionId, mode) =>
    set((state) => patch(state, sessionId, { mode })),

  setError: (sessionId, message) =>
    set((state) => patch(state, sessionId, { error: message })),

  hydrate: (sessionId, messages, historyCursor) =>
    set((state) => {
      const current = get(state, sessionId)
      if (current.messages.length > 0 || current.replaying) return state
      const deduped = absorbSystemNotices(messages)
      const { todos, todosTitle } = scanTodoBoard(deduped)
      return patch(state, sessionId, { messages: deduped, todos, todosTitle, historyCursor })
    }),

  beginLoadHistory: (sessionId) => set((state) => patch(state, sessionId, { loadingHistory: true })),

  prependMessages: (sessionId, messages, historyCursor) =>
    set((state) => {
      const current = get(state, sessionId)
      // 按 id 去重：live 帧或上一页可能已带来同一条（重放/并发场景）。
      const known = new Set(current.messages.map((m) => m.id))
      const older = messages.filter((m) => !known.has(m.id))
      const combined = older.length > 0 ? [...older, ...current.messages] : current.messages
      return patch(state, sessionId, {
        messages: absorbSystemNotices(combined),
        historyCursor,
        loadingHistory: false,
      })
    }),

  replaceMessages: (sessionId, messages, historyCursor) =>
    set((state) =>
      patch(state, sessionId, {
        messages: absorbSystemNotices(messages),
        historyCursor,
        loadingHistory: false,
      }),
    ),

  setHydrated: (sessionId, hydrated) =>
    set((state) => patch(state, sessionId, { hydrated })),
  setNeedsCatchUp: (sessionId, needs) =>
    set((state) => patch(state, sessionId, { needsCatchUp: needs })),

  mergeLatestMessages: (sessionId, messages) =>
    set((state) => {
      const current = get(state, sessionId)
      if (messages.length === 0) return state
      // 聚焦补拉的 DB 最新页合并。五条规则（含理由与翻盘条件）见
      // docs/dev/plans/2026-10-01-acp-refocus-latest-merge.md D3；此处只陈述不变量：
      //
      // 1. streaming 行跳过——进行中 turn 归 live 路径（turn_snapshot / live 帧）
      //    所有；DB 那份是防抖中的原始帧，覆盖它既丢 live cooked 结构又与后续帧打架。
      // 2. dbId 命中 → 原位替换（DB 权威）。markDone 现已把 prompt_done 的 row_id
      //    落到消息 dbId，健康连接结束的 turn 全走这条，不靠文本猜身份。
      // 3. 无 dbId 的候选匹配（user echo / assistant 半截消息）从尾部向前做有界
      //    扫描（宽度 = ALIGN_SCAN_BUDGET，与对齐扫描同源）：user 要求 text 全等，
      //    assistant 要求 DB 行 text 以其为精确前缀。命中即原位替换——位置即用户
      //    已看到的顺序，DB 行只补 dbId 与最终内容。为什么不能只看尾部：补拉常发生
      //    在 turn 结束之后，echo 后面永远跟着 assistant（健康轮带 dbId、断连轮半截
      //    无 dbId），尾部角色永远对不上（2026-10-07 正式版 codebuddy_1007-1314：
      //    用户气泡重复 + 顺序错乱）。
      // 4. 其余行按 createdAt 顺序插入。本路径不回写（RAW 收敛由调用方另行处理）。
      const merged: ChatMessage[] = [...current.messages]
      let changed = false
      for (const m of messages) {
        if (m.streaming) continue
        const byDbId = m.dbId ? merged.findIndex((x) => x.dbId === m.dbId) : -1
        if (byDbId >= 0) {
          merged[byDbId] = m
          changed = true
          continue
        }
        // 候选匹配（user echo / assistant 半截消息）从尾部向前做**有界**扫描：命中即
        // 原位替换——位置即用户已看到的顺序，DB 行只补 dbId 与最终内容。为什么不能
        // 只看尾部：补拉常发生在 turn 结束之后，echo 后面永远跟着 assistant（健康轮
        // 带 dbId、断连轮半截无 dbId），尾部角色永远对不上（2026-10-07 正式版
        // codebuddy_1007-1314：用户气泡重复 + 顺序错乱）。扫描宽度由
        // ALIGN_SCAN_BUDGET 界住（与对齐扫描同源），耗尽即降级为 createdAt 插入。
        const candIdx = boundedTailScan(
          merged,
          (c) =>
            c.role === m.role &&
            !c.dbId &&
            !c.undelivered &&
            (m.role === 'user'
              ? c.text === m.text
              : c.text.length > 0 && m.text.startsWith(c.text)),
        )
        if (candIdx >= 0) {
          merged[candIdx] = m
          changed = true
          continue
        }
        // createdAt 顺序插入：live 自建消息的 createdAt 是本地时钟，与 DB 行同源
        // （都取自写入时刻），故插入点即「第一条更新消息」之前。
        let pos = merged.findIndex((x) => x.createdAt > m.createdAt)
        if (pos < 0) pos = merged.length
        merged.splice(pos, 0, m)
        changed = true
      }
      // DB 的 assistant 行可能已内联 mid-turn SYSTEM 告知；与 live/DB 的独立
      // system 行按 noticeId 收敛成一份（跨分页/跨来源统一入口）。
      const deduped = absorbSystemNotices(merged)
      if (deduped.length !== merged.length) changed = true
      if (!changed) return state
      const { todos, todosTitle } = scanTodoBoard(deduped)
      return patch(state, sessionId, { messages: deduped, todos, todosTitle })
    }),

  applyTurnSnapshot: (sessionId, { rowId, text, blocks }) =>
    set((state) => {
      const current = get(state, sessionId)
      const messages = [...current.messages]
      const idx = messages.findIndex((m) => m.id === rowId)
      // 快照是**整轮**的权威内容：同一轮在 live store 里可能已被独立 SYSTEM 消息
      // 切成多条 streaming assistant（例如 vendor 状态帧兜底成 SYSTEM 行）。
      // 只收编尾部 assistant 会漏掉早先的分身，它们最后一段 text 之后的尾随过程块
      // 永远露在折叠容器外（2026-10-20 用户报告）。这里把本轮所有 streaming
      // assistant 收编成一条快照消息并放到末尾，后续 live 帧才能继续挂到它上面。
      const streamingIdxs: number[] = []
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i]
        if (m.role === 'assistant' && m.streaming && i !== idx) streamingIdxs.push(i)
      }
      const prevCreatedAt =
        idx >= 0
          ? messages[idx].createdAt
          : streamingIdxs.length > 0
            ? messages[streamingIdxs[streamingIdxs.length - 1]].createdAt
            : Date.now()
      const msg: ChatMessage = {
        id: rowId,
        dbId: rowId,
        role: 'assistant',
        text,
        blocks,
        createdAt: prevCreatedAt,
        streaming: true,
      }
      const streamingSet = new Set(streamingIdxs)
      const kept = messages.filter((_, i) => i !== idx && !streamingSet.has(i))
      kept.push(msg)
      // 看板同步：快照 blocks 可能含最新 todo，扫描并更新（与 hydrate 一致）。
      let todos = current.todos
      let todosTitle = current.todosTitle
      for (let j = blocks.length - 1; j >= 0; j--) {
        const b = blocks[j]
        if (b.type === 'todo') {
          todos = b.entries
          todosTitle = b.title
          break
        }
      }
      // 快照的 blocks 已包含 mid-turn SYSTEM 告知；live 的独立 system 消息按
      // noticeId 收口，避免同一告知在快照收编后出现两次。
      return patch(state, sessionId, {
        messages: absorbSystemNotices(kept),
        todos,
        todosTitle,
      })
    }),

  markEnded: (sessionId) =>
    set((state) => patch(state, sessionId, { sessionEnded: true, sending: false })),

  clearEnded: (sessionId) =>
    set((state) => patch(state, sessionId, { sessionEnded: false })),

  setPermission: (sessionId, permission) =>
    set((state) => {
      const current = get(state, sessionId)
      const queue = current.pendingPermissions
      const idx = queue.findIndex((p) => p.id === permission.id)
      if (idx >= 0) {
        // 原位替换：重连重放/后端重发同一审批不产生重复项
        const next = [...queue]
        next[idx] = permission
        return patch(state, sessionId, { pendingPermissions: next })
      }
      if (queue.length >= MAX_PENDING_PERMISSIONS) {
        console.warn(
          `[ACP] pending permission queue full (${MAX_PENDING_PERMISSIONS}); dropping request ${permission.id}`,
        )
        return state
      }
      return patch(state, sessionId, { pendingPermissions: [...queue, permission] })
    }),

  removePermission: (sessionId, id) =>
    set((state) => {
      const current = get(state, sessionId)
      const next = current.pendingPermissions.filter((p) => p.id !== id)
      if (next.length === current.pendingPermissions.length) return state
      return patch(state, sessionId, { pendingPermissions: next })
    }),

  reconcilePermissions: (sessionId, ids) =>
    set((state) => {
      const current = get(state, sessionId)
      const kept = current.pendingPermissions.filter((p) => ids.has(p.id))
      if (kept.length === current.pendingPermissions.length) return state
      return patch(state, sessionId, { pendingPermissions: kept })
    }),

  setReplaying: (sessionId, replaying) =>
    set((state) => patch(state, sessionId, { replaying })),

  setUsage: (sessionId, usage) =>
    set((state) => patch(state, sessionId, { usage })),

  setCommands: (sessionId, commands) =>
    set((state) => patch(state, sessionId, { commands })),

  setImageSupported: (sessionId, supported) =>
    set((state) => patch(state, sessionId, { imageSupported: supported })),

  setEmbeddedContextSupported: (sessionId, supported) =>
    set((state) => patch(state, sessionId, { embeddedContextSupported: supported })),

  setAgentDeleteSupported: (sessionId, supported) =>
    set((state) => patch(state, sessionId, { agentDeleteSupported: supported })),

  setAgentName: (sessionId, name) =>
    set((state) => patch(state, sessionId, { agentName: name })),

  patchConfigOptionValue: (sessionId, configId, value) =>
    set((state) => {
      const current = get(state, sessionId)
      const configOptions = current.configOptions.map((o) =>
        o.id === configId ? { ...o, currentValue: value } : o,
      )
      return patch(state, sessionId, { configOptions })
    }),

  setConfigSnapshot: (sessionId, options, readOnly) =>
    set((state) => patch(state, sessionId, { configOptions: options, configReadOnly: readOnly })),

  upsertTerminalActivity: (sessionId, event) =>
    set((state) => {
      const current = get(state, sessionId)
      const terminalEvents = current.terminalEvents.map((e) =>
        e.id === event.id ? { ...e, ...event } : e,
      )
      if (!terminalEvents.some((e) => e.id === event.id)) {
        terminalEvents.push(event)
      }
      return patch(state, sessionId, { terminalEvents })
    }),

  reset: (sessionId) =>
    set((state) => {
      if (!(sessionId in state.states)) return state
      const next = { ...state.states }
      delete next[sessionId]
      // 同步清掉 sessionStorage 里残留的 queue 缓存（防止 F5 后 stale 数据复活）
      removeQueuedFromStorage(sessionId)
      return { ...state, states: next }
    }),

  requestInsert: (sessionId, text) =>
    set({ pendingInsert: { sessionId, text } }),

  consumeInsert: () =>
    set({ pendingInsert: null }),

  requestMention: (sessionId, paths) => {
    if (paths.length === 0) return
    set({ pendingMention: { sessionId, paths: [...paths] } })
  },

  consumeMention: (sessionId) => {
    const pending = getStore().pendingMention
    if (!pending || pending.sessionId !== sessionId) return null
    set({ pendingMention: null })
    return pending.paths
  },
}))

export const selectChatState = (sessionId: string | null) => (s: ChatStore) =>
  sessionId ? s.states[sessionId] ?? EMPTY : EMPTY

/**
 * Read the queued message from sessionStorage for the given session. Used by
 * `ChatInput` on mount to restore the queue after a page refresh. Returns
 * `null` if no cached value or if sessionStorage is unavailable.
 */
export function readQueuedFromStorageForSession(sessionId: string): string | null {
  return readQueuedFromStorage(sessionId)
}

/** Shape of each message entry in the `/sessions/{id}/messages/sync` POST body. */
export interface SyncMessagePayload {
  /** Authoritative DB row id when known — backend updates exactly that row. */
  id?: string
  role: string
  text: string
  blocks?: string
}

/**
 * Convert a chat message list to the sync payload the backend
 * `/sessions/{id}/messages/sync` endpoint expects. Pure function so it can be
 * unit-tested without mocking `fetch` or rendering the WS hook.
 *
 * Rules:
 * - Only `user` and `assistant` roles sync (system events are UI-only).
 * - `undelivered: true` messages are skipped — they are in-memory only,
 *   representing messages the user tried to send but the WS lost before
 *   `prompt_done`. Persisting them would pollute DB history with text the
 *   agent never received.
 * - `blocks` is stringified when non-empty; omitted when empty so the
 *   backend's `(session, role, text)` dedup has stable rows.
 * - `id` is forwarded **only** from `ChatMessage.dbId` (a real row id), never
 *   from the local `id`. With an id the backend updates that one row and
 *   inserts nothing; without one it falls back to text matching. Passing a
 *   local id would match no row and silently drop the write.
 */
/**
 * 单张图片的落库预算（base64 字符数，ASCII 故等于字节数）。
 *
 * 原图不进库——历史气泡的显示尺寸只有 240×200，存原图会让分页预算和首屏为一张图
 * 付出上百倍体积。两条来源都优先用缩略图（用户附件在前端生成；agent 图片 live 时
 * 异步生成后按 `imageId` 回填）。缩略图缺失且原图超过本预算时写**占位块**
 * （`omitted`），而不是把原图塞进 DB：`GET /messages` 单页预算 2MiB，一张原图就能
 * 吃满一页。占位是显式的（前端渲染「未保存」提示），不静默丢内容。
 */
export const MAX_PERSISTED_IMAGE_BYTES = 512 * 1024

/**
 * 单条消息的图片落库总预算。图片数量由 agent 决定（一轮可能输出几十张截图），
 * 只限单张等于没限；超预算的后缀图片写占位块（不静默丢弃）。
 */
export const MAX_PERSISTED_IMAGE_BYTES_PER_MESSAGE = 1024 * 1024

/**
 * assistant 图片在没有缩略图时的原图兜底上限。只在「原图本来就有界」的场景成立：
 * 后端 RAW 帧窗口的单帧上限（`MAX_FRAME_BYTES` 64KB）决定 hydrate 解出的历史图片
 * 不会超过这个量级；live 大图则等缩略图回填，回填失败/超时一律写占位块。
 * 与单张预算分开命名，避免把「帧上限兜底」误读成「允许存 512KB 原图」。
 */
export const MAX_ASSISTANT_IMAGE_FALLBACK_BYTES = 64 * 1024

export interface PersistBlocksOptions {
  /** `session/load` 重放写回：user 图片也按 assistant 的落库预算压缩/占位。
   *  重放图片由外部 agent 决定体积；隔一段时间仍无缩略图的大图若落原图，会把
   *  `/messages/sync` 请求体顶爆，整段历史都写不回去。实时用户消息保持既有
   *  「缩略图缺失回退原图」契约（用户自己选的附件，前端当场生成缩略图）。 */
  replay?: boolean
}

/**
 * 落库形态的 blocks：图片只保留缩略图（或超限占位），并丢弃仅 live 使用的定位 id。
 *
 * 预算作用于 **assistant** 与**重放写回的 user 图片**（体积由对端决定）；实时 user
 * 保留既有契约「缩略图生成失败时回退存原图」，避免改变用户本地附件的落库形态。
 */
function toPersistedBlocks(
  blocks: readonly ContentBlock[],
  role: ChatMessage['role'],
  options: PersistBlocksOptions = {},
): ContentBlock[] {
  let imageBudget = MAX_PERSISTED_IMAGE_BYTES_PER_MESSAGE
  return blocks.map((b) => {
    if (b.type !== 'image') return b
    // 已是占位块：原样保留（丢掉 omitted 会让历史行重新渲染成空 src 的坏图，
    // 丢掉 reason 会让「数量超限」误显示为「体积超限」）。
    if (b.omitted) {
      return {
        type: 'image',
        mimeType: b.mimeType,
        data: '',
        omitted: true,
        ...(b.omittedReason ? { omittedReason: b.omittedReason } : null),
        ...(b.omittedCount ? { omittedCount: b.omittedCount } : null),
      }
    }
    if (role === 'user' && !options.replay) {
      return b.thumb
        ? { type: 'image', mimeType: b.thumb.mimeType, data: b.thumb.data }
        : { type: 'image', mimeType: b.mimeType, data: b.data }
    }
    // assistant（以及 replay 写回的 user）：优先缩略图；无缩略图时只保留 ≤64KB 的
    // 原图兜底（RAW 帧窗口上限），更大的原图宁可先写占位也不进库——缩略图生成完成后
    // 会触发该行重同步，把占位换成缩略图（见 useAcpChat 的迟到回填补偿）。
    const source = b.thumb ?? { data: b.data, mimeType: b.mimeType }
    if (
      source.data.length === 0 ||
      source.data.length > MAX_PERSISTED_IMAGE_BYTES ||
      source.data.length > imageBudget
    ) {
      return { type: 'image', mimeType: b.mimeType, data: '', omitted: true, omittedReason: 'size' }
    }
    if (!b.thumb && source.data.length > MAX_ASSISTANT_IMAGE_FALLBACK_BYTES) {
      return { type: 'image', mimeType: b.mimeType, data: '', omitted: true, omittedReason: 'size' }
    }
    imageBudget -= source.data.length
    return { type: 'image', mimeType: source.mimeType, data: source.data }
  })
}

export function messagesToSyncPayload(
  messages: readonly ChatMessage[],
  options: PersistBlocksOptions = {},
): SyncMessagePayload[] {
  const payload: SyncMessagePayload[] = []
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue
    if (m.undelivered) continue
    const entry: SyncMessagePayload = { role: m.role, text: m.text }
    if (m.dbId) {
      entry.id = m.dbId
    }
    if (m.blocks.length) {
      entry.blocks = JSON.stringify(toPersistedBlocks(m.blocks, m.role, options))
    }
    payload.push(entry)
  }
  return payload
}

/**
 * 手动恢复（`session/load`）重放落定后，把重放消息按**位置 + 角色 + 文本前缀**与
 * hydrate 时的 DB 行对齐，命中则带该行真实 dbId 写回（后端 id 路径只 UPDATE
 * blocks、不 INSERT），失配则不带 id 走后端既有文本匹配/INSERT 路径。
 *
 * ## 为什么需要它（2026-09-19 计划 D4）
 *
 * 手动恢复时 `useAcpChat` 刻意把 `suppressReplay` 置 false（DB hydrate 快照可能缺
 * thought/tool 块，必须让重放覆盖），于是 `replay_end` 必然 `commitReplay`：从空白
 * 重建 store，hydrate 行的 dbId 全部丢弃 → `syncToDb` 发出的是**无 id** 载荷 →
 * 后端按 `(session, role, text)` 逐条文本匹配。而重放重建的 text 与累积器行的 text
 * 语义已漂移（后端累积 tool 流式描述段、前端 cook 时把工具内容收进 tool 块，见
 * 2026-08-18 幽灵行根因 3）→ 匹配失败 → INSERT 重复 assistant 行（事故证据：
 * 03:09:21 新增 `5200e835` / `bbd3e319`，136 cooked blocks vs 原行 2 块）。
 * 本函数把「已在 DB 里的那些行」重新认出来，让这次的写回按 id 精确命中。
 *
 * ## 为什么必须加前缀守卫（而不是纯位置对齐）
 *
 * 纯位置对齐（第 i 条重放 ↔ 第 i 条基线）在重放与 DB 行**错位**时会把 cooked
 * blocks UPDATE 到**错误的行**上——那是静默数据 corruption（用户看到另一轮的回复被
 * 替换，且不可恢复）；而今天的无 id 行为 worst case 只是 INSERT 一条重复行
 * （可发现、用户可删会话）。**用可恢复的污染换不可恢复的损坏是不划算的**，故对齐
 * 必须附带一条能自证的匹配判据。
 *
 * 选用 `startsWith` 作判据：重放是权威的完整历史，DB 基线行则可能因后端帧窗口从
 * 头部驱逐而只剩后缀、或被 `MAX_TEXT_BYTES` 头尾折叠，其 text 是重放 text 的**前缀
 * 或相等**。这是唯一一个「结构性成立、且无法靠巧合命中」的判据——错位的行文本不同，
 * 前缀关系几乎不可能偶然成立。**不做空白归一化**：归一化会把 `"a b"` 与 `"a  b"`
 * 也算成匹配，扩大误命中面（宁缺勿错：失配退化成今天的 INSERT）。
 *
 * 因此失配（守卫不通过 / 基线耗尽）时**故意不带 id**，让这一条消息退化成
 * `messagesToSyncPayload` 的既有行为（无 id → 文本匹配 → INSERT）。降级粒度是
 * **单条消息**而不是整个会话：今天整个会话全量降级，本函数只在真正无法自证的那几条
 * 上降级。
 *
 * ## 为什么扫描只读不提交（安全不变量的核心）
 *
 * 基线指针有两种推进时机，选错任一条都会破坏「误 UPDATE 不可能」：
 *
 * - **命中时提交**（本实现）：指针只在守卫通过的那一行上 +1。于是任意两条命中消息
 *   `i < j` 配对的基线行下标严格递增 —— 配对**保持原有顺序**，一条重放消息永远不可能
 *   配到「已配对行之前」的基线行上。这正是「纯位置对齐会 UPDATE 错行」所要的性质。
 * - **失配时也提交**（更直觉但错误）：一次失败的搜索会把行吃掉，后面本该命中的消息
 *   因此永远够不着对应行 —— 一次漂移让整份载荷跟着降级，等于回到今天的全量退化，
 *   本函数的收益归零。
 *
 * 失配时只读不提交的代价是**重复扫描**：最坏情况每条重放消息都要重扫剩余基线
 * —— O(replay × baseline) 次 `startsWith`（每次还在多 KB 文本上跑）。上游的分页
 * 上限只界住**输入**（单页行数），不界住这次**操作**：用户上拉加载过 P 页后基线可达
 * 500·P 行，全失配时全部同步扫完会长时间卡住主线程。故有**两道**显式预算：
 *
 * 1. `ALIGN_SCAN_BUDGET`（单条宽度）：单条消息的候选检查数，耗尽即把**该条**降级为
 *    无 id，不中断整体对齐（详见该常量注释）。
 * 2. `MAX_ALIGN_COMPARISONS`（整场总量）：`replay × baseline × 文本长度` 这个积里
 *    **重放条数这一维完全没有上限**（`session/load` 重放完整历史，与后端分页预算无关）。
 *    实测全 assistant 历史 + 4.8KB 公共前缀：replay=1000 冻结 1404ms、5000 条冻结
 *    3498ms。总量耗尽即**整场降级**为无 id 写回，见该常量注释。
 *
 * ## 返回值：数组 + 不可枚举的 `degraded` 属性（超限信号）
 *
 * 返回的仍是 `SyncMessagePayload[]`（**调用方 `useAcpChat.ts:1009` 的
 * `alignedSync.length > 0` 分支因此无需改动**），另在同一个数组对象上以**不可枚举**
 * 属性挂布尔 `degraded`（类型与设计理由见模块私有 [`AlignedSyncPayload`]）：
 * `true` = 总量预算耗尽、已整场降级为不带任何 id 的全量写回。
 *
 * 不可枚举是关键：它对 `toEqual` / `JSON.stringify` / `Object.keys` 透明，所以载荷的
 * 数据面（含既有 37 条测试的断言）逐字节不变，只有显式读 `degraded` 的地方能看到信号。
 *
 * 为什么不把降级编码成「返回空数组」：那条路径在本函数里几乎不可达 —— 只要有一条
 * user/assistant 重放消息就有一个 entry，纯失配不会让载荷为空（`alignedSync.length
 * === 0` 只在 replay 本身为空时成立，而那由外层 `buildReplayMessages(...).length > 0`
 * 先拦掉了）。依赖它等于依赖一条碰巧的路径，且调用方无法区分「对齐结果为空」与
 * 「超限放弃」。显式属性是 §P1 三问 2 要求的超限策略在接口上的落点。
 *
 **适用范围**：仅供手动恢复（`session/load`）重放落定后的**一次性对账**使用
 * （当前唯一调用点 `useAcpChat.ts` 的 `replay_end` 手动分支）。它的输入契约是
 * 「重放消息 + 同一会话、同一时刻的 DB 基线快照」，**不要**拿去 hydrate /
 * loadOlderHistory / 每 turn 的写回路径——那三处的对齐口径与这里不同（hydrate 按
 * 行 id 直接写、每 turn 按 `row_id` 写那一行），用错会把 id 语义与文本匹配混在
 * 一起，产生第三种不可预期行为。
 */
export function alignReplaySyncPayload(
  replay: readonly ChatMessage[],
  baseline: readonly ChatMessage[],
): AlignedSyncPayload {
  const payload: SyncMessagePayload[] = []
  // 基线指针单调前移、**只在命中时前移**：保证配对保持原有顺序（见上方安全说明）。
  let cursor = 0
  // 整场扫描的剩余总量预算（MAX_ALIGN_COMPARISONS）。**先查后减**：耗尽即降级必须
  // 发生在本条消息的任何一次比较之前，否则超限后仍会为该条多扫几个候选。
  let comparisonsLeft = MAX_ALIGN_COMPARISONS
  for (const m of replay) {
    // 与 messagesToSyncPayload 同一过滤规则：system 行后端自己写、前端从不回写；
    // undelivered 只活在内存。
    if (m.role !== 'user' && m.role !== 'assistant') continue
    if (m.undelivered) continue

    // 只读扫描：从 cursor 往后找第一条「守卫通过」的基线行，**不移动 cursor**。
    // 推过的是「不可能对应」的行——角色不同（重放比 DB 少一轮/多一个 system 行造成的
    // 错位靠这个重新对齐）、undelivered 不参与同步、以及守卫不通过的行。
    // 找不到就整条降级：cursor 原地不动，下一条重放消息仍能配到同一个基线行。
    //
    // 扫描预算（ALIGN_SCAN_BUDGET）：每条消息单独计数，耗尽即放弃该条搜索并降级
    // 为无 id —— **不中断整体对齐、不抛异常**（其余消息照常尝试）。命中是提前 break，
    // 故正常 1:1 形态下计数器只到 1，预算永远不会被碰到。
    //
    // 总量预算（MAX_ALIGN_COMPARISONS）：整场共享，在进入本条扫描前检查。耗尽即
    // **整场降级**并立刻返回，不再为后续消息做任何比较。
    let matched: ChatMessage | null = null
    let examined = 0
    for (let i = cursor; i < baseline.length && examined < ALIGN_SCAN_BUDGET; i++) {
      if (comparisonsLeft <= 0) {
        // 病态形态（全失配 × 大体量重放）：继续扫只会把主线程冻结得更久。整场降级
        // 为无 id 写回 = `messagesToSyncPayload` 的既有行为；连已产出的 entry 一并
        // 丢弃（返回**空**数组），是为了不让「部分 id + 部分无 id」的混合形态流到
        // 调用方 —— 后端 id 路径与文本匹配路径混用会产生第三种不可预期行为。
        // `degraded: true` 是显式信号，调用方据此与「对齐结果为空」区分开。
        return withDegradedFlag([], true)
      }
      comparisonsLeft -= 1
      const row = baseline[i]
      examined += 1
      if (row.role !== m.role) continue
      if (row.undelivered) continue
      // 守卫：基线 text 是重放 text 的前缀（含相等）。
      // 空文本是退化情形——`''` 是一切字符串的前缀，不构成自证，只允许与同样为空的
      // 重放文本精确相等（纯工具调用 turn 两侧 text 都为空）；否则这条基线行匹配任何
      // 消息，等于没有守卫。
      const guard = row.text.length > 0 ? m.text.startsWith(row.text) : m.text.length === 0
      if (!guard) continue
      matched = row
      // 提交指针 = 命中行下标 + 1：该行已被本次配对消费，不再参与后续配对
      // （否则两条相同文本的重放消息会把同一个 DB 行 UPDATE 两次）。
      cursor = i + 1
      break
    }

    const entry: SyncMessagePayload = { role: m.role, text: m.text }
    // 只有守卫通过的基线性才附 dbId；dbId 缺失（本地 genId 行）同样不附：
    // 谎报 id 只会静默命中零行。
    if (matched && matched.dbId) entry.id = matched.dbId
    if (m.blocks.length) {
      entry.blocks = JSON.stringify(toPersistedBlocks(m.blocks, m.role, { replay: true }))
    }
    payload.push(entry)
  }
  // 正常收尾：显式挂上 `degraded: false`，让「未降级」也是一个可断言的信号（而不是
  // 靠 `undefined` 与 `false` 的巧合相等 —— 将来若有人在这里忘了赋值，读点的
  // `degraded === true` 会静默变成真值判断）。
  return withDegradedFlag(payload, false)
}

/**
 * Build the sync payload for a turn that just finished, targeting the single DB row the
 * backend accumulator created for it (`rowId`).
 *
 * Must be called **before `markDone`**: the turn's messages are identified by the
 * `streaming` flag, which `markDone` clears.
 *
 * - Multiple messages collapse into one entry — the backend keeps one row per turn, and
 *   hydrating that row yields one message again.
 * - `text` is a placeholder: the id-carrying path never writes `text` (its authority is
 *   the backend accumulator), it only replaces the raw-frame `blocks` with cooked ones.
 * - Empty `blocks` → empty payload: nothing to converge, and a blank write would only
 *   destroy the raw frames the backend already stored.
 */
/** 本 turn 的起点 = 最后一条 user 消息之后。 */
function turnStartIndex(messages: readonly ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return i + 1
  }
  return 0
}

/** turn 行的一部分：assistant 消息，或带 noticeId 的 mid-turn SYSTEM 告知。 */
function isTurnSyncMessage(m: ChatMessage): boolean {
  return (
    m.role === 'assistant' ||
    (m.role === 'system' && m.blocks.some((b) => b.type === 'system' && b.noticeId))
  )
}

/** 把一组属于同一 turn 的消息合并成一条 DB 行载荷（一个 turn 一行）。 */
function buildTurnSyncPayload(
  relevant: readonly ChatMessage[],
  rowId: string,
): SyncMessagePayload[] {
  const blocks = relevant.flatMap((m) => m.blocks)
  if (blocks.length === 0) return []
  return [
    {
      id: rowId,
      role: 'assistant',
      text: relevant.filter((m) => m.role === 'assistant').map((m) => m.text).join(''),
      blocks: JSON.stringify(toPersistedBlocks(blocks, 'assistant')),
    },
  ]
}

/**
 * 本 turn 参与回写的消息 id 快照（在 `markDone` 之前取）。
 *
 * 为什么要它：图片缩略图是异步生成的，`prompt_done` 不能一直阻塞等它（会拖住
 * markDone / 排队续发 / 通知）。改为先标记完成，再用这份 id 快照在稍后重建
 * 载荷——此时 `streaming` 已被清掉，不能再用它识别本 turn。
 */
export function turnSyncMessageIds(messages: readonly ChatMessage[]): string[] {
  return messages
    .slice(turnStartIndex(messages))
    .filter(
      (m) =>
        (m.role === 'assistant' && m.streaming) ||
        (m.role === 'system' && m.blocks.some((b) => b.type === 'system' && b.noticeId)),
    )
    .map((m) => m.id)
}

/**
 * 按 id 快照重建 turn 回写载荷（供 `prompt_done` 的延迟同步 / 迟到缩略图补偿）。
 *
 * 识别本 turn 的依据是调用方给的 id 集合，而不是 `streaming` 标记——`markDone`
 * 已清掉标记后仍可安全重建；调用方须保证快照完整命中（缺一条就不写，避免残缺行）。
 */
export function turnToSyncPayloadByIds(
  messages: readonly ChatMessage[],
  rowId: string,
  ids: ReadonlySet<string>,
): SyncMessagePayload[] {
  return buildTurnSyncPayload(
    messages.filter((m) => ids.has(m.id) && isTurnSyncMessage(m)),
    rowId,
  )
}

/**
 * Build the sync payload that converges a RAW-stored row left behind by a turn whose
 * `prompt_done` never reached a live frontend (user switched away / closed the page).
 * The row's `blocks` are still the raw-frame wrapper; hydrate decoded them to cooked
 * blocks, and writing those back with the real `dbId` updates exactly that row and
 * inserts nothing (id path in `chat_persistence::sync_messages`).
 *
 * Skipped cases:
 * - streaming rows — the backend accumulator is still writing raw frames for the
 *   in-progress turn; `prompt_done`'s turn write-back covers them once it ends.
 * - empty cooked `blocks` — a blank write would only destroy the raw frames (same
 *   rule as the turn write-back).
 */
export function storedRawRowToSyncPayload(m: ChatMessage): SyncMessagePayload | null {
  if (!m.rawStored || !m.dbId) return null
  if (m.streaming) return null
  if (m.blocks.length === 0) return null
  return {
    id: m.dbId,
    role: m.role,
    text: m.text,
    blocks: JSON.stringify(toPersistedBlocks(m.blocks, m.role)),
  }
}
