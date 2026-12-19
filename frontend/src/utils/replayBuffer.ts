import type { SessionUpdateAction } from '../stores/chatStore'
import { serializedActionBytes } from './liveBuffer'
import { utf8Bytes } from './textBytes'

// --- 重放 staging 缓冲（replayBuffer）的限界 ---
//
// 重放帧在 `replay_end` 之前全部攒在 staging（原子提交，失败/空重放保留旧消息），
// 但帧数与字节量由 agent 的回放内容决定（外部实现可以回放任意长的历史与任意多
// 的图片 base64）。没有上限时一次超长回放会把浏览器内存推到 OOM，`replay_end`
// 的单次 buildReplayMessages 也会卡死主线程——与 liveBuffer / preHydrateBuffer
// 同属 §P1「持续 push 的累积结构必须有显式上限 + 超限策略 + 单测」。
//
// 超限策略 = **放弃本次重放 staging**（清空已攒动作并置 overflowed，后续帧不再
// 入队，只透传状态同步帧）。不截断提交：残缺重放会替换掉现有权威历史且无法区分
// 「本来就少」与「被截断」；调用方在 replay_end 看到 overflowed 时保留现有消息并
// 显式告知用户（`chat.replay.tooLarge`）。

/** staging 动作条数上限。 */
export const REPLAY_BUFFER_MAX_ACTIONS = 20_000

/** staging 动作字节上限（64 MiB，与后端 WS 默认帧帽同量级）。 */
export const REPLAY_BUFFER_MAX_BYTES = 64 * 1024 * 1024

/** 结构化 action 的 JSON 外壳/字段名开销估计（与 liveBuffer 同口径：预算要的是
 *  不随重放长度无界增长，不是字节级精确计数）。 */
const REPLAY_ACTION_ENVELOPE_BYTES = 256

/** 动作体积：大字段（正文/图片 base64）按真实 UTF-8 长度计，避免 JSON.stringify
 *  为几十 MB 的图片临时复制一份字符串；其余结构性 action 用序列化长度兜底。 */
function replayActionBytes(action: SessionUpdateAction): number {
  switch (action.kind) {
    case 'appendText':
    case 'appendThought':
      return utf8Bytes(action.text) + REPLAY_ACTION_ENVELOPE_BYTES
    case 'appendImage':
      return utf8Bytes(action.data) + utf8Bytes(action.mimeType) + REPLAY_ACTION_ENVELOPE_BYTES
    case 'addUserMessage': {
      let bytes = utf8Bytes(action.text) + REPLAY_ACTION_ENVELOPE_BYTES
      if (action.image) {
        bytes +=
          utf8Bytes(action.image.data) +
          utf8Bytes(action.image.mimeType) +
          REPLAY_ACTION_ENVELOPE_BYTES
      }
      return bytes
    }
    default:
      return serializedActionBytes(action)
  }
}

export interface ReplayBufferLimits {
  maxActions: number
  maxBytes: number
}

const DEFAULT_LIMITS: ReplayBufferLimits = {
  maxActions: REPLAY_BUFFER_MAX_ACTIONS,
  maxBytes: REPLAY_BUFFER_MAX_BYTES,
}

/** 有界重放 staging 缓冲。`push` 返回 false 表示该动作未能入队（已越界）。 */
export class ReplayBuffer {
  private actions: SessionUpdateAction[] = []
  private bytes = 0
  private overflowed = false
  private readonly limits: ReplayBufferLimits

  constructor(limits: ReplayBufferLimits = DEFAULT_LIMITS) {
    this.limits = limits
  }

  get length(): number {
    return this.actions.length
  }

  get byteLength(): number {
    return this.bytes
  }

  get isOverflowed(): boolean {
    return this.overflowed
  }

  /**
   * 入队一条动作。超限时清空已攒动作并进入 overflowed 状态（后续 push 一律
   * 拒绝），返回 false；成功入队返回 true。
   */
  push(action: SessionUpdateAction): boolean {
    if (this.overflowed) return false
    const size = replayActionBytes(action)
    if (
      this.actions.length + 1 > this.limits.maxActions ||
      this.bytes + size > this.limits.maxBytes
    ) {
      this.actions = []
      this.bytes = 0
      this.overflowed = true
      return false
    }
    this.actions.push(action)
    this.bytes += size
    return true
  }

  /** 取出全部已攒动作并复位（overflowed 也一并复位，调用方应先读 isOverflowed）。 */
  take(): SessionUpdateAction[] {
    const batch = this.actions
    this.reset()
    return batch
  }

  reset(): void {
    this.actions = []
    this.bytes = 0
    this.overflowed = false
  }
}
