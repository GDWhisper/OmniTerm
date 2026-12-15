import { describe, it, expect, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import '../../i18n'
import { ChatPromptRail } from './ChatPromptRail'
import type { PromptNavItem } from './usePromptNav'

const ITEMS: PromptNavItem[] = [
  { id: 'u1', index: 1, preview: 'first prompt', createdAt: Date.UTC(2026, 0, 1, 10, 0) },
  { id: 'u2', index: 2, preview: 'second prompt', createdAt: Date.UTC(2026, 0, 1, 10, 5) },
  { id: 'u3', index: 3, preview: 'third prompt', createdAt: Date.UTC(2026, 0, 1, 10, 9) },
]

let container: HTMLDivElement | null = null
let root: Root | null = null

function render(props?: Partial<Parameters<typeof ChatPromptRail>[0]>) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  const onJump = props?.onJump ?? vi.fn()
  act(() =>
    root!.render(
      <ChatPromptRail
        items={ITEMS}
        activeId="u2"
        hiddenCount={0}
        onJump={onJump}
        rightOffset={0}
        {...props}
      />,
    ),
  )
  return { onJump }
}

function rerender(items: PromptNavItem[]) {
  act(() =>
    root!.render(
      <ChatPromptRail
        items={items}
        activeId="u2"
        hiddenCount={0}
        onJump={vi.fn()}
        rightOffset={0}
      />,
    ),
  )
}

function tab(index: number) {
  return container!.querySelectorAll<HTMLButtonElement>('.chat-prompt-tab')[index]
}

afterEach(() => {
  if (root) act(() => root!.unmount())
  container?.remove()
  root = null
  container = null
  vi.restoreAllMocks()
})

describe('ChatPromptRail', () => {
  it('renders one tab per item and marks the active one', () => {
    render()
    expect(container!.querySelectorAll('.chat-prompt-tab')).toHaveLength(3)
    expect(tab(0).textContent).toContain('01')
    expect(tab(2).getAttribute('aria-current')).toBeNull()
    expect(tab(1).getAttribute('aria-current')).toBe('location')
    expect(tab(1).className).toContain('active')
  })

  it('jumps on click', () => {
    const { onJump } = render()
    act(() => tab(2).click())
    expect(onJump).toHaveBeenCalledWith('u3')
  })

  it('shows the preview on keyboard focus and hides it on blur', () => {
    render()
    expect(container!.querySelector('.chat-prompt-preview')).toBeNull()

    act(() => tab(0).focus())
    expect(container!.querySelector('.chat-prompt-preview')?.textContent).toContain('first prompt')

    act(() => tab(0).blur())
    expect(container!.querySelector('.chat-prompt-preview')).toBeNull()
  })

  it('drops a stale preview when its item leaves the list', () => {
    render()
    act(() => tab(0).focus())
    expect(container!.querySelector('.chat-prompt-preview')).toBeTruthy()

    rerender(ITEMS.slice(1))
    expect(container!.querySelector('.chat-prompt-preview')).toBeNull()
  })

  it('marks earlier prompts hidden by the cap with +N', () => {
    render({ hiddenCount: 12 })
    expect(container!.querySelector('.chat-prompt-rail-hidden')?.textContent).toBe('+12')
  })
})
