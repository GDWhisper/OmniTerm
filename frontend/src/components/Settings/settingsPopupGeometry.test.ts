import { describe, it, expect } from 'vitest'
import { desktopPopupWidth, desktopPopupWidthCss, MIN_POPUP_WIDTH_PX } from './settingsPopupGeometry'
import { GAP } from '../constants/popup'

/**
 * 宽度上限回归（2026-12-13 审核）：480 本地 px 在 uiZoom 200% 下是 960 视觉 px，
 * 窄桌面窗口（769–975px）会被推出视口。宽度必须同时满足「≥480 本地」与
 * 「≤ 视口 − 2×GAP（视觉）」。
 */
describe('desktopPopupWidth', () => {
  it('keeps the 480px local floor at 100% zoom', () => {
    expect(desktopPopupWidth(1440, 1)).toBe(480)
    expect(desktopPopupWidth(1920, 1)).toBe(480)
  })

  it('scales the floor with uiZoom (480 local px)', () => {
    expect(desktopPopupWidth(1440, 1.5)).toBe(720)
    expect(desktopPopupWidth(1440, 2)).toBe(960)
    expect(desktopPopupWidth(1920, 1.5)).toBe(720)
    expect(desktopPopupWidth(1920, 2)).toBe(960)
  })

  it('caps the visual width at viewport minus both gaps', () => {
    // 800px 窗口 + 200%：未夹取会是 960px，必须收到 800-16=784
    expect(desktopPopupWidth(800, 2)).toBeLessThanOrEqual(800 - 2 * GAP)
    expect(desktopPopupWidth(800, 2)).toBe(800 - 2 * GAP)
    expect(desktopPopupWidth(900, 2)).toBe(900 - 2 * GAP)
    expect(desktopPopupWidth(700, 2)).toBe(700 - 2 * GAP)
  })

  it('never returns less than the viewport-derived width on tiny windows', () => {
    expect(desktopPopupWidth(390, 1)).toBe(390 - 2 * GAP)
  })
})

describe('desktopPopupWidthCss', () => {
  it('mirrors the visual width formula for the zoom container', () => {
    const css = desktopPopupWidthCss(1)
    expect(css).toContain(`max(25vw, ${MIN_POPUP_WIDTH_PX}px)`)
    expect(css).toContain(`calc((100vw - ${2 * GAP}px) / 1)`)
    expect(css.startsWith('min(')).toBe(true)
  })

  it('divides the viewport-derived cap by zoom, not the local floor', () => {
    const css = desktopPopupWidthCss(2)
    expect(css).toContain(`${MIN_POPUP_WIDTH_PX}px`)
    expect(css).toContain(`/ 2)`)
    expect(css).not.toContain(`max(25vw`)
  })
})
