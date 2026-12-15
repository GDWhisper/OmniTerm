import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ChatView } from './ChatView'
import { setupChatViewStores, resetChatViewStores, SESSION_ID } from './ChatView.testUtils'
import { useAppStore } from '../../stores/appStore'
import i18n from '../../i18n'

// 标题栏会话名（U10）：侧栏收起 / 滚走后仍能确认当前操作的是哪个会话。
// 长名由 CSS 截断（max-width + ellipsis），完整名字留在 title 属性里。
// 名称必须走 sessionDisplayName 单一真源：未手写名的会话没有 `name`，
// 直接读 `name` 会让标题栏空白（2026-12-13 审核发现的 major）。

let container: HTMLDivElement
let root: Root

const baseSession = {
  id: SESSION_ID,
  project_id: 'p1',
  workspace_path: '/tmp/ws',
  runtime_kind: 'acp' as const,
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  setupChatViewStores()
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  resetChatViewStores()
})

describe('ChatView title bar session name', () => {
  it('shows the active session name with the full text in title', () => {
    act(() => root.render(<ChatView />))
    const name = container.querySelector<HTMLElement>('.title-bar-session-name')
    expect(name).toBeTruthy()
    expect(name!.textContent).toBe('demo-session')
    expect(name!.getAttribute('title')).toBe('demo-session')
  })

  it('replaces the CHAT decoration with the session name', () => {
    act(() => root.render(<ChatView />))
    const bar = container.querySelector<HTMLElement>('.panel-title-bar')!
    expect(bar.firstElementChild?.textContent).toBe('demo-session')
    expect(bar.textContent).not.toContain('◆')
    const spans = Array.from(bar.querySelectorAll('span')).map((el) => el.textContent)
    expect(spans).not.toContain('chat')
  })

  it('keeps the CHAT decoration when there is no active session', () => {
    useAppStore.setState({ activeSessionId: null, sessions: {} })
    act(() => root.render(<ChatView />))
    const bar = container.querySelector<HTMLElement>('.panel-title-bar')!
    expect(bar.textContent).toContain('◆')
    expect(bar.textContent).toContain('chat')
    expect(bar.querySelector('.title-bar-session-name')).toBeNull()
  })

  it('falls back to agent_title when the session has no user-written name', () => {
    useAppStore.setState({
      sessions: { p1: [{ ...baseSession, agent_title: 'Agent Title' } as never] },
    })
    act(() => root.render(<ChatView />))
    const name = container.querySelector<HTMLElement>('.title-bar-session-name')
    expect(name).toBeTruthy()
    expect(name!.textContent).toBe('Agent Title')
  })

  it('shows the unnamed fallback instead of an empty name slot', () => {
    useAppStore.setState({ sessions: { p1: [{ ...baseSession } as never] } })
    act(() => root.render(<ChatView />))
    const name = container.querySelector<HTMLElement>('.title-bar-session-name')
    expect(name).toBeTruthy()
    expect(name!.textContent).toBe(i18n.t('sidebar.unnamed'))
  })
})
