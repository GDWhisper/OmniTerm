import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ChatView } from './ChatView'
import { setupChatViewStores, resetChatViewStores } from './ChatView.testUtils'

// 标题栏会话名（U10）：侧栏收起 / 滚走后仍能确认当前操作的是哪个会话。
// 长名由 CSS 截断（max-width + ellipsis），完整名字留在 title 属性里。

let container: HTMLDivElement
let root: Root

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
})
