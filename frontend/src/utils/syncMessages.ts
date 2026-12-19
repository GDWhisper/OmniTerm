import type { SyncMessagePayload } from '../stores/chatStore'
import { utf8Bytes } from './textBytes'

/** 单次 `/messages/sync` 请求体硬上限，必须与后端
 *  `src/api/sessions.rs::MAX_SYNC_REQUEST_BYTES` 保持一致（后端路由用它显式
 *  设置 `DefaultBodyLimit`）。超限的分批与逐批大小检查都在本文件完成。 */
export const MAX_SYNC_REQUEST_BYTES = 4 * 1024 * 1024

/** 前端分批目标：低于请求硬上限，给 `exclude_ids` 与 JSON 包装留余量。 */
export const SYNC_BATCH_TARGET_BYTES = 2 * 1024 * 1024

/** `{"messages":[]}` 包装与逗号等固定开销的保守估计。 */
const SYNC_ENVELOPE_BYTES = 64

/** 跨批排除集合的显式上界：与前端重放 staging 的 20,000 条动作上限对齐；
 *  超出即显式失败（不静默丢弃排除 id，否则后端文本匹配会重写前批已消费行）。 */
export const MAX_SYNC_EXCLUDE_IDS = 20_000

function entryBytes(entry: SyncMessagePayload): number {
  return utf8Bytes(JSON.stringify(entry)) + 1
}

/**
 * 按字节预算把同步载荷切成有序批次。单条消息本身超预算时独占一批（是否可发由
 * `postSyncPayload` 的硬上限检查决定，不静默丢弃）。
 */
export function splitSyncPayload(
  payload: readonly SyncMessagePayload[],
  targetBytes: number = SYNC_BATCH_TARGET_BYTES,
): SyncMessagePayload[][] {
  const batches: SyncMessagePayload[][] = []
  let current: SyncMessagePayload[] = []
  let currentBytes = SYNC_ENVELOPE_BYTES
  for (const entry of payload) {
    const bytes = entryBytes(entry)
    if (current.length > 0 && currentBytes + bytes > targetBytes) {
      batches.push(current)
      current = []
      currentBytes = SYNC_ENVELOPE_BYTES
    }
    current.push(entry)
    currentBytes += bytes
  }
  if (current.length > 0) batches.push(current)
  return batches
}

/**
 * 前端 → 后端 `/sessions/{id}/messages/sync` 写回的唯一入口。
 *
 * 从 `useAcpChat` 的内部 `postSync` 提取：聚焦补拉合并（ChatView）与 hook 内的
 * turn 定稿回写 / replay 对齐回写 / hydrate RAW 收敛是四类不同触发点，但请求形状、
 * 错误处理与 DEV 日志口径必须同一份（AGENTS §7①；改动请求语义只应改一处）。
 *
 * 语义要点（后端 `chat_persistence::sync_messages`）：载荷带 `id` 只 UPDATE 那一行
 * 的 blocks、匹配不上跳过；无 `id` 走 (session, role, text) 文本匹配，匹配不上
 * INSERT。调用方对「无 id 路径」的任何使用都必须先读 2026-08-18 幽灵行计划——
 * 该路径在文本语义漂移时会产生重复行。
 *
 * 有界大载荷（§P1/P4）：超过单批预算时分批顺序发送；后续批次携带前批响应的
 * `consumed_ids`（`exclude_ids`），让后端文本匹配跳过前批已消费/新插入的行，
 * 保持单次调用语义。任一批非 2xx/网络失败/超硬上限都返回 `false`（不再
 * `.catch(() => {})` 静默吞掉），调用方可保留重试状态。
 */
export async function postSyncPayload(
  sessionId: string,
  payload: SyncMessagePayload[],
): Promise<boolean> {
  if (payload.length === 0) return true
  if (import.meta.env.DEV) {
    console.debug(
      '[ACP sync]',
      payload.length,
      'msgs,',
      payload.reduce((n, p) => n + p.text.length, 0),
      'chars',
    )
  }
  const batches = splitSyncPayload(payload)
  let excludeIds: string[] = []
  for (let i = 0; i < batches.length; i++) {
    const body = JSON.stringify({
      messages: batches[i],
      ...(excludeIds.length > 0 ? { exclude_ids: excludeIds } : null),
    })
    const bodyBytes = utf8Bytes(body)
    if (bodyBytes > MAX_SYNC_REQUEST_BYTES) {
      console.warn(
        `[ACP sync] payload batch too large (${bodyBytes} > ${MAX_SYNC_REQUEST_BYTES}); sync skipped`,
      )
      return false
    }
    let res: Response
    try {
      res = await fetch(`/api/v1/sessions/${encodeURIComponent(sessionId)}/messages/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      })
    } catch (err) {
      console.warn('[ACP sync] request failed', err)
      return false
    }
    if (!res.ok) {
      console.warn(`[ACP sync] request rejected with HTTP ${res.status}`)
      return false
    }
    if (i < batches.length - 1) {
      let data: unknown
      try {
        data = await res.json()
      } catch (err) {
        console.warn('[ACP sync] failed to parse batch response consumed_ids', err)
        return false
      }
      const rawIds =
        typeof data === 'object' && data !== null
          ? (data as { consumed_ids?: unknown }).consumed_ids
          : undefined
      if (!Array.isArray(rawIds)) {
        console.warn('[ACP sync] batch response missing consumed_ids')
        return false
      }
      const merged = new Set(excludeIds)
      for (const id of rawIds) {
        if (typeof id === 'string') merged.add(id)
      }
      if (merged.size > MAX_SYNC_EXCLUDE_IDS) {
        console.warn(
          `[ACP sync] exclude_ids exceeds ${MAX_SYNC_EXCLUDE_IDS}; sync aborted`,
        )
        return false
      }
      excludeIds = [...merged]
    }
  }
  return true
}
