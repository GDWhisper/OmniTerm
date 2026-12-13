/**
 * 上下文菜单的几何常量与视口 clamp（`ContextMenu` 与测试共用的唯一真源）。
 *
 * 单独成文件而非与组件同处：组件文件只导出组件（react-refresh 规则），
 * 而测试需要直接断言 clamp 算法——验证「菜单不会溢出视口」只能验算法，
 * jsdom 没有布局，读 `.pixel-float` 的实际尺寸永远是 0。
 */

/** Menu width floor in px; also drives the horizontal viewport clamp. */
export const MENU_MIN_WIDTH = 160

/**
 * Per-item height estimate for the vertical clamp（条目 padding 9px×2 + 13px 行高，
 * 另留余量）。**故意取上界**：实际条目约 36px，估高只会把菜单夹得更靠上，不会裁切。
 * 菜单条目尺寸若改（ui-style-guide §6.3），同步复核本值。
 */
export const MENU_ITEM_HEIGHT = 40

export const MENU_PADDING = 8

/** 菜单与视口边缘的最小间距（四条边一致）。 */
export const MENU_VIEWPORT_MARGIN = 4

/**
 * 锚点为偏好位置：右/下缘超出视口时回拉，并保证不会小过边缘间距
 * （视口比菜单还窄时停在 margin 上，不出负坐标）。
 *
 * `minWidth` 必传：菜单宽度可能被调用方覆盖（如 GitPanel 传 220），默认值只
 * 在调用方一处（`MENU_MIN_WIDTH`），避免两处各写一份回落。
 */
export function clampMenuPosition(
  point: { x: number; y: number },
  itemCount: number,
  opts: { minWidth: number; viewportWidth?: number; viewportHeight?: number },
): { x: number; y: number } {
  const { minWidth } = opts
  const viewportWidth = opts.viewportWidth ?? window.innerWidth
  const viewportHeight = opts.viewportHeight ?? window.innerHeight
  const menuHeight = itemCount * MENU_ITEM_HEIGHT + MENU_PADDING

  return {
    x: Math.max(
      MENU_VIEWPORT_MARGIN,
      Math.min(point.x, viewportWidth - minWidth - MENU_VIEWPORT_MARGIN),
    ),
    y: Math.max(
      MENU_VIEWPORT_MARGIN,
      Math.min(point.y, viewportHeight - menuHeight - MENU_VIEWPORT_MARGIN),
    ),
  }
}
