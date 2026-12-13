/**
 * hover 浮层锚定几何。
 *
 * 界面缩放（Layout 的 CSS `zoom`）下存在两套长度：
 * - `offsetWidth` / `clientWidth` 是**未缩放**的布局值；
 * - `getBoundingClientRect()` 是**缩放后**的物理值。
 *
 * 混用会让「容器可见区右缘」按缩放比偏小——实测 150% 缩放下动作条浮层被
 * 向左推了 100+px（2026-11-03 用户报告 tooltip 漂移）。故比较统一用物理坐标，
 * 写回 absolute 浮层的 `left` 时再除以实际缩放比。
 */

export interface FloatBounds {
  left: number
  top: number
  right: number
  bottom: number
}

/** 元素的实际渲染缩放比（祖先 CSS zoom / transform scale 的乘积）。
 *  `offsetWidth` 是未缩放布局尺寸，`rect.width` 是物理尺寸，比值即缩放因子。 */
export function renderScale(el: HTMLElement): number {
  const layoutWidth = el.offsetWidth
  return layoutWidth > 0 ? el.getBoundingClientRect().width / layoutWidth : 1
}

/** 滚动容器的可见区（物理坐标，已扣掉边框与滚动条槽位）；null → 视口。 */
export function visibleBounds(container: HTMLElement | null): FloatBounds {
  if (!container) {
    return { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
  }
  const rect = container.getBoundingClientRect()
  const scale = renderScale(container)
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right - (container.offsetWidth - container.clientWidth) * scale,
    bottom: rect.bottom - (container.offsetHeight - container.clientHeight) * scale,
  }
}
