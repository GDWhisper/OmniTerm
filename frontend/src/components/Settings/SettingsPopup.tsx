import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAppStore } from '../../stores/appStore'
import { Settings } from './Settings'
import { MOBILE_NAV_HEIGHT, SIDEBAR_BOTTOM_BAR_HEIGHT, MOBILE_STATUS_BAR_RESERVE } from '../constants/popup'
import { useAnchorPopup } from '../../hooks/useAnchorPopup'
import { desktopPopupWidth, desktopPopupWidthCss } from './settingsPopupGeometry'

export function SettingsPopup() {
  const { t } = useTranslation()
  // Capture current uiZoom on mount so the popup keeps a stable size during
  // slider drag (content behind it previews the change in real time).
  const [localZoom] = useState(() => useAppStore.getState().uiZoom)
  const zoomRatio = localZoom / 100

  // Track viewport width so useAnchorPopup can clamp horizontally to match the
  // popup's actual rendered width. The geometry module owns both the visual
  // width and its CSS twin — see desktopPopupWidthCss.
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
        // Mobile: bottom sheet above MobileNav; Desktop: positioned popup.
        // `pos` is in *visual* pixels (getBoundingClientRect / innerWidth), but
        // the element lives inside a `zoom` container, so every offset is
        // divided by zoomRatio to keep the visual position. Widths are local
        // px lengths (see settingsPopupGeometry), hence not divided.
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
              left: pos.left / zoomRatio,
              // Fixed-height desktop popup. Right pane (.settings-content)
              // scrolls if its sections don't fit, so the popup itself stays
              // a stable size across tab switches. maxHeight from
              // useAnchorPopup is a safety cap when the viewport is too short.
              height: `calc(min(560px, 60vh) / ${zoomRatio})`,
              maxHeight: pos.maxHeight / zoomRatio,
              top: pos.top === undefined ? undefined : pos.top / zoomRatio,
              bottom: pos.bottom === undefined ? undefined : pos.bottom / zoomRatio,
              width: desktopPopupWidthCss(zoomRatio),
              overflow: 'hidden',
            }),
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
