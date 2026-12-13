import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useGlobalShortcuts, isInputSurface } from './useGlobalShortcuts'
import { useAppStore } from '../stores/appStore'

/** 无 @testing-library/react（项目惯例），手动挂一个小 harness 让 hook 生效。 */
function Harness({
  onToggleHelp,
  helpOpen = false,
  blocked = false,
}: {
  onToggleHelp: () => void
  helpOpen?: boolean
  blocked?: boolean
}) {
  useGlobalShortcuts({ onToggleHelp, helpOpen, blocked })
  return null
}

let container: HTMLDivElement
let root: Root

function press(init: KeyboardEventInit, target: Element = document.body) {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  act(() => {
    target.dispatchEvent(e)
  })
  return e
}

describe('useGlobalShortcuts', () => {
  beforeEach(() => {
    localStorage.clear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    useAppStore.setState({
      activeSessionId: null,
      activeExternalSession: null,
      projects: [],
      sessions: {},
      worktrees: {},
      workspaceSessionMemory: {},
      isMobile: false,
    })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    localStorage.clear()
  })

  it('toggles the sidebar on Ctrl+B', () => {
    const toggle = vi.fn()
    useAppStore.setState({ toggleSidebarCollapsed: toggle })
    act(() => root.render(<Harness onToggleHelp={() => {}} />))

    const e = press({ key: 'b', ctrlKey: true })
    expect(toggle).toHaveBeenCalledTimes(1)
    expect(e.defaultPrevented).toBe(true)
  })

  it('toggles the right panel on Ctrl+`', () => {
    const toggle = vi.fn()
    useAppStore.setState({ toggleFileManagerCollapsed: toggle })
    act(() => root.render(<Harness onToggleHelp={() => {}} />))

    press({ key: '`', code: 'Backquote', ctrlKey: true })
    expect(toggle).toHaveBeenCalledTimes(1)
  })

  it('cycles to the next / previous session with Alt+ArrowDown / Alt+ArrowUp', () => {
    useAppStore.setState({
      projects: [{ id: 'p1' } as never],
      sessions: { p1: [{ id: 'a' }, { id: 'b' }] as never },
      activeSessionId: 'a',
    })
    act(() => root.render(<Harness onToggleHelp={() => {}} />))

    press({ key: 'ArrowDown', altKey: true })
    expect(useAppStore.getState().activeSessionId).toBe('b')

    press({ key: 'ArrowUp', altKey: true })
    expect(useAppStore.getState().activeSessionId).toBe('a')
  })

  it('ignores Alt+Arrow while focus is in a text input', () => {
    useAppStore.setState({
      projects: [{ id: 'p1' } as never],
      sessions: { p1: [{ id: 'a' }, { id: 'b' }] as never },
      activeSessionId: 'a',
    })
    act(() => root.render(<Harness onToggleHelp={() => {}} />))

    const input = document.createElement('input')
    document.body.appendChild(input)
    press({ key: 'ArrowDown', altKey: true }, input)
    expect(useAppStore.getState().activeSessionId).toBe('a')
    input.remove()
  })

  it('never steals keys while the terminal owns focus (Ctrl+B is the tmux prefix)', () => {
    const toggle = vi.fn()
    useAppStore.setState({ toggleSidebarCollapsed: toggle })
    act(() => root.render(<Harness onToggleHelp={() => {}} />))

    const xterm = document.createElement('div')
    xterm.className = 'xterm'
    const helper = document.createElement('textarea')
    xterm.appendChild(helper)
    document.body.appendChild(xterm)

    press({ key: 'b', ctrlKey: true }, helper)
    expect(toggle).not.toHaveBeenCalled()
    xterm.remove()
  })

  it('toggles the help overlay on ? and lets a second ? close it', () => {
    const onToggleHelp = vi.fn()
    act(() => root.render(<Harness onToggleHelp={onToggleHelp} />))
    press({ key: '?' })
    expect(onToggleHelp).toHaveBeenCalledTimes(1)

    // 帮助自身开着（helpOpen=true）时仍要能按 ? 关闭
    act(() => root.render(<Harness onToggleHelp={onToggleHelp} helpOpen />))
    press({ key: '?' })
    expect(onToggleHelp).toHaveBeenCalledTimes(2)
  })

  it('does not stack the help overlay on top of a Modal', () => {
    const onToggleHelp = vi.fn()
    act(() => root.render(<Harness onToggleHelp={onToggleHelp} />))
    const modal = document.createElement('div')
    modal.setAttribute('data-modal-root', '')
    document.body.appendChild(modal)
    press({ key: '?' })
    expect(onToggleHelp).not.toHaveBeenCalled()
    modal.remove()
  })

  it('does not stack the help overlay on top of an anchored panel', () => {
    // 设置 / tmux 速查 / Agent 历史不是 Modal，靠 Layout 的 blocked 传进来。
    const onToggleHelp = vi.fn()
    act(() => root.render(<Harness onToggleHelp={onToggleHelp} blocked />))
    press({ key: '?' })
    expect(onToggleHelp).not.toHaveBeenCalled()
  })

  it('ignores auto-repeat and IME-composing keydowns', () => {
    const toggle = vi.fn()
    useAppStore.setState({ toggleSidebarCollapsed: toggle })
    act(() => root.render(<Harness onToggleHelp={() => {}} />))
    press({ key: 'b', ctrlKey: true, repeat: true })
    press({ key: 'b', ctrlKey: true, isComposing: true })
    expect(toggle).not.toHaveBeenCalled()
  })
})

describe('isInputSurface', () => {
  it('treats terminals, inputs and contenteditable as input surfaces', () => {
    const xterm = document.createElement('div')
    xterm.className = 'xterm'
    const termChild = document.createElement('span')
    xterm.appendChild(termChild)
    expect(isInputSurface(termChild)).toBe(true)

    expect(isInputSurface(document.createElement('input'))).toBe(true)
    expect(isInputSurface(document.createElement('textarea'))).toBe(true)

    const editable = document.createElement('div')
    editable.contentEditable = 'true'
    // jsdom 不实现 isContentEditable，手动打补丁模拟浏览器行为。
    Object.defineProperty(editable, 'isContentEditable', { value: true })
    expect(isInputSurface(editable)).toBe(true)

    expect(isInputSurface(document.createElement('div'))).toBe(false)
    expect(isInputSurface(null)).toBe(false)
  })
})
