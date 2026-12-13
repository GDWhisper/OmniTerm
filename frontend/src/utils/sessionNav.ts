import type { Project, Session } from '../api/client'

/** 会话循环顺序的唯一真源：侧栏显示的扁平顺序（项目顺序 × 项目内会话顺序）。
 *  移动端状态栏滑动与桌面 Alt+↑/↓ 共用，避免两处各算一遍、顺序各错一截。 */
export function orderedSessionIds(
  projects: Project[],
  sessions: Record<string, Session[] | undefined>,
): string[] {
  return projects.flatMap((p) => (sessions[p.id] ?? []).map((s) => s.id))
}

/** Session cycling order for the mobile status-bar swipe. The caller
 *  flattens sessions in sidebar display order (projects.flatMap); this
 *  function only owns the wrap-around arithmetic. */
export function nextSessionId(
  orderedIds: string[],
  activeId: string | null,
  dir: 'prev' | 'next',
): string | null {
  if (orderedIds.length < 2) return null
  const idx = orderedIds.findIndex((id) => id === activeId)
  if (idx === -1) return orderedIds[0]
  const step = dir === 'next' ? 1 : orderedIds.length - 1
  return orderedIds[(idx + step) % orderedIds.length]
}
