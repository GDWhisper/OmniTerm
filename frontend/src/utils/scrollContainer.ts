/** 向上找目标最近的纵向滚动容器（overflow-y auto/scroll/overlay）。
 *  返回 null 表示目标不在可滚动容器内。 */
export function findScrollContainer(el: EventTarget | null): HTMLElement | null {
  let node = el instanceof Element ? (el as HTMLElement) : null
  while (node) {
    const cs = window.getComputedStyle(node)
    if (/(auto|scroll|overlay)/.test(cs.overflowY)) return node
    node = node.parentElement
  }
  return null
}
