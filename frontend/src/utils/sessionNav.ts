import type { Project, Session, Workspace } from '../api/client'
import { sessionsForWorktree } from './worktreeSessions'

/**
 * 会话循环顺序的唯一真源：**与侧栏渲染顺序一致**的扁平序列
 * （项目顺序 → 项目内 worktree 顺序 → worktree 内会话顺序）。
 *
 * 不能简单用 `sessions[p.id]` 的顺序：侧栏按 worktree 分组渲染
 * （`ProjectCard` → `sessionsForWorktree`），主 worktree 还会把「孤儿」
 * 会话追加到末尾。多 worktree 的项目下两者顺序不同，按 sessions 数组走
 * 会让 Alt+↑/↓ 跳过视觉相邻行（2026-12-13 审核）。
 *
 * `worktrees` 尚未加载时退回项目内会话顺序，至少保证可循环。
 */
export function orderedSessionIds(
  projects: Project[],
  worktrees: Record<string, Workspace[] | undefined>,
  sessions: Record<string, Session[] | undefined>,
): string[] {
  return projects.flatMap((p) => {
    const projectSessions = sessions[p.id] ?? []
    const wtList = worktrees[p.id] ?? []
    if (wtList.length === 0) return projectSessions.map((s) => s.id)
    return wtList.flatMap((wt) =>
      sessionsForWorktree(projectSessions, wtList, wt.path).map((s) => s.id),
    )
  })
}

/** Session cycling order for the mobile status-bar swipe and Alt+↑/↓.
 *  The caller flattens sessions in sidebar display order
 *  (`orderedSessionIds`); this function only owns the wrap-around arithmetic. */
export function nextSessionId(
  orderedIds: string[],
  activeId: string | null,
  dir: 'prev' | 'next',
): string | null {
  if (orderedIds.length < 2) return null
  const idx = orderedIds.findIndex((id) => id === activeId)
  if (idx === -1) return dir === 'next' ? orderedIds[0] : orderedIds[orderedIds.length - 1]
  const step = dir === 'next' ? 1 : orderedIds.length - 1
  return orderedIds[(idx + step) % orderedIds.length]
}
