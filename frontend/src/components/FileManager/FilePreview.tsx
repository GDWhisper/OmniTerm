import { useState, useEffect, lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'
import { READER_FONT } from '../../utils/fonts'
import { FILE_REFRESH_DEBOUNCE_MS as REFRESH_DEBOUNCE_MS, buildFileDownloadUrl } from './filePreviewShared'

/** 大图浮层按需加载：内部引入 yet-another-react-lightbox 与其 styles.css，
 *  独立 chunk 不进首屏（用户不点开大图就不下载）。 */
const ImageLightbox = lazy(() => import('./ImageLightbox').then((m) => ({ default: m.ImageLightbox })))

interface FilePreviewProps {
  /** Absolute file path (used to construct download URL) */
  filePath: string
  /** Session ID for API calls (session mode) */
  sessionId?: string
  /** Workspace ID for API calls (workspace mode) */
  workspaceId?: string
  /** Project ID — required with workspaceId */
  projectId?: string | null
  /** File name for display */
  fileName: string
  /** SSE file change event for auto-refresh */
  fileChangeEvent: { kind: string; path: string } | null
}

/**
 * Image preview component for the file drawer.
 * Displays images fetched via the download API endpoint.
 */
export function FilePreview({ filePath, sessionId, workspaceId, projectId, fileName, fileChangeEvent }: FilePreviewProps) {
  const { t } = useTranslation()
  const [error, setError] = useState(false)
  // Cache-bust version: incremented on external file change → browser bypasses cache
  const [version, setVersion] = useState(0)
  // 居中大图浮层（点击图片打开；Esc/遮罩/✕ 关闭由 ImageLightbox 负责）
  const [lightboxOpen, setLightboxOpen] = useState(false)

  // Auto-refresh on SSE file change events (debounced)
  useEffect(() => {
    if (!fileChangeEvent) return
    if (fileChangeEvent.kind === 'delete') return
    // rename 事件的路径切换由 FileDrawer 统一处理（onPathChange 跟随新路径），
    // 这里只负责内容变更（modify）刷新，避免用旧路径重新请求触发 404
    if (fileChangeEvent.kind === 'rename') return
    // Match by basename (SSE event path is relative, filePath is absolute)
    const eventName = fileChangeEvent.path.split('/').pop()
    if (eventName !== fileName) return

    const timer = setTimeout(() => {
      setVersion((v) => v + 1)
      setError(false)
    }, REFRESH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [fileChangeEvent, fileName])

  // Build the image URL using the existing download endpoint
  const imageUrl = buildFileDownloadUrl(filePath, { sessionId, workspaceId, projectId }, version)

  if (error) {
    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100%',
          gap: 12,
          color: 'var(--text-faint)',
          fontSize: 13,
          fontFamily: READER_FONT,
        }}
      >
        <div className="panel-title-bar">
          <span>◆</span>
          <span>preview</span>
        </div>
        <svg width="32" height="32" viewBox="0 0 16 16" fill="none" stroke="var(--text-dim)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2" y="2" width="12" height="12" rx="1" />
          <circle cx="6" cy="6" r="1.5" />
          <path d="M14 10l-3-3-5 5" />
        </svg>
        <span>{t('preview.loadFailed')}</span>
        <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>{fileName}</span>
        <a
          href={imageUrl}
          download={fileName}
          style={{
            marginTop: 4,
            padding: '4px 12px',
            borderWidth: '1px',
            borderStyle: 'solid',
            borderColor: 'var(--border-strong)',
            borderRadius: 0,
            color: 'var(--accent)',
            fontSize: 12,
            textDecoration: 'none',
            transition: 'all 0.15s ease',
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.borderColor = 'var(--accent)'
            e.currentTarget.style.background = 'var(--accent-10)'
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.borderColor = 'var(--border-strong)'
            e.currentTarget.style.background = 'transparent'
          }}
        >
          {t('preview.download')}
        </a>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="panel-title-bar">
        <span>◆</span>
        <span>preview</span>
      </div>
      <div className="native-scrollbar" style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, overflow: 'auto', minHeight: 0 }}>
        <button
          type="button"
          className="fm-preview-image-btn"
          onClick={() => setLightboxOpen(true)}
          aria-label={t('preview.openFullSize')}
          title={t('preview.openFullSize')}
        >
          <img
            key={`${fileName}-${version}`}
            src={imageUrl}
            alt={fileName}
            onError={() => setError(true)}
            style={{
              maxWidth: '100%',
              maxHeight: '100%',
              objectFit: 'contain',
              borderRadius: 0,
            }}
          />
        </button>
      </div>
      {lightboxOpen && (
        <Suspense fallback={null}>
          <ImageLightbox src={imageUrl} alt={fileName} onClose={() => setLightboxOpen(false)} />
        </Suspense>
      )}
    </div>
  )
}
