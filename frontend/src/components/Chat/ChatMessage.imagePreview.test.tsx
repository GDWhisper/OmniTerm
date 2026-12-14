import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ChatMessageView } from './ChatMessage'
import type { ChatMessage } from '../../stores/chatStore'
import '../../i18n'

// 已发送图片：气泡缩略图可点击 → Modal 大图预览。live 消息的原图仍在
// `data`（`thumb` 只是索引缩略图）；历史行按 D3 只有缩略图，预览即缩略图。

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function renderMessage(role: ChatMessage['role'], blocks: ChatMessage['blocks']) {
  const message: ChatMessage = {
    id: 'm1',
    role,
    text: '',
    blocks,
    createdAt: Date.now(),
  }
  act(() => {
    root.render(<ChatMessageView message={message} />)
  })
}

function renderImages(images: ChatMessage['blocks']) {
  renderMessage('user', images)
}

/** 预览图片在 Modal portal 里（document.body 末尾），与气泡内的缩略图区分开。 */
function previewImg(): HTMLImageElement | null {
  const modal = document.body.querySelector('.pixel-float')
  return modal?.querySelector<HTMLImageElement>('img') ?? null
}

describe('ChatMessageView image preview', () => {
  it('shows the thumbnail in the bubble and the original in the preview modal', () => {
    renderImages([
      {
        type: 'image',
        mimeType: 'image/png',
        data: 'ORIGINAL',
        thumb: { mimeType: 'image/jpeg', data: 'THUMB' },
      },
    ])

    const bubbleImg = container.querySelector<HTMLImageElement>('[data-chat-body] img')
    expect(bubbleImg?.getAttribute('src')).toBe('data:image/jpeg;base64,THUMB')

    const trigger = container.querySelector<HTMLButtonElement>('[data-chat-body] button')
    expect(trigger).toBeTruthy()
    act(() => trigger!.click())

    expect(previewImg()?.getAttribute('src')).toBe('data:image/png;base64,ORIGINAL')
  })

  it('previews the stored thumbnail for historical messages (no original)', () => {
    renderImages([{ type: 'image', mimeType: 'image/jpeg', data: 'HISTORY_THUMB' }])

    act(() => container.querySelector<HTMLButtonElement>('[data-chat-body] button')!.click())

    expect(previewImg()?.getAttribute('src')).toBe('data:image/jpeg;base64,HISTORY_THUMB')
  })

  it('closes the preview on Escape', () => {
    renderImages([{ type: 'image', mimeType: 'image/png', data: 'ORIGINAL' }])
    act(() => container.querySelector<HTMLButtonElement>('[data-chat-body] button')!.click())
    expect(previewImg()).toBeTruthy()

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(previewImg()).toBeNull()
  })

  it('renders an assistant image block (agent output) with the same preview behavior', () => {
    renderMessage('assistant', [
      { type: 'text', text: 'here is the screenshot' },
      { type: 'image', mimeType: 'image/png', data: 'AGENT_IMG' },
    ])

    const img = container.querySelector<HTMLImageElement>('img')
    expect(img?.getAttribute('src')).toBe('data:image/png;base64,AGENT_IMG')

    act(() => container.querySelector<HTMLButtonElement>('button[aria-label]')!.click())
    expect(previewImg()?.getAttribute('src')).toBe('data:image/png;base64,AGENT_IMG')
  })

  it('keeps an image-only assistant message outside the collapsed process container', () => {
    renderMessage('assistant', [{ type: 'image', mimeType: 'image/png', data: 'ONLY_IMG' }])
    // 没有进程容器（否则图片会被折叠隐藏），也没有 streaming caret。
    expect(container.querySelector('.process-header-btn')).toBeNull()
    expect(container.querySelector<HTMLImageElement>('img')).toBeTruthy()
  })

  it('keeps an image visible when it precedes the final text conclusion', () => {
    renderMessage('assistant', [
      { type: 'image', mimeType: 'image/png', data: 'IMG_FIRST' },
      { type: 'text', text: 'explanation' },
    ])
    // 图片不能被收进折叠容器（折叠态下只剩一行「已工作」）。
    expect(container.querySelector('.process-header-btn')).toBeNull()
    expect(container.querySelector<HTMLImageElement>('img')).toBeTruthy()
  })

  it('renders the over-limit placeholder with its own message', () => {
    renderMessage('assistant', [
      { type: 'image', mimeType: 'image/png', data: '', omitted: true, omittedReason: 'limit' },
    ])
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toMatch(/Too many images|数量超出限制/)
  })

  it('shows how many images were merged into the over-limit placeholder', () => {
    renderMessage('assistant', [
      {
        type: 'image',
        mimeType: 'image/png',
        data: '',
        omitted: true,
        omittedReason: 'limit',
        omittedCount: 12,
      },
    ])
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toMatch(/12/)
  })

  it('renders the persisted-over-budget placeholder instead of a broken image', () => {
    renderMessage('assistant', [
      { type: 'image', mimeType: 'image/png', data: '', omitted: true },
    ])
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('[data-chat-body]')).toBeTruthy()
    // 文案随测试环境的界面语言（en/zh 两份 locale 都有该 key）。
    expect(container.textContent).toMatch(/Image not saved|图片过大/)
  })
})
