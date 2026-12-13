import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { ContextMenu } from './ContextMenu'
import {
  MENU_ITEM_HEIGHT,
  MENU_MIN_WIDTH,
  MENU_PADDING,
  MENU_VIEWPORT_MARGIN,
  clampMenuPosition,
} from './contextMenuGeometry'

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

function renderMenu(point: { x: number; y: number } | null, run = vi.fn(), onClose = vi.fn()) {
  act(() => {
    root.render(
      <ContextMenu
        point={point}
        onClose={onClose}
        items={[{ id: 'copy', label: 'Copy SHA', run }]}
      />,
    )
  })
  return { run, onClose }
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('ContextMenu', () => {
  it('runs the action and closes on item click', () => {
    const { run, onClose } = renderMenu({ x: 40, y: 40 })
    const item = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent === 'Copy SHA',
    )
    expect(item).toBeTruthy()
    act(() => item!.click())
    expect(run).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes on Escape', () => {
    const { onClose } = renderMenu({ x: 40, y: 40 })
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('clamps the menu inside the viewport', () => {
    renderMenu({ x: window.innerWidth - 4, y: window.innerHeight - 4 })
    const menu = document.body.querySelector('.pixel-float') as HTMLElement
    expect(parseInt(menu.style.left, 10)).toBe(window.innerWidth - MENU_MIN_WIDTH - MENU_VIEWPORT_MARGIN)
    // 1 项：高度 = 1 × 40 + 8 = 48
    expect(parseInt(menu.style.top, 10)).toBe(
      window.innerHeight - (MENU_ITEM_HEIGHT + MENU_PADDING) - MENU_VIEWPORT_MARGIN,
    )
  })

  it('renders nothing when the anchor point is null', () => {
    renderMenu(null)
    expect(document.body.querySelector('.pixel-float')).toBeNull()
  })
})

// 纯函数单测：视口显式传入，不依赖 jsdom 窗口尺寸（jsdom 无布局，只能验算法）。
describe('clampMenuPosition', () => {
  const viewport = { minWidth: MENU_MIN_WIDTH, viewportWidth: 800, viewportHeight: 600 }

  it('锚点在视口内时原样返回', () => {
    expect(clampMenuPosition({ x: 100, y: 120 }, 4, viewport)).toEqual({ x: 100, y: 120 })
  })

  it('锚点超出右/下缘时回拉，各边留余量；高度按项数估算', () => {
    const { x, y } = clampMenuPosition({ x: 10_000, y: 10_000 }, 4, viewport)
    expect(x).toBe(viewport.viewportWidth - MENU_MIN_WIDTH - MENU_VIEWPORT_MARGIN)
    expect(y).toBe(
      viewport.viewportHeight - (4 * MENU_ITEM_HEIGHT + MENU_PADDING) - MENU_VIEWPORT_MARGIN,
    )
  })

  it('视口比菜单还窄/矮时停在余量边距上，不出负坐标', () => {
    expect(
      clampMenuPosition({ x: 50, y: 50 }, 4, {
        minWidth: MENU_MIN_WIDTH,
        viewportWidth: 100,
        viewportHeight: 100,
      }),
    ).toEqual({ x: MENU_VIEWPORT_MARGIN, y: MENU_VIEWPORT_MARGIN })
  })

  it('调用方覆盖 minWidth（GitPanel 传 220）时按覆盖值算右缘', () => {
    const { x } = clampMenuPosition({ x: 10_000, y: 10 }, 2, { ...viewport, minWidth: 220 })
    expect(x).toBe(viewport.viewportWidth - 220 - MENU_VIEWPORT_MARGIN)
  })
})
