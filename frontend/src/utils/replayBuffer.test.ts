import { describe, it, expect } from 'vitest'
import { ReplayBuffer } from './replayBuffer'
import type { SessionUpdateAction } from '../stores/chatStore'

// replayBuffer 限界契约（docs/dev/performance-and-safety.md §P1）：
//   ① 条数 + UTF-8 字节双上限；② 超限清空并拒绝后续入队（不截断提交）；
//   ③ 正常在预算内不改内容与顺序。

const text = (t: string): SessionUpdateAction => ({ kind: 'appendText', text: t })

describe('ReplayBuffer 限界', () => {
  it('条数到达上限前正常入队，越界时清空并进入 overflowed', () => {
    const buf = new ReplayBuffer({ maxActions: 3, maxBytes: 1_000_000 })
    expect(buf.push(text('a'))).toBe(true)
    expect(buf.push(text('b'))).toBe(true)
    expect(buf.push(text('c'))).toBe(true)
    expect(buf.length).toBe(3)
    // 第 4 条越界 → 清空，不留半截历史
    expect(buf.push(text('d'))).toBe(false)
    expect(buf.isOverflowed).toBe(true)
    expect(buf.length).toBe(0)
    expect(buf.byteLength).toBe(0)
    // overflowed 后继续 push 也被拒绝且不重新累积
    expect(buf.push(text('e'))).toBe(false)
    expect(buf.length).toBe(0)
    expect(buf.take()).toEqual([])
    expect(buf.isOverflowed).toBe(false)
  })

  it('字节超限（即使条数很少）同样触发并释放已攒内容', () => {
    const buf = new ReplayBuffer({ maxActions: 100, maxBytes: 800 })
    expect(buf.push(text('x'.repeat(100)))).toBe(true)
    expect(buf.push(text('x'.repeat(100)))).toBe(true)
    expect(buf.push(text('x'.repeat(400)))).toBe(false)
    expect(buf.isOverflowed).toBe(true)
    expect(buf.length).toBe(0)
    expect(buf.take()).toEqual([])
  })

  it('UTF-8 字节口径（中文不会被按 UTF-16 length 低估）', () => {
    // 每个中文字符 3 字节；200 字 = 600 字节 + 外壳 > maxBytes
    const buf = new ReplayBuffer({ maxActions: 100, maxBytes: 700 })
    expect(buf.push(text('中'.repeat(200)))).toBe(false)
    expect(buf.isOverflowed).toBe(true)
  })

  it('未超限时 take 原样返回动作并复位可复用', () => {
    const buf = new ReplayBuffer({ maxActions: 10, maxBytes: 100_000 })
    const actions: SessionUpdateAction[] = [
      text('hi'),
      { kind: 'setMode', mode: 'plan' },
      { kind: 'addUserMessage', text: 'look', messageId: 'u1' },
    ]
    for (const a of actions) expect(buf.push(a)).toBe(true)
    expect(buf.take()).toEqual(actions)
    expect(buf.length).toBe(0)
    expect(buf.byteLength).toBe(0)
    expect(buf.push(text('fresh'))).toBe(true)
  })
})
