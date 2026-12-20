import { describe, it, expect } from 'vitest'
import {
  ACP_RX_DEBUG_MAX_CHARS,
  ACP_RX_DEBUG_MAX_TYPE_CHARS,
  formatAcpRxDebug,
  formatAcpRxType,
} from './acpRxDebug'

describe('formatAcpRxDebug', () => {
  it('keeps short frames verbatim', () => {
    const raw = JSON.stringify({ type: 'session_update', data: { text: 'hi' } })
    expect(formatAcpRxDebug('session_update', raw)).toEqual({
      type: 'session_update',
      payload: raw,
    })
  })

  it('bounds oversized payloads and reports original length and omitted count', () => {
    const raw = JSON.stringify({ data: 'Q'.repeat(3 * 1024 * 1024) })
    const { payload } = formatAcpRxDebug('session_update', raw)

    expect(payload.length).toBeLessThan(ACP_RX_DEBUG_MAX_CHARS + 128)
    expect(payload).toContain(`${raw.length} UTF-16 code units`)
    const match = payload.match(/omitted (\d+)\)$/)
    expect(match).not.toBeNull()
    const kept = payload.slice(0, payload.indexOf('…'))
    expect(kept.length + Number(match![1])).toBe(raw.length)
  })

  it('never leaves a lone surrogate when the cut lands inside a surrogate pair', () => {
    // 1 个 ASCII + emoji 重复：索引 max-1 恰为某一 emoji 的高代理。
    const raw = `a${'😀'.repeat(600)}`
    const { payload } = formatAcpRxDebug('session_update', raw)
    const kept = payload.slice(0, payload.indexOf('…'))

    expect(kept.length).toBe(ACP_RX_DEBUG_MAX_CHARS - 1)
    const unpaired = kept.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')
    expect(/[\uD800-\uDFFF]/.test(unpaired)).toBe(false)
  })

  it('describes non-text payloads instead of dropping them to an empty string', () => {
    expect(formatAcpRxDebug('error', new ArrayBuffer(8)).payload).toBe(
      '[non-text: ArrayBuffer]',
    )
    expect(formatAcpRxDebug('error', null).payload).toBe('[non-text: null]')
    expect(formatAcpRxDebug('error', 42).payload).toBe('[non-text: Number]')
  })

  it('bounds oversized and non-string frame types', () => {
    const longType = 't'.repeat(ACP_RX_DEBUG_MAX_TYPE_CHARS + 10)
    const formatted = formatAcpRxType(longType)
    expect(formatted).toContain('omitted 10)')
    expect(formatAcpRxType({})).toBe('<object>')

    const { type } = formatAcpRxDebug(longType, '{}')
    expect(type.length).toBeLessThan(ACP_RX_DEBUG_MAX_TYPE_CHARS + 64)
  })
})
