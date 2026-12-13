import { GAP } from '../constants/popup'

/**
 * 桌面设置弹窗宽度的单一真源（U03 引入，2026-12-13 审核修正）。
 *
 * 常规宽度下先取 `max(25vw, 480 本地 px)`：
 * - 下限 480（本地 px，不除 uiZoom）：导航列 178px 之后，内容区的三段式按钮组
 *   仍需 ~234px；25vw 在 1440 下只剩 ~184px。
 * 再用上限 `视口宽 - 2×GAP`（视觉 px）夹取：480 本地 px 在 uiZoom 200% 下会
 * 变成 960 视觉 px，窄桌面窗口（769–975px）会被推出视口。**视口更窄时上限
 * 覆盖下限**（弹窗优先不出视口，内容区改为横向滚动）。
 *
 * 视觉宽度 = 本地宽度 × zoomRatio，故上限对应的本地宽度是
 * `(vw - 2*GAP) / zoomRatio`。CSS 版本见 `desktopPopupWidthCss`——两处必须
 * 逐项等价，单测同时钉住。
 */
export const POPUP_WIDTH_RATIO = 0.25
export const MIN_POPUP_WIDTH_PX = 480

/** 视觉宽度（post-zoom），供 useAnchorPopup 做横向 clamp。 */
export function desktopPopupWidth(vw: number, zoomRatio: number): number {
  const uncapped = Math.max(vw * POPUP_WIDTH_RATIO, MIN_POPUP_WIDTH_PX * zoomRatio)
  return Math.round(Math.max(0, Math.min(vw - 2 * GAP, uncapped)))
}

/** CSS 本地宽度表达式（zoom 容器内），与 `desktopPopupWidth` 视觉等价。 */
export function desktopPopupWidthCss(zoomRatio: number): string {
  return `min(max(${(POPUP_WIDTH_RATIO * 100) / zoomRatio}vw, ${MIN_POPUP_WIDTH_PX}px), calc((100vw - ${2 * GAP}px) / ${zoomRatio}))`
}
