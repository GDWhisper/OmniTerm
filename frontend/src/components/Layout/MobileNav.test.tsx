import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { I18nextProvider } from 'react-i18next'
import i18n from '../../i18n'
import { MobileNav } from './MobileNav'
import { useAppStore } from '../../stores/appStore'

let container: HTMLDivElement
let root: Root

function setFullscreenSupported(supported: boolean) {
  Object.defineProperty(document, 'fullscreenEnabled', {
    configurable: true,
    value: supported,
  })
}

function renderNav() {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root.render(
      <I18nextProvider i18n={i18n}>
        <MobileNav />
      </I18nextProvider>,
    )
  })
}

describe('MobileNav', () => {
  beforeEach(() => {
    localStorage.clear()
    useAppStore.setState({
      activeTab: 'terminal',
      activeSessionId: null,
      sessions: {},
      archivedSessions: [],
      immersiveMode: false,
    })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    localStorage.clear()
    delete (document as unknown as Record<string, unknown>).fullscreenEnabled
  })

  it('renders three tabs and marks the active one', () => {
    renderNav()
    const tabs = container.querySelectorAll('[role="tab"]')
    expect(tabs.length).toBe(3)
    expect(tabs[0].getAttribute('aria-selected')).toBe('false')
    expect(tabs[1].getAttribute('aria-selected')).toBe('true')
    expect(tabs[2].getAttribute('aria-selected')).toBe('false')
  })

  it('labels the middle tab as chat when the active session is ACP', () => {
    useAppStore.setState({
      activeSessionId: 's1',
      sessions: { p1: [{ id: 's1', runtime_kind: 'acp' }] as never },
    })
    renderNav()
    const tabs = container.querySelectorAll('[role="tab"]')
    expect(tabs[1].getAttribute('aria-label')).toBe(i18n.t('mobile.chat'))
  })

  it('labels the middle tab as chat for an archived ACP session', () => {
    // 归档会话不在 sessions 切片里，必须与 SessionView 同口径兜底。
    useAppStore.setState({
      activeSessionId: 'a1',
      sessions: {},
      archivedSessions: [{ id: 'a1', runtime_kind: 'acp' }] as never,
    })
    renderNav()
    const tabs = container.querySelectorAll('[role="tab"]')
    expect(tabs[1].getAttribute('aria-label')).toBe(i18n.t('mobile.chat'))
  })

  it('connects tabs and panels with aria-controls / tabpanel ids', () => {
    renderNav()
    const tabs = container.querySelectorAll('[role="tab"]')
    expect(tabs[0].getAttribute('aria-controls')).toBe('pane-sessions')
    expect(tabs[1].getAttribute('aria-controls')).toBe('pane-terminal')
    expect(tabs[2].getAttribute('aria-controls')).toBe('pane-files')
  })

  it('keeps the terminal label for tmux sessions', () => {
    useAppStore.setState({
      activeSessionId: 's1',
      sessions: { p1: [{ id: 's1', runtime_kind: 'tmux' }] as never },
    })
    renderNav()
    const tabs = container.querySelectorAll('[role="tab"]')
    expect(tabs[1].getAttribute('aria-label')).toBe(i18n.t('mobile.terminal'))
  })

  it('hides the immersive toggle when Fullscreen API is unavailable', () => {
    setFullscreenSupported(false)
    renderNav()
    expect(container.querySelector('.mobile-nav-immersive')).toBeNull()
  })

  it('toggles immersive mode from the right-side button', () => {
    setFullscreenSupported(true)
    renderNav()
    const btn = container.querySelector<HTMLButtonElement>('.mobile-nav-immersive')
    expect(btn).not.toBeNull()
    expect(btn!.getAttribute('aria-pressed')).toBe('false')
    expect(btn!.getAttribute('aria-label')).toBe(i18n.t('mobile.immersiveMode'))
    const enterIcon = btn!.innerHTML

    act(() => btn!.click())
    expect(useAppStore.getState().immersiveMode).toBe(true)
    expect(btn!.getAttribute('aria-pressed')).toBe('true')
    expect(btn!.className).toContain('is-active')
    expect(btn!.innerHTML).not.toBe(enterIcon)

    act(() => btn!.click())
    expect(useAppStore.getState().immersiveMode).toBe(false)
    expect(btn!.getAttribute('aria-pressed')).toBe('false')
    expect(btn!.className).not.toContain('is-active')
    expect(btn!.innerHTML).toBe(enterIcon)
  })

  it('renders the active icon state when immersive mode is already on', () => {
    setFullscreenSupported(true)
    useAppStore.setState({ immersiveMode: true })
    renderNav()
    const btn = container.querySelector<HTMLButtonElement>('.mobile-nav-immersive')
    expect(btn!.getAttribute('aria-pressed')).toBe('true')
    expect(btn!.className).toContain('is-active')
  })
})
