import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ChatView } from './ChatView'
import { useAppStore } from '../../stores/appStore'
import {
  userMsg,
  assistantMsg,
  setupChatViewStores,
  resetChatViewStores,
  seedChatMessages,
  chatScrollEl,
  mockScrollMetrics,
  fireScroll,
} from './ChatView.testUtils'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  setupChatViewStores()
  useAppStore.setState({ isMobile: false, promptNavMode: 'rail' })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  resetChatViewStores()
  useAppStore.setState({ isMobile: false })
  vi.restoreAllMocks()
})

function renderView() {
  act(() => root.render(<ChatView />))
}

function seedThreePrompts() {
  seedChatMessages([
    userMsg('u1', 'first prompt'),
    assistantMsg('a1', 'answer one'),
    userMsg('u2', 'second prompt'),
    assistantMsg('a2', 'answer two'),
    userMsg('u3', 'third prompt'),
    assistantMsg('a3', 'answer three'),
  ])
}

function rect(top: number, height: number, width = 100): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    bottom: top + height,
    left: 0,
    right: width,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect
}

const rail = () => container.querySelector<HTMLElement>('.chat-prompt-rail')
const handle = () => container.querySelector<HTMLButtonElement>('.chat-prompt-handle')
const card = () => container.querySelector<HTMLButtonElement>('.chat-last-prompt-card')

describe('ChatView prompt navigation', () => {
  it('renders the desktop rail in rail mode and reserves its gutter', () => {
    seedThreePrompts()
    renderView()

    expect(rail()).toBeTruthy()
    expect(container.querySelectorAll('.chat-prompt-tab')).toHaveLength(3)
    expect(handle()).toBeNull()
    expect(card()).toBeNull()
    // 消息列右缘让出 44px，书签栏绝对定位在预留带内。
    expect(chatScrollEl(container).style.paddingRight).toBe('44px')
  })

  it('keeps the back-to-bottom button inside the message column when the rail is shown', () => {
    seedThreePrompts()
    renderView()

    // 离底（scrollTop 0 / 视口 600 / 内容 2000）才渲染「回到底部」按钮。
    mockScrollMetrics(chatScrollEl(container), { scrollTop: 0, clientHeight: 600, scrollHeight: 2000 })
    act(() => fireScroll(container))

    const btn = container.querySelector<HTMLElement>('.chat-jump-bottom')
    expect(btn).toBeTruthy()
    // 右缘让出书签栏 44px，按钮在剩余消息列内居中；jsdom 下滚动条槽为 0。
    expect(btn!.style.right).toBe('44px')
  })

  it('jumps from a rail tab and flashes the target bubble', () => {
    seedThreePrompts()
    renderView()

    const tabs = container.querySelectorAll<HTMLButtonElement>('.chat-prompt-tab')
    act(() => tabs[0].click())
    expect(container.querySelector('[data-chat-msg-id="u1"] .chat-msg-flash')).toBeTruthy()
  })

  it('converts physical rect distances to layout scrollTop under CSS zoom', () => {
    seedThreePrompts()
    renderView()

    const scroll = chatScrollEl(container)
    mockScrollMetrics(scroll, { scrollTop: 50, clientHeight: 600, scrollHeight: 2000 })
    // CSS zoom 200%：offsetWidth 是布局值 100，rect.width 是物理值 200。
    Object.defineProperty(scroll, 'offsetWidth', { configurable: true, get: () => 100 })
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(rect(100, 600, 200))
    vi.spyOn(
      container.querySelector<HTMLElement>('[data-chat-msg-id="u1"]')!,
      'getBoundingClientRect',
    ).mockReturnValue(rect(300, 40))

    act(() => container.querySelectorAll<HTMLButtonElement>('.chat-prompt-tab')[0].click())

    // 50 + (300 - 100) / 2 - 12 = 138（布局 px），而不是按物理差值滚 188。
    expect(scroll.scrollTop).toBe(138)
  })

  it('renders the compact handle on mobile and jumps from its list', () => {
    useAppStore.setState({ isMobile: true })
    seedThreePrompts()
    renderView()

    expect(handle()).toBeTruthy()
    expect(rail()).toBeNull()
    expect(card()).toBeNull()
    expect(chatScrollEl(container).style.paddingRight).toBe('0px')

    act(() => handle()!.click())
    const rows = container.querySelectorAll<HTMLButtonElement>('.chat-prompt-row')
    expect(rows).toHaveLength(3)
    act(() => rows[1].click())
    expect(container.querySelector('[data-chat-msg-id="u2"] .chat-msg-flash')).toBeTruthy()
    expect(container.querySelector('.chat-prompt-menu')).toBeNull()
  })

  it('keeps the top card in card mode and renders no nav rail', () => {
    useAppStore.setState({ promptNavMode: 'card' })
    seedThreePrompts()
    renderView()

    expect(card()).toBeTruthy()
    expect(rail()).toBeNull()
    expect(handle()).toBeNull()
  })

  it('renders neither affordance in off mode', () => {
    useAppStore.setState({ promptNavMode: 'off' })
    seedThreePrompts()
    renderView()

    expect(rail()).toBeNull()
    expect(handle()).toBeNull()
    expect(card()).toBeNull()
  })

  it('does not render navigation for a single delivered prompt', () => {
    seedChatMessages([userMsg('u1', 'only prompt'), assistantMsg('a1', 'answer')])
    renderView()

    expect(rail()).toBeNull()
    expect(handle()).toBeNull()
  })
})
