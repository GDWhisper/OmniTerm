import { describe, it, expect, vi, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { I18nextProvider } from 'react-i18next'
import i18n from '../../i18n'
import { FilePreview } from './FilePreview'

/**
 * 图片预览的居中大图浮层接线回归（缺陷场景：agent 生成的截图/设计稿在抽屉里
 * 只能看到缩略尺寸，无法放大看清）。
 *
 * 缩放交互本身由 yet-another-react-lightbox 的 zoom 插件承担（滚轮/拖拽/pinch
 * 在 jsdom 里没有布局可断言，不做假验证），这里只守住三处我们自己的接线：
 * - 缩略图与浮层指向同一个下载 URL（scope 三个参数错一个 URL 就错）
 * - 点缩略图真的打开浮层（lazy chunk 加载完成、portal 到 body）
 * - ✕ / Esc 真的关掉（浮层是自己挂载的，漏关会留在页面上挡住抽屉）
 */

/** 本文件挂载的 root 统一在 afterEach 卸载：lazy 加载的浮层会挂 document.body
 *  的 portal，残留会让后续断言误命中（沿用 FileDrawer.htmlPreview.test.tsx 的
 *  卸载惯例）。 */
let mounted: { root: Root; container: HTMLElement }[] = []

afterEach(() => {
  act(() => {
    for (const m of mounted) m.root.unmount()
  })
  for (const m of mounted) m.container.remove()
  mounted = []
  // 浮层打开时库会给 document.documentElement 挂 .yarl__no_scroll 之类的
  // 滚动锁；卸载后应自行清除，这里清一遍避免跨用例污染
  document.body.innerHTML = ''
})

function renderPreview(fileName = 'shot.png', filePath = '/repo/docs/shot.png') {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(
      <I18nextProvider i18n={i18n}>
        <FilePreview
          filePath={filePath}
          workspaceId="ws-1"
          projectId="proj-1"
          fileName={fileName}
          fileChangeEvent={null}
        />
      </I18nextProvider>,
    )
  })
  mounted.push({ root, container })
  return container
}

const openLabel = () => i18n.t('preview.openFullSize')

function openButton(container: HTMLElement): HTMLButtonElement {
  const btn = container.querySelector<HTMLButtonElement>('.fm-preview-image-btn')
  if (!btn) throw new Error('缩略图按钮未渲染')
  return btn
}

describe('FilePreview image lightbox', () => {
  it('缩略图与浮层使用同一个下载 URL', async () => {
    const container = renderPreview()
    const thumbSrc = container.querySelector('img')?.getAttribute('src')
    expect(thumbSrc).toContain('/api/v1/files/download')
    expect(thumbSrc).toContain(encodeURIComponent('/repo/docs/shot.png'))

    const btn = openButton(container)
    expect(btn.getAttribute('aria-label')).toBe(openLabel())

    await act(async () => {
      btn.click()
    })
    await vi.waitFor(() => {
      expect(document.querySelector('.yarl__portal')).not.toBeNull()
    })

    const lightboxImg = document.querySelector('.yarl__portal img')
    expect(lightboxImg?.getAttribute('src')).toBe(thumbSrc)
    expect(lightboxImg?.getAttribute('alt')).toBe('shot.png')
    expect(document.querySelector('.yarl__portal[role="dialog"]')).not.toBeNull()

    // 复位按钮：刚打开即处于 fit，无平移可复位 → 禁用；
    // 缩放后的启用态靠真实浏览器验证（jsdom 没有布局，缩放无从断言）
    const reset = document.querySelector<HTMLButtonElement>('.fm-lightbox__reset')
    expect(reset).not.toBeNull()
    expect(reset?.getAttribute('aria-label')).toBe(i18n.t('preview.resetZoom'))
    expect(reset?.disabled).toBe(true)
  })

  it('点 ✕ 关闭浮层', async () => {
    const container = renderPreview()
    await act(async () => {
      openButton(container).click()
    })
    await vi.waitFor(() => {
      expect(document.querySelector('.fm-lightbox__close')).not.toBeNull()
    })

    const close = document.querySelector<HTMLButtonElement>('.fm-lightbox__close')
    await act(async () => {
      close?.click()
    })
    expect(document.querySelector('.yarl__portal')).toBeNull()
  })

  it('Esc 关闭浮层', async () => {
    const container = renderPreview()
    await act(async () => {
      openButton(container).click()
    })
    await vi.waitFor(() => {
      expect(document.querySelector('.yarl__portal')).not.toBeNull()
    })

    await act(async () => {
      // 库的 Esc 走容器 div 的 React onKeyDown（不是 window 监听），
      // 所以事件必须从容器内部发出
      const containerEl = document.querySelector('.yarl__container')
      if (!containerEl) throw new Error('浮层容器未渲染')
      containerEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    // 库的 Esc 走 ACTION_CLOSE → 淡出动画结束后才卸载 portal，
    // 故这里等到退出完成（我们的 ✕ 按钮则是直接调 onClose，故上一个用例即时生效）
    await vi.waitFor(
      () => {
        expect(document.querySelector('.yarl__portal')).toBeNull()
      },
      { timeout: 2000 },
    )
  })
})
