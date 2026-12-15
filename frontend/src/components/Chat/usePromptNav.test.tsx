import { describe, it, expect, afterEach, vi } from 'vitest'
import { act, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ChatMessage } from '../../stores/chatStore'
import {
  MAX_PROMPT_NAV_ITEMS,
  MAX_PROMPT_PREVIEW_CHARS,
  usePromptNav,
} from './usePromptNav'

function userMsg(id: string, text: string, extra?: Partial<ChatMessage>): ChatMessage {
  return { id, role: 'user', text, blocks: [], createdAt: Date.UTC(2026, 0, 1), ...extra }
}

function assistantMsg(id: string, text: string): ChatMessage {
  return { id, role: 'assistant', text, blocks: [], createdAt: Date.UTC(2026, 0, 1) }
}

function Probe({ messages, enabled = true }: { messages: ChatMessage[]; enabled?: boolean }) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const { items, activeId, hiddenCount, measure } = usePromptNav({
    messages,
    scrollRef,
    enabled,
    attachmentLabel: '[attachment]',
  })
  return (
    <div ref={scrollRef} data-scroll>
      {messages.map((m) => (
        <div key={m.id} data-chat-msg-id={m.id}>
          {m.text}
        </div>
      ))}
      <div
        data-result
        data-items={items.map((item) => item.id).join(',')}
        data-previews={items.map((item) => item.preview).join('|')}
        data-active={activeId ?? ''}
        data-hidden={hiddenCount}
      />
      <button data-measure onClick={measure}>
        measure
      </button>
    </div>
  )
}

function rect(top: number, height = 40) {
  return {
    x: 0,
    y: top,
    top,
    bottom: top + height,
    left: 0,
    right: 100,
    width: 100,
    height,
    toJSON: () => ({}),
  } as DOMRect
}

let container: HTMLDivElement | null = null
let root: Root | null = null

function render(messages: ChatMessage[], enabled = true) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(<Probe messages={messages} enabled={enabled} />))
}

function rerender(messages: ChatMessage[], enabled = true) {
  act(() => root!.render(<Probe messages={messages} enabled={enabled} />))
}

function result() {
  return container!.querySelector<HTMLElement>('[data-result]')!
}

afterEach(() => {
  if (root) act(() => root!.unmount())
  container?.remove()
  root = null
  container = null
  vi.restoreAllMocks()
})

describe('usePromptNav', () => {
  it('lists delivered user messages only and collapses whitespace in previews', () => {
    render([
      userMsg('u1', '  hello \n\n world  '),
      assistantMsg('a1', 'answer'),
      userMsg('u2', 'lost', { undelivered: true }),
      userMsg('u3', ''),
    ])

    expect(result().dataset.items).toBe('u1,u3')
    expect(result().dataset.previews).toBe('hello world|[attachment]')
  })

  it('caps the preview length so huge prompts stay out of the DOM', () => {
    render([userMsg('u1', 'x'.repeat(5000))])

    const preview = result().dataset.previews!
    expect(preview).toHaveLength(MAX_PROMPT_PREVIEW_CHARS)
    expect(preview.endsWith('…')).toBe(true)
  })

  it('never leaves a lone surrogate when truncating emoji previews', () => {
    render([userMsg('u1', `a${'😀'.repeat(300)}`)])

    const preview = result().dataset.previews!
    expect(Array.from(preview)).toHaveLength(MAX_PROMPT_PREVIEW_CHARS)
    expect(preview.endsWith('…')).toBe(true)
    // 去掉成对代理后不应再残留任何代理码元（孤立高/低代理会渲染成 �）。
    const unpaired = preview.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')
    expect(/[\uD800-\uDFFF]/.test(unpaired)).toBe(false)
  })

  it('caps the bookmark list at 50 and reports how many earlier prompts are hidden', () => {
    const messages = Array.from({ length: MAX_PROMPT_NAV_ITEMS + 5 }, (_, i) =>
      userMsg(`u${i + 1}`, `prompt ${i + 1}`),
    )
    render(messages)

    expect(result().dataset.items!.split(',')).toHaveLength(MAX_PROMPT_NAV_ITEMS)
    expect(result().dataset.items!.split(',')[0]).toBe('u6')
    expect(result().dataset.hidden).toBe('5')
  })

  it('measures the active prompt against the 35% reading line', () => {
    render([
      userMsg('u1', 'one'),
      assistantMsg('a1', 'answer'),
      userMsg('u2', 'two'),
      assistantMsg('a2', 'answer'),
      userMsg('u3', 'three'),
    ])

    const scroll = container!.querySelector<HTMLElement>('[data-scroll]')!
    Object.defineProperty(scroll, 'clientHeight', { configurable: true, get: () => 600 })
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(rect(0, 600))

    const row = (id: string) =>
      container!.querySelector<HTMLElement>(`[data-chat-msg-id="${id}"]`)!
    vi.spyOn(row('u1'), 'getBoundingClientRect').mockReturnValue(rect(10))
    vi.spyOn(row('u2'), 'getBoundingClientRect').mockReturnValue(rect(300))
    vi.spyOn(row('u3'), 'getBoundingClientRect').mockReturnValue(rect(500))

    const measure = () => act(() => container!.querySelector<HTMLElement>('[data-measure]')!.click())

    // 35% of 600 = 210：u1 在线上、u2 在线下 → 当前是 u1。
    measure()
    expect(result().dataset.active).toBe('u1')

    // u2 进入读数线以内 → 当前切到 u2。
    vi.spyOn(row('u2'), 'getBoundingClientRect').mockReturnValue(rect(100))
    measure()
    expect(result().dataset.active).toBe('u2')

    // 全部滚到线上方 → 当前是最后一条。
    vi.spyOn(row('u1'), 'getBoundingClientRect').mockReturnValue(rect(-400))
    vi.spyOn(row('u2'), 'getBoundingClientRect').mockReturnValue(rect(-200))
    vi.spyOn(row('u3'), 'getBoundingClientRect').mockReturnValue(rect(100))
    measure()
    expect(result().dataset.active).toBe('u3')

    // 全部在读数线下方（还没滚到第一条提问）→ 仍指向第一条，避免无高亮。
    vi.spyOn(row('u1'), 'getBoundingClientRect').mockReturnValue(rect(300))
    vi.spyOn(row('u2'), 'getBoundingClientRect').mockReturnValue(rect(400))
    vi.spyOn(row('u3'), 'getBoundingClientRect').mockReturnValue(rect(500))
    measure()
    expect(result().dataset.active).toBe('u1')
  })

  it('skips all derivation when the feature is disabled', () => {
    render([userMsg('u1', 'one'), userMsg('u2', 'two')], false)
    expect(result().dataset.items).toBe('')
    expect(result().dataset.previews).toBe('')
    expect(result().dataset.active).toBe('')
  })

  it('clears items and active when switching to disabled at runtime', () => {
    const messages = [userMsg('u1', 'one'), userMsg('u2', 'two')]
    render(messages)
    expect(result().dataset.items).toBe('u1,u2')

    const scroll = container!.querySelector<HTMLElement>('[data-scroll]')!
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(rect(0, 600))
    vi.spyOn(
      container!.querySelector<HTMLElement>('[data-chat-msg-id="u1"]')!,
      'getBoundingClientRect',
    ).mockReturnValue(rect(10))
    act(() => container!.querySelector<HTMLElement>('[data-measure]')!.click())
    expect(result().dataset.active).toBe('u2')

    rerender(messages, false)
    expect(result().dataset.items).toBe('')
    expect(result().dataset.active).toBe('')
  })
})
