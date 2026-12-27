import { describe, it, expect } from 'vitest'
import {
  formatHoverTime,
  formatToolDuration,
  formatTps,
  formatTtft,
  formatWorkDuration,
  relativeAgeParts,
} from './formatTime'

// 用本地时区构造 Date（new Date(y, m, d, h, min)），断言在任何时区下都成立。
describe('formatHoverTime', () => {
  const now = new Date(2026, 6, 30, 14, 23) // 2026-07-30 14:23

  it('当天消息只显示 HH:mm', () => {
    const ms = new Date(2026, 6, 30, 9, 5).getTime()
    expect(formatHoverTime(ms, now)).toBe('09:05')
  })

  it('今年内跨天显示 MM-DD HH:mm', () => {
    const ms = new Date(2026, 6, 29, 23, 0).getTime()
    expect(formatHoverTime(ms, now)).toBe('07-29 23:00')
  })

  it('跨年显示 YYYY-MM-DD HH:mm', () => {
    const ms = new Date(2025, 11, 31, 23, 59).getTime()
    expect(formatHoverTime(ms, now)).toBe('2025-12-31 23:59')
  })
})

describe('formatWorkDuration', () => {
  // 单位字形由 Intl 按 locale 给出，测试显式传 locale 固定断言（运行时缺省跟随界面语言）。
  it('中文口语格式：0 说 0 秒、亚秒不落 0 秒，整分省秒，小时带分', () => {
    expect(formatWorkDuration(0, 'zh-CN')).toBe('0秒')
    expect(formatWorkDuration(999, 'zh-CN')).toBe('<1秒')
    expect(formatWorkDuration(42_000, 'zh-CN')).toBe('42秒')
    expect(formatWorkDuration(162_000, 'zh-CN')).toBe('2分钟42秒')
    expect(formatWorkDuration(180_000, 'zh-CN')).toBe('3分钟')
    expect(formatWorkDuration(3_720_000, 'zh-CN')).toBe('1小时2分钟')
  })

  it('英文走同一套分档规则，只换单位字形', () => {
    expect(formatWorkDuration(999, 'en')).toBe('<1s')
    expect(formatWorkDuration(42_000, 'en')).toBe('42s')
    expect(formatWorkDuration(162_000, 'en')).toBe('2m42s')
    expect(formatWorkDuration(180_000, 'en')).toBe('3m')
    expect(formatWorkDuration(3_720_000, 'en')).toBe('1h2m')
  })

  it('秒级四舍五入到整秒', () => {
    expect(formatWorkDuration(1_400, 'zh-CN')).toBe('1秒')
    expect(formatWorkDuration(1_600, 'zh-CN')).toBe('2秒')
  })

  it('未知时长返回 null（整行不渲染，区别于 0）', () => {
    expect(formatWorkDuration(null, 'zh-CN')).toBeNull()
    expect(formatWorkDuration(undefined, 'zh-CN')).toBeNull()
  })
})

describe('formatTps', () => {
  it('保留一位小数', () => {
    expect(formatTps(12.34)).toBe('12.3')
    expect(formatTps(0.05)).toBe('0.1')
    expect(formatTps(123.4)).toBe('123.4')
  })

  it('无有效读数返回 null（调用方整段不渲染）', () => {
    expect(formatTps(null)).toBeNull()
    expect(formatTps(undefined)).toBeNull()
    expect(formatTps(0)).toBeNull()
    expect(formatTps(-1)).toBeNull()
    expect(formatTps(Number.NaN)).toBeNull()
    expect(formatTps(Number.POSITIVE_INFINITY)).toBeNull()
  })
})

describe('formatToolDuration', () => {
  it('有观测时长时走工作时长同一套分档', () => {
    expect(formatToolDuration(42_000, 'zh-CN')).toBe('42秒')
    expect(formatToolDuration(162_000, 'en')).toBe('2m42s')
  })

  it('未知与 0 都不渲染（0 = 本窗口没观测到工具）', () => {
    expect(formatToolDuration(null, 'zh-CN')).toBeNull()
    expect(formatToolDuration(undefined, 'zh-CN')).toBeNull()
    expect(formatToolDuration(0, 'zh-CN')).toBeNull()
    expect(formatToolDuration(-1, 'zh-CN')).toBeNull()
    expect(formatToolDuration(Number.NaN, 'zh-CN')).toBeNull()
  })
})

describe('formatTtft', () => {
  it('亚秒用毫秒单位，≥1s 走工作时长分档', () => {
    expect(formatTtft(850, 'zh-CN')).toBe('850ms')
    expect(formatTtft(850, 'en')).toBe('850ms')
    expect(formatTtft(1250, 'zh-CN')).toBe('1秒')
    expect(formatTtft(2_400, 'en')).toBe('2s')
    expect(formatTtft(65_000, 'zh-CN')).toBe('1分钟5秒')
  })

  it('0（即刻到达）是有效实测值照常显示，NULL/负值/非有限不渲染', () => {
    expect(formatTtft(0, 'en')).toBe('0ms')
    expect(formatTtft(null, 'en')).toBeNull()
    expect(formatTtft(undefined, 'en')).toBeNull()
    expect(formatTtft(-1, 'en')).toBeNull()
    expect(formatTtft(Number.NaN, 'en')).toBeNull()
  })
})

describe('relativeAgeParts', () => {
  const now = Date.parse('2026-10-24T12:00:00Z')
  const ago = (ms: number) => relativeAgeParts(now - ms, now)

  it('按分钟/小时/天/月/年分档', () => {
    expect(ago(30_000)).toEqual({ unit: 'now' })
    expect(ago(60_000)).toEqual({ unit: 'minute', value: 1 })
    expect(ago(59 * 60_000)).toEqual({ unit: 'minute', value: 59 })
    expect(ago(60 * 60_000)).toEqual({ unit: 'hour', value: 1 })
    expect(ago(23 * 60 * 60_000)).toEqual({ unit: 'hour', value: 23 })
    expect(ago(24 * 60 * 60_000)).toEqual({ unit: 'day', value: 1 })
    expect(ago(29 * 24 * 60 * 60_000)).toEqual({ unit: 'day', value: 29 })
    expect(ago(30 * 24 * 60 * 60_000)).toEqual({ unit: 'month', value: 1 })
    expect(ago(365 * 24 * 60 * 60_000)).toEqual({ unit: 'year', value: 1 })
  })

  it('未来时间戳（时钟偏差）按刚刚处理', () => {
    expect(relativeAgeParts(now + 5_000, now)).toEqual({ unit: 'now' })
  })

  it('非法时间戳返回 null（调用方不渲染数字）', () => {
    expect(relativeAgeParts(Number.NaN, now)).toBeNull()
    expect(relativeAgeParts(now, Number.NaN)).toBeNull()
    expect(relativeAgeParts(Number.POSITIVE_INFINITY, now)).toBeNull()
  })
})
