import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAppStore } from '../../stores/appStore'
import { Settings } from './Settings'
import { MOBILE_NAV_HEIGHT, SIDEBAR_BOTTOM_BAR_HEIGHT, MOBILE_STATUS_BAR_RESERVE } from '../constants/popup'
import { useAnchorPopup } from '../../hooks/useAnchorPopup'

/**
 * Desktop popup width: 1/4 of the viewport, floored at `MIN_POPUP_WIDTH_PX`.
 * The floor keeps the content pane wide enough for its widest rows after the
 * tab rail widened to 162px (the three-option button groups need ~234px, and
 * a 25vw popup at 1440px would leave the pane only ~194px).
 *
 * The floor is a *local* px value (not divided by uiZoom): the rail and the
 * content are unzoomed lengths, so a visual-width floor would let the rail eat
 * the pane at high zoom. Mirrors the `max(25vw / zoom, MIN px)` style below —
 * change together.
 */
const POPUP_WIDTH_RATIO = 0.25
const MIN_POPUP_WIDTH_PX = 480

/** Rendered (post-zoom) width, for useAnchorPopup's horizontal clamping. */
function desktopPopupWidth(vw: number, zoomRatio: number): number {
  return Math.round(Math.max(vw * POPUP_WIDTH_RATIO, MIN_POPUP_WIDTH_PX * zoomRatio))
}

export function SettingsPopup() {
  const { t } = useTranslation()
  // Capture current uiZoom on mount so the popup keeps a stable size during
  // slider drag (content behind it previews the change in real time).
  const [localZoom] = useState(() => useAppStore.getState().uiZoom)
  const zoomRatio = localZoom / 100

  // Track viewport width so useAnchorPopup can clamp horizontally to match the
  // popup's actual rendered width (the `max(25vw, MIN_POPUP_WIDTH_PX)` style).
  const [popupWidthPx, setPopupWidthPx] = useState(() =>
    desktopPopupWidth(window.innerWidth, zoomRatio),
  )
  useEffect(() => {
    const onResize = () => setPopupWidthPx(desktopPopupWidth(window.innerWidth, zoomRatio))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [zoomRatio])

  const { ref, pos, isMobile } = useAnchorPopup({
    toggleSelector: '[data-toggle="settings"]',
    topAnchorSelector: '.logo-title-bar',
    width: popupWidthPx,
    onClose: useAppStore((s) => s.toggleSettings),
  })

  // Mobile height constants — computed once so outer & inner stay in sync
  const mobileBottom = MOBILE_NAV_HEIGHT + SIDEBAR_BOTTOM_BAR_HEIGHT
  const mobileTotal = mobileBottom + MOBILE_STATUS_BAR_RESERVE

  return (
    <div
      ref={ref}
      onMouseDown={(e) => e.stopPropagation()}
      className="settings-popup pixel-float"
      style={{
        position: 'fixed',
        display: 'flex',
        flexDirection: 'column',
        zoom: zoomRatio,
        // Mobile: bottom sheet above MobileNav; Desktop: positioned popup
        ...(isMobile
          ? {
              left: 0,
              width: `calc(100vw / ${zoomRatio})`,
              bottom: mobileBottom,
              height: `calc((100dvh - ${mobileTotal}px) / ${zoomRatio})`,
              maxHeight: `calc((100dvh - ${mobileTotal}px) / ${zoomRatio})`,
              borderColor: 'var(--accent)',
              overflow: 'hidden',
            }
          : {
              left: pos.left,
              // Fixed-height desktop popup. Right pane (.settings-content)
              // scrolls if its sections don't fit, so the popup itself stays
              // a stable size across tab switches.
              // maxHeight from useAnchorPopup is a safety cap when the viewport
              // is too short. Dimensions are divided by zoomRatio so the
              // visual (post-zoom) size matches the original intent.
              height: `calc(min(560px, 60vh) / ${zoomRatio})`,
              maxHeight: pos.maxHeight / zoomRatio,
              top: pos.top,
              bottom: pos.bottom,
              overflow: 'hidden',
            }),
        width: isMobile
          ? undefined
          : `max(${(POPUP_WIDTH_RATIO * 100) / zoomRatio}vw, ${MIN_POPUP_WIDTH_PX}px)`,
        zIndex: 50,
        background: 'var(--bg-elevated)',
        borderRadius: 2,
        WebkitOverflowScrolling: 'touch',
        animation: 'settings-slide-in 150ms ease-out',
      }}
    >
      <div className="panel-title-bar">
        <span>◆</span>
        <span>{t('settings.title')}</span>
      </div>
      <Settings />
    </div>
  )
}
