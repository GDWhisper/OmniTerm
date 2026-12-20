import { sliceCodeUnits } from './textSlice'

/** DEV 帧日志单帧最大字符数：图片 base64 / 大文本帧整条打印会在 CI（Vitest
 *  转发控制台到 Actions 日志）与浏览器控制台造成 MB 级单行，截断并标注原长。 */
export const ACP_RX_DEBUG_MAX_CHARS = 1024

/** DEV 帧日志类型字段最大字符数（协议上应为短枚举；畸形帧不能造超长日志行）。 */
export const ACP_RX_DEBUG_MAX_TYPE_CHARS = 64

/** 有界打印帧类型：字符串按字符边界截断，非字符串只报运行时类型。 */
export function formatAcpRxType(value: unknown): string {
  if (typeof value !== 'string') return `<${typeof value}>`
  if (value.length <= ACP_RX_DEBUG_MAX_TYPE_CHARS) return value
  const kept = sliceCodeUnits(value, ACP_RX_DEBUG_MAX_TYPE_CHARS)
  return `${kept}… (${value.length} code units, omitted ${value.length - kept.length})`
}

function describeNonText(raw: unknown): string {
  if (raw === null) return '[non-text: null]'
  if (raw === undefined) return '[non-text: undefined]'
  const ctor = (raw as { constructor?: { name?: unknown } }).constructor?.name
  const name = typeof ctor === 'string' && ctor ? ctor : typeof raw
  return `[non-text: ${sliceCodeUnits(name, ACP_RX_DEBUG_MAX_TYPE_CHARS)}]`
}

/**
 * `[ACP RX]` 调试日志的有界格式化：超长原始帧按 UTF-16 字符边界截断，
 * 显式标注原始长度与省略量（保留量 + 省略量 = 原始长度）；非字符串载荷
 * 保留类型诊断而非丢成空串。
 */
export function formatAcpRxDebug(
  frameType: unknown,
  raw: unknown,
): { type: string; payload: string } {
  const type = formatAcpRxType(frameType)
  if (typeof raw !== 'string') return { type, payload: describeNonText(raw) }
  if (raw.length <= ACP_RX_DEBUG_MAX_CHARS) return { type, payload: raw }
  const kept = sliceCodeUnits(raw, ACP_RX_DEBUG_MAX_CHARS)
  const omitted = raw.length - kept.length
  return {
    type,
    payload: `${kept}… (${raw.length} UTF-16 code units, omitted ${omitted})`,
  }
}
