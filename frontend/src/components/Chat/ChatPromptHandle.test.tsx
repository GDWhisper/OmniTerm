import { describe, it, expect, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import '../../i18n'
import { ChatPromptHandle } from './ChatPromptHandle'
import type { PromptNavItem } from './usePromptNav'

const ITEMS: PromptNavItem[] = [
  { id: 'u1', index: 1, preview: 'first prompt', createdAt: Date.UTC(2026, 0, 1, 10, 0) },
  { id: 'u2', index: 2, preview: 'second prompt', createdAt: Date.UTC(2026, 0, 1, 10, 5) },
  { id: 'u3', index: 3, preview: 'third prompt', createdAt: Date.UTC(2026, 0, 1, 10, 9) },
]

let container: HTMLDivElement | null = null
let root: Root | null = null

function render(props?: Partial<Parameters<typeof ChatPromptHandle>[0]>) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  const onJump = props?.onJump ?? vi.fn()
  act(() =>
    root!.render(
      <ChatPromptHandle
        items={ITEMS}
        activeId="u2"
        hiddenCount={0}
        onJump={onJump}
        {...props}
      />,
    ),
  )
  return { onJump }
}

const handle = () => container!.querySelector<HTMLButtonElement>('.chat-prompt-handle')!
const menu = () => container!.querySelector<HTMLElement>('.chat-prompt-menu')
const rows = () => Array.from(container!.querySelectorAll<HTMLButtonElement>('.chat-prompt-row'))

afterEach(() => {
  if (root) act(() => root!.unmount())
  container?.remove()
  root = null
  container = null
  vi.restoreAllMocks()
})

describe('ChatPromptHandle', () => {
  it('shows the prompt count and expands into the list on click', () => {
    render()
    expect(handle().textContent).toContain('3')
    expect(handle().getAttribute('aria-expanded')).toBe('false')
    expect(menu()).toBeNull()

    act(() => handle().click())
    expect(handle().getAttribute('aria-expanded')).toBe('true')
    expect(menu()).toBeTruthy()
    expect(rows()).toHaveLength(3)
    expect(rows()[1].className).toContain('active')
    expect(rows()[1].getAttribute('aria-current')).toBe('location')
    expect(rows()[1].textContent).toContain('second prompt')
  })

  it('falls back to the first row when the active prompt is not listed', () => {
    render({ activeId: 'gone' })
    act(() => handle().click())
    expect(document.activeElement).toBe(rows()[0])
    expect(rows().some((row) => row.getAttribute('aria-current'))).toBe(false)
  })

  it('jumps to a prompt and closes the list', () => {
    const { onJump } = render()
    act(() => handle().click())
    act(() => rows()[2].click())
    expect(onJump).toHaveBeenCalledWith('u3')
    expect(menu()).toBeNull()
  })

  it('closes on Escape and on backdrop click', () => {
    render()
    act(() => handle().click())
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(menu()).toBeNull()

    act(() => handle().click())
    act(() => container!.querySelector<HTMLElement>('.chat-prompt-backdrop')!.click())
    expect(menu()).toBeNull()
  })

  it('keeps the backdrop click-only so mousedown cannot click through', () => {
    render()
    act(() => handle().click())
    const backdrop = container!.querySelector<HTMLElement>('.chat-prompt-backdrop')!

    // 文档级 mousedown 捕获会把遮罩当成「外部」提前卸载；现在的守卫要排除它。
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(menu()).toBeTruthy()

    act(() => backdrop.click())
    expect(menu()).toBeNull()
  })

  it('renders the truncation note when earlier prompts are hidden', () => {
    render({ hiddenCount: 7 })
    act(() => handle().click())
    expect(container!.querySelector('.chat-prompt-menu-truncated')?.textContent).toContain('50')
  })
})
