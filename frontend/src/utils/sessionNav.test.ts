import { describe, it, expect } from 'vitest'
import { nextSessionId, orderedSessionIds } from './sessionNav'

const ids = ['a', 'b', 'c']

describe('nextSessionId', () => {
  it('advances and wraps around', () => {
    expect(nextSessionId(ids, 'a', 'next')).toBe('b')
    expect(nextSessionId(ids, 'c', 'next')).toBe('a')
  })
  it('retreats and wraps around', () => {
    expect(nextSessionId(ids, 'a', 'prev')).toBe('c')
    expect(nextSessionId(ids, 'b', 'prev')).toBe('a')
  })
  it('returns null when fewer than 2 sessions', () => {
    expect(nextSessionId(['a'], 'a', 'next')).toBeNull()
    expect(nextSessionId([], null, 'next')).toBeNull()
  })
  it('starts from the requested end when the active id is unknown', () => {
    expect(nextSessionId(ids, 'zzz', 'next')).toBe('a')
    expect(nextSessionId(ids, 'zzz', 'prev')).toBe('c')
    expect(nextSessionId(ids, null, 'next')).toBe('a')
  })
})

/**
 * 循环顺序必须与侧栏视觉顺序一致：项目 → worktree → worktree 内会话，
 * 主 worktree 的孤儿会话追加在两段精确匹配之后（与 ProjectCard 同源）。
 * 按 sessions 数组顺序走会在多 worktree 项目下跳过视觉相邻行。
 */
describe('orderedSessionIds', () => {
  const projects = [{ id: 'p1' }, { id: 'p2' }] as never

  it('groups by worktree and appends orphans to the main worktree', () => {
    const worktrees = {
      p1: [
        { id: 'w1', path: '/main', is_main: true },
        { id: 'w2', path: '/wt', is_main: false },
      ],
    } as never
    const sessions = {
      p1: [
        { id: 's3', workspace_path: '/main' },
        { id: 's2', workspace_path: '/wt' },
        { id: 's1', workspace_path: '/main' },
        { id: 'orphan', workspace_path: '/elsewhere' },
      ],
    } as never
    // 侧栏视觉顺序：main（s3, s1, orphan）→ wt（s2）
    expect(orderedSessionIds(projects, worktrees, sessions)).toEqual(['s3', 's1', 'orphan', 's2'])
  })

  it('falls back to the project session order when worktrees are not loaded', () => {
    const sessions = { p1: [{ id: 's1' }, { id: 's2' }] } as never
    expect(orderedSessionIds(projects, {}, sessions)).toEqual(['s1', 's2'])
  })

  it('concatenates projects in sidebar order', () => {
    const sessions = {
      p1: [{ id: 'a' }],
      p2: [{ id: 'b' }, { id: 'c' }],
    } as never
    expect(orderedSessionIds(projects, {}, sessions)).toEqual(['a', 'b', 'c'])
  })
})
