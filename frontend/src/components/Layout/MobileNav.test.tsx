import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { I18nextProvider } from 'react-i18next'
import i18n from '../../i18n'
import { MobileNav } from './MobileNav'
import { useAppStore } from '../../stores/appStore'

let container: HTMLDivElement
let root: Root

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
    })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    localStorage.clear()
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

  it('keeps the terminal label for tmux sessions', () => {
    useAppStore.setState({
      activeSessionId: 's1',
      sessions: { p1: [{ id: 's1', runtime_kind: 'tmux' }] as never },
    })
    renderNav()
    const tabs = container.querySelectorAll('[role="tab"]')
    expect(tabs[1].getAttribute('aria-label')).toBe(i18n.t('mobile.terminal'))
  })
})
