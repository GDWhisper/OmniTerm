import { useEffect, useRef } from 'react'
import { useAppStore } from '../stores/appStore'
import { nextSessionId, orderedSessionIds } from '../utils/sessionNav'

interface GlobalShortcutOptions {
  /** 「?」的开关：帮助浮层自身可见时，再按一次应关闭它。 */
  onToggleHelp: () => void
  /** 其它浮层（设置 / tmux 帮助 / Agent 历史）打开时，不让「?」再叠一层。 */
  blocked: boolean
}

/**
 * 是否落在「会自己消费按键」的输入面上：文本框、可编辑区、终端。
 *
 * 这些位置全局快捷键一律让位，理由不是保守而是必须：
 * - `.xterm` 里 Ctrl+B 是 tmux 的 prefix，Alt+方向在 readline 里也有语义，
 *   抢走会直接破坏用户正在输入的命令或 tmux 操作；
 * - 聊天输入框（textarea）里回归浏览器/输入法自身的行为更可预期。
 */
export function isInputSurface(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null
  if (!el) return false
  if (el.closest('.xterm')) return true
  const tag = el.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return el instanceof HTMLElement && el.isContentEditable === true
}

/**
 * 应用级快捷键（U13）。挂载一次、事件里读 store，避免闭包持有旧的项目/
 * 会话列表。列表：
 * - Ctrl/Cmd+B         开关侧栏（收起为窄条）
 * - Ctrl/Cmd+`         开关右侧面板（文件/GIT）
 * - Alt+↑ / Alt+↓      上一个 / 下一个会话（顺序与侧栏、移动端滑动一致）
 * - ?                  打开快捷键帮助（再由 ? 或 Esc 关闭）
 * - Ctrl/Cmd+F         会话内搜索由 useChatShortcuts 负责，不在此重复
 */
export function useGlobalShortcuts({ onToggleHelp, blocked }: GlobalShortcutOptions) {
  const toggleRef = useRef(onToggleHelp)
  toggleRef.current = onToggleHelp
  const blockedRef = useRef(blocked)
  blockedRef.current = blocked

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isInputSurface(e.target)) return

      if (e.ctrlKey || e.metaKey) {
        if (e.shiftKey || e.altKey) return
        const key = e.key.toLowerCase()
        if (key === 'b') {
          e.preventDefault()
          useAppStore.getState().toggleSidebarCollapsed()
          return
        }
        if (e.code === 'Backquote') {
          e.preventDefault()
          useAppStore.getState().toggleFileManagerCollapsed()
        }
        return
      }

      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const s = useAppStore.getState()
        // 外部 tmux 会话不在 DB 顺序里（与移动端滑动同一约定）。
        if (s.activeExternalSession) return
        const nextId = nextSessionId(
          orderedSessionIds(s.projects, s.sessions),
          s.activeSessionId,
          e.key === 'ArrowDown' ? 'next' : 'prev',
        )
        if (!nextId) return
        e.preventDefault()
        s.activateSession(nextId)
        return
      }

      if ((e.key === '?' || e.key === '？') && !blockedRef.current) {
        e.preventDefault()
        toggleRef.current()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])
}
