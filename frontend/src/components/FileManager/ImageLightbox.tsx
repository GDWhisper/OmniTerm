import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Lightbox from 'yet-another-react-lightbox'
import type { ZoomRef } from 'yet-another-react-lightbox'
import Zoom from 'yet-another-react-lightbox/plugins/zoom'
import 'yet-another-react-lightbox/styles.css'
import {
  LIGHTBOX_FADE_MS,
  LIGHTBOX_MAX_PIXEL_RATIO,
  LIGHTBOX_MAX_ZOOM,
  LIGHTBOX_MIN_ZOOM,
  LIGHTBOX_WHEEL_ZOOM_FACTOR,
} from './filePreviewShared'

interface ImageLightboxProps {
  /** 图片 URL（已含 cache-bust 版本号，外部变更后随 FilePreview 一起更新） */
  src: string
  /** 文件名：用作 img alt 与浮层的无障碍标签 */
  alt: string
  onClose: () => void
}

/** 「适配屏幕」的缩放档位：1 = 整张图恰好铺满视口（复位目标） */
const FIT_ZOOM = 1

/**
 * 抽屉图片预览的居中大图浮层。
 *
 * 缩放交互（滚轮锚点缩放、拖拽平移、双击、pinch）全部由
 * yet-another-react-lightbox 的 zoom 插件承担，本组件只做接线 + 像素风主题
 * （主题变量在 index.css 的 `.fm-lightbox`）。不手搓的三条硬理由：
 *
 * 1. 库默认 portal 到 `document.body`，天然躲开移动端 300% strip 的
 *    `transform`/`will-change` 会把 `position: fixed` 锚到 strip 而非视口的坑
 *    （同款坑见 `Modal.tsx` 的 portal 注释）。
 * 2. 库用原生非 passive 的 wheel 监听并自行 preventDefault；React 把 `onWheel`
 *    注册为 passive，自己接 `preventDefault()` 无效，滚轮会连带滚动下层抽屉。
 * 3. 自带 `role="dialog" aria-modal`、Esc 关闭、遮罩点击关闭与焦点还原。
 */
export function ImageLightbox({ src, alt, onClose }: ImageLightboxProps) {
  const { t } = useTranslation()
  const closeLabel = t('preview.closeFullSize')
  const resetLabel = t('preview.resetZoom')
  // 当前缩放档位：唯一用途是复位按钮的禁用态（已在 fit 且无平移时无可复位）
  const [zoom, setZoom] = useState(FIT_ZOOM)
  const zoomRef = useRef<ZoomRef>(null)

  return (
    <Lightbox
      open
      close={onClose}
      slides={[{ src, alt }]}
      plugins={[Zoom]}
      // 1 = 适配屏幕（contain），下限可缩小到 0.25 用于整体观察；
      // scrollToZoom 让滚轮直接缩放，不必按住 Ctrl（库默认 false）；
      // maxZoomPixelRatio 见 filePreviewShared 的常量化说明（库默认 1 会让小图无法放大）。
      zoom={{
        ref: zoomRef,
        scrollToZoom: true,
        minZoom: LIGHTBOX_MIN_ZOOM,
        maxZoom: LIGHTBOX_MAX_ZOOM,
        maxZoomPixelRatio: LIGHTBOX_MAX_PIXEL_RATIO,
        wheelZoomDistanceFactor: LIGHTBOX_WHEEL_ZOOM_FACTOR,
      }}
      // 缩放/平移会改变 zoom 换回组件 state，只驱动复位按钮的可用性
      on={{ zoom: ({ zoom: next }) => setZoom(next) }}
      controller={{ closeOnBackdropClick: true }}
      carousel={{ padding: 0, spacing: 0, imageFit: 'contain' }}
      animation={{ fade: LIGHTBOX_FADE_MS, swipe: 0 }}
      labels={{ Lightbox: alt, Close: closeLabel, Slide: alt }}
      className="fm-lightbox"
      toolbar={{
        buttons: [
          <button
            key="reset"
            type="button"
            className="fm-lightbox__btn fm-lightbox__reset"
            onClick={() => zoomRef.current?.changeZoom(FIT_ZOOM)}
            disabled={zoom === FIT_ZOOM}
            aria-label={resetLabel}
            title={resetLabel}
          >
            FIT
          </button>,
          'close',
        ],
      }}
      render={{
        // 库默认的 ✕ 是 32px 圆润 svg + 投影，与像素硬角不一致；
        // 换成抽屉/弹窗同款方框按钮（样式见 index.css）。
        buttonClose: () => (
          <button
            type="button"
            className="fm-lightbox__btn fm-lightbox__close"
            onClick={onClose}
            aria-label={closeLabel}
            title={closeLabel}
          >
            ✕
          </button>
        ),
      }}
    />
  )
}
