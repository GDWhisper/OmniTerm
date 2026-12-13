import { useEffect, useState } from 'react'
import { useAppStore } from '../stores/appStore'

/**
 * 桌面指针能力判定：主输入设备**可 hover 且是精细指针**（鼠标 / 触控板）。
 *
 * 文件表据此二选一：桌面把操作列变成「行内悬浮」（零宽 sticky 单元格 + hover
 * 显形，名称列拿回全部宽度）；触屏（无 hover）保留常驻操作列——触屏没有 hover，
 * 悬浮方案在触屏上等于不可达。
 *
 * 混合设备按**主指针**判定：Surface / iPad 接着鼠标或触控板时主指针是鼠标 →
 * 走桌面分支（此时触屏仍有长按菜单兜底）；主指针是触摸 → 走触屏分支。
 *
 * 与 CSS 侧保持同一判据：样式挂在 `.fm-actions-overlay` 类上（由本 hook 决定），
 * 不再用 `@media` 各判一次——两处判据漂移会让「列宽算式」与「实际渲染」错位。
 */
export function useHoverCapable(): boolean {
  const query = '(hover: hover) and (pointer: fine)'
  const [capable, setCapable] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(query).matches
      : false,
  )
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia(query)
    const handler = (e: MediaQueryListEvent | MediaQueryList) => setCapable(e.matches)
    handler(mq)
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }, [])
  return capable
}

export function useMobileDetection() {
  const setIsMobile = useAppStore((s) => s.setIsMobile)

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 768px)')
    const handler = (e: MediaQueryListEvent | MediaQueryList) => {
      setIsMobile(e.matches)
    }

    handler(mq)
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }, [setIsMobile])
}

export function useKeyboardHeight() {
  const [vvHeight, setVvHeight] = useState(window.visualViewport?.height ?? window.innerHeight)
  const [vvOffsetTop, setVvOffsetTop] = useState(window.visualViewport?.offsetTop ?? 0)
  // Layout-viewport height at mount, before any soft keyboard. Keyboard-open
  // detection compares the *current* vvHeight against this instead of the
  // innerHeight − vvHeight gap: with `interactive-widget: resizes-content`
  // (Android Chrome 108+) the keyboard shrinks the layout viewport itself,
  // so innerHeight === vvHeight and the old gap heuristic collapses to 0.
  const [initialInnerHeight] = useState(() => window.innerHeight)

  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return

    const update = () => {
      setVvHeight(vv.height)
      // With the keyboard open the browser pans the *visual* viewport to
      // reveal the focused input (xterm pins its hidden textarea to the
      // cursor row, behind the keyboard in tmux mode). That pan is not a
      // window scroll — scrollTo can't undo it — so the layout must follow
      // offsetTop to stay aligned with the visible region.
      //
      // Clamp: the pan can never exceed the keyboard region, i.e.
      // offsetTop + vv.height ≤ layout viewport height. Some browsers (or
      // keyboard-dismissal sequences, e.g. session switch while typing)
      // leave a stale offsetTop after vv.height already recovered — the
      // layout would then translate below the viewport and clip the bottom
      // bar. Clamping to the recoverable bound snaps it back.
      const maxOffset = Math.max(0, window.innerHeight - vv.height)
      setVvOffsetTop(Math.min(vv.offsetTop, maxOffset))
      // Mobile keyboards make the browser scroll the (unscrollable) document
      // to reveal the focused input; the offset survives keyboard dismissal
      // and leaves the fixed-height layout clipped at the bottom. The layout
      // already tracks vv.height, so any window scroll is pure residue.
      if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0)
    }

    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    window.addEventListener('resize', update)
    update()

    // Some WebViews / older Chrome builds do not fire visualViewport
    // resize/scroll events while the soft keyboard animates (observed on a
    // device where interactive-widget is unsupported: the event fired once
    // mid-animation and never again), leaving vvHeight stuck at a stale
    // value and the layout too short — a blank gap appears between the
    // bottom bar and the IME. Poll at a low rate as a backstop; skip the
    // re-render when the value has not actually moved.
    const poll = window.setInterval(() => {
      const maxOffset = Math.max(0, window.innerHeight - vv.height)
      const offsetTop = Math.min(vv.offsetTop, maxOffset)
      setVvHeight((prev) => (Math.abs(prev - vv.height) > 2 ? vv.height : prev))
      setVvOffsetTop((prev) => (Math.abs(prev - offsetTop) > 2 ? offsetTop : prev))
      if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0)
    }, 500)

    return () => {
      vv.removeEventListener('resize', update)
      vv.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
      window.clearInterval(poll)
    }
  }, [])

  return { vvHeight, vvOffsetTop, initialInnerHeight }
}

export function useIsLandscape() {
  const [landscape, setLandscape] = useState(
    () => window.matchMedia('(orientation: landscape)').matches,
  )

  useEffect(() => {
    const mq = window.matchMedia('(orientation: landscape)')
    const handler = (e: MediaQueryListEvent | MediaQueryList) => setLandscape(e.matches)
    handler(mq)
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }, [])

  return landscape
}
