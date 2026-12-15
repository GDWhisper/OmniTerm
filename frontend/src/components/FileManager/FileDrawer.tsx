import { useState, useEffect, useRef, useMemo, useCallback, lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'
import { api, ApiError } from '../../api/client'
import { useToastStore } from '../../stores/toastStore'
import { DrawerShell } from '../Common/DrawerShell'
const FileEditor = lazy(() => import('./FileEditor').then((m) => ({ default: m.FileEditor })))
import { FilePreview } from './FilePreview'
import { HtmlPreview } from './HtmlPreview'
import { MarkdownPreview } from './MarkdownPreview'
import {
  FILE_REFRESH_DEBOUNCE_MS,
  MAX_MARKDOWN_PREVIEW_LINES,
  countLines,
  isHtmlFile,
  isImageFile,
  isMarkdownFile,
  shouldRenderHtml,
  shouldRenderMarkdown,
} from './filePreviewShared'
import { IconEye, IconEdit, IconX, IconWarning, IconSearch } from './icons'
import { READER_FONT } from '../../utils/fonts'
import { isPathOutsideWorkspace, resolveRenamedPath } from '../../utils/path'
import { isOutsideSkipped, markOutsideSkipped } from '../../utils/fmOutsideSkip'
import type { FileChangeEvent } from '../../hooks/useFileWatcher'
import { ConfirmDialog } from '../Modal/ConfirmDialog'

interface FileDrawerProps {
  /** Absolute path of the file to display */
  filePath: string
  /** Session ID for API calls (session mode) */
  sessionId?: string
  /** Workspace ID for API calls (workspace mode) */
  workspaceId?: string
  /** Project ID — required with workspaceId */
  projectId?: string | null
  /** Workspace root path (listFiles2 workspace_root); undefined in project mode → 视为越界（安全默认，总是确认） */
  workspaceRoot?: string
  /** Called when the drawer should close */
  onClose: () => void
  /** Called when the drawer should display a different path: 外部改名（SSE rename）跟随，或渲染预览里点击文档内链接 */
  onPathChange?: (newPath: string) => void
  /** Current drawer height in px */
  height: number
  /** Called when height changes (drag) */
  onHeightChange: (height: number) => void
  /** Called once on drag release — caller persists the height here */
  onHeightCommit?: (height: number) => void
  /** SSE change events — when the current file changes externally */
  fileChangeEvent: FileChangeEvent | null
  /**
   * 打开时进入的模式。缺省 `'view'`（单击行预览的既有行为）。
   *
   * 这是「打开意图」而非受控 state：用户仍可在抽屉顶栏随时切预览/编辑。
   * 换文件时（filePath 变化）抽屉回到**本次**的打开意图，而不是无条件回
   * view——否则从 A 文件编辑中通过列表点开 B 文件的「编辑」按钮，会被重置
   * 成预览态，丢失那次点击的意图。
   */
  initialMode?: 'view' | 'edit'
}

export function FileDrawer({
  filePath,
  sessionId,
  workspaceId,
  projectId,
  workspaceRoot,
  onClose,
  onPathChange,
  height,
  onHeightChange,
  onHeightCommit,
  fileChangeEvent,
  initialMode = 'view',
}: FileDrawerProps) {
  const { t } = useTranslation()
  const addToast = useToastStore((s) => s.addToast)
  const fileName = filePath.split('/').pop() || filePath

  const [mode, setMode] = useState<'view' | 'edit'>(initialMode)
  // 编辑器内搜索面板开合（受控）：按钮在顶栏，查询串自持在 FileEditor 里
  const [searchOpen, setSearchOpen] = useState(false)
  // 打开意图的最新值：换文件的 effect 里要读它，但不能把它放进依赖数组
  // （那样每次父组件重渲染都会重置模式，用户手切的预览/编辑会被打掉）。
  const initialModeRef = useRef(initialMode)
  initialModeRef.current = initialMode
  // SSE 去抖定时器触发时读最新 mode（闭包值已过期 500ms）
  const modeRef = useRef(mode)
  modeRef.current = mode
  const [content, setContent] = useState('')
  const [editedContent, setEditedContent] = useState('')
  const [modified, setModified] = useState(false)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [externalChange, setExternalChange] = useState(false)
  const [saveMessage, setSaveMessage] = useState<string | null>(null)
  // 越界且未勾选「暂时别提醒」时挂起的保存操作（确认后执行，请求带 allow_escape=true）
  const [pendingSave, setPendingSave] = useState<(() => void) | null>(null)
  // 当保存被越界弹窗挂起时，把「确认后保存完成」信号传回给等待方（handleClose 的 .then(onClose)）
  const pendingSaveResolveRef = useRef<(() => void) | null>(null)

  // 是否越界：与后端 listFiles2 的 is_outside_workspace 语义一致——
  // workspaceRoot 为空（DB 暂未返回 / 会话无 workspace_path / network error）时
  // 视为"无边界信息"不弹确认（与后端 ws_root.is_empty() → false 保持一致），
  // 避免 DB 瞬时错误或 project 模式（FileDrawer 在 fmSource=null 时本不渲染）下误报。
  // 真正的安全防线在后端 fs::sanitize_path 仍会拦截 allowEscape 缺失的越界写。
  const isOutside = workspaceRoot
    ? isPathOutsideWorkspace(filePath, workspaceRoot)
    : false

  // Track if the file content has been loaded at least once
  const loadedRef = useRef(false)

  const isImage = isImageFile(fileName)
  // 文本判定不依赖扩展名白名单：非图片文件一律尝试按文本读取，
  // 后端按内容探测 UTF-8 返回 is_text，非文本时降级为「无法预览」。
  // null = 尚未读取（loading / 错误态），false = 已确认非文本。
  const [isText, setIsText] = useState<boolean | null>(null)
  const isSupported = isImage || isText !== false

  // view 模式按 markdown 渲染，edit 模式恒为源码。超过行数上限时退回源码视图
  // （react-markdown 整篇全量解析、无虚拟滚动，见 MAX_MARKDOWN_PREVIEW_LINES）。
  const isMarkdown = isMarkdownFile(fileName)
  const renderMarkdown = useMemo(
    () => mode === 'view' && shouldRenderMarkdown(fileName, content),
    [mode, fileName, content],
  )
  const markdownTooLarge = isMarkdown && mode === 'view' && !renderMarkdown

  // view 模式按渲染预览 html（sandboxed iframe），edit 模式恒为源码。
  // 超过字节上限时退回源码视图（见 shouldRenderHtml 的 MAX_HTML_PREVIEW_BYTES）。
  const isHtml = isHtmlFile(fileName)
  const renderHtml = useMemo(
    () => mode === 'view' && shouldRenderHtml(fileName, content),
    [mode, fileName, content],
  )
  const htmlTooLarge = isHtml && mode === 'view' && !renderHtml

  // 源码/编辑态（CodeMirror）是否在渲染中：只有它有页内搜索面板——
  // markdown/html 预览是 DOM 文本，浏览器自带查找照常可用；图片无文本。
  const editorVisible = isText === true && !loading && !error && !renderHtml && !renderMarkdown

  // Fetch file content — 非图片文件都尝试按文本读取，是否文本由后端探测
  const fetchContent = useCallback(async () => {
    if (isImage) return
    setLoading(true)
    setError(null)
    try {
      // silent：错误态由本组件统一渲染。404 映射为本地化「文件不存在」文案，
      // 其余错误显示后端 message；不额外弹全局 toast，避免同一错误报两遍。
      const data = await api.readFile2({ session: sessionId, workspaceId, projectId: projectId ?? undefined, path: filePath, silent: true })
      if (!data.is_text) {
        setIsText(false)
        return
      }
      setIsText(true)
      setContent(data.content ?? '')
      setEditedContent(data.content ?? '')
      setModified(false)
      setExternalChange(false)
      loadedRef.current = true
    } catch (err: unknown) {
      // 文件不存在（打开后被删除/改名，或列表项已过期）：后端返回 404 + code=not_found，
      // 前端映射为本地化文案，不把 io::Error 原文直接展示给用户。
      if (err instanceof ApiError && err.status === 404) {
        setError(t('drawer.fileNotFound'))
      } else {
        setError((err instanceof Error ? err.message : String(err)) || t('drawer.loadFailed'))
      }
    } finally {
      setLoading(false)
    }
  }, [sessionId, workspaceId, projectId, filePath, isImage])

  // Initial load / file switch. 回到本次打开意图（见 initialMode 注释），
  // 依赖数组刻意不含 initialMode：那是「重新加载」而不是「切模式」。
  useEffect(() => {
    setIsText(null)
    fetchContent()
    setMode(initialModeRef.current)
    setModified(false)
    setExternalChange(false)
    loadedRef.current = false
    // 换文件 = 编辑器整体重建，旧查询对新文档无意义
    setSearchOpen(false)
  }, [filePath, sessionId, workspaceId, projectId])

  // 编辑器卸载（切到 markdown/html 预览 / 图片 / 加载中 / 出错）时收起搜索面板：
  // 顶栏按钮同步不渲染，不清状态再切回来会对着一个新挂载的编辑器弹空面板。
  useEffect(() => {
    if (!editorVisible) setSearchOpen(false)
  }, [editorVisible])

  // 打开意图变化时同步模式（不重新拉内容、不清编辑状态）。
  // 需要它是因为 FileManager 复用同一组件实例：先点行预览（view）、
  // 再点同一文件的「编辑」按钮时 filePath 没变，上面那个 effect 不会跑，
  // 抽屉会停留在预览态——那次点击的意图就丢了。
  // 用户也能在抽屉顶栏随时手动切模式，这里只在外来意图变化时纠正。
  useEffect(() => {
    setMode(initialMode)
  }, [initialMode])

  // Handle SSE change events for the current file
  useEffect(() => {
    if (!fileChangeEvent) return

    // Check if the event matches the currently open file
    // The event path is relative, filePath is absolute — compare by filename
    const eventFileName = fileChangeEvent.path.split('/').pop()
    if (eventFileName !== fileName) return

    if (fileChangeEvent.kind === 'delete') {
      setError(t('drawer.fileDeletedExternally'))
      return
    }

    // 外部改名（如 tmux 里 mv）：跟随到新路径，避免旧路径 404（图片预览会显示「加载失败」）
    // resolveRenamedPath 通过「绝对路径以 /+相对旧路径 结尾」还原 watch 根并拼出新绝对路径，
    // 覆盖同目录改名与跨目录 move，且避免同名文件被改名时基于 basename 误切路径
    if (fileChangeEvent.kind === 'rename' && fileChangeEvent.newPath) {
      const newPath = resolveRenamedPath(filePath, fileChangeEvent.path, fileChangeEvent.newPath)
      if (newPath) onPathChange?.(newPath)
      return
    }

    // 去抖：agent 连续写同一文件时 SSE 会连发，合并成一次请求 + 一次全量渲染
    // （markdown 预览是整篇重解析，连发代价明显）。图片路径的 500ms 去抖共用同一常量。
    const timer = setTimeout(() => {
      // 模式在定时器里读 ref 而非闭包：500ms 窗口内用户可能已切到 edit，此时静默
      // fetchContent 会连带重置 editedContent 并清掉 modified —— 等于吞掉未保存的编辑。
      if (modeRef.current === 'view') {
        fetchContent()
      } else {
        setExternalChange(true)
      }
    }, FILE_REFRESH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [fileChangeEvent])

  // 实际写文件逻辑（保存与越界确认后共用）
  const runSave = async () => {
    setSaving(true)
    try {
      await api.writeFile2({ session: sessionId, workspaceId, projectId: projectId ?? undefined, path: filePath, content: editedContent, allowEscape: isOutside ? true : undefined })
      setContent(editedContent)
      setModified(false)
      setExternalChange(false)
      setSaveMessage(t('drawer.saved'))
      setTimeout(() => setSaveMessage(null), 2000)
    } catch (err: unknown) {
      addToast('error', (err instanceof Error ? err.message : String(err)) || t('drawer.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  // Save handler：越界且未「暂时别提醒」时挂起并弹确认，否则直接执行
  const handleSave = async (): Promise<void> => {
    if (!modified || saving) return
    if (isOutside && !isOutsideSkipped(workspaceRoot)) {
      setPendingSave(() => runSave)
      await new Promise<void>((resolve) => {
        pendingSaveResolveRef.current = resolve
      })
      return
    }
    await runSave()
  }

  const handleOutsideSaveConfirm = async (checked?: boolean) => {
    if (checked) markOutsideSkipped(workspaceRoot)
    const run = pendingSave
    setPendingSave(null)
    if (run) await run()
    pendingSaveResolveRef.current?.()
    pendingSaveResolveRef.current = null
  }

  // Reload from server (discard edits)
  const handleReload = async () => {
    await fetchContent()
    addToast('success', t('drawer.reloaded'))
  }

  // 编辑模式下外部改动只标记不刷新（见 SSE effect 的 modeRef 分支），回到预览时补刷一次，
  // 否则预览会停在打开文件时的旧内容上。有未保存改动则不刷——fetchContent 会连带重置
  // editedContent 并清掉 modified，等于吞掉用户的编辑。
  const switchToPreview = () => {
    setMode('view')
    if (externalChange && !modified) fetchContent()
  }

  // Close handler with unsaved changes check
  const handleClose = () => {
    if (modified) {
      const result = confirm(t('drawer.unsavedChanges'))
      if (result) {
        handleSave().then(onClose)
        return
      }
      // "Cancel" = don't close, "OK" (on confirm) = discard and close
      // confirm() returns true for OK, false for Cancel
      // We want: Save / Don't Save / Cancel
      // Browser confirm only has OK/Cancel, so:
      // OK = save and close, Cancel = don't close
      // This is a simplification — we'll use OK = discard and close
    }
    onClose()
  }

  // Content change handler
  const handleContentChange = (newContent: string) => {
    setEditedContent(newContent)
    setModified(newContent !== content)
  }

  // 渲染预览里点相对链接 → 切换抽屉到目标文件。
  // 必须保持回调身份恒定：调用方传的是行内箭头函数，身份每次父渲染都变，
  // 而 MarkdownPreview 的 components 依赖它做 memo —— 一变就整篇重新解析。
  // （与 FileEditor 的 onChangeRef 同一惯例）
  const pathChangeRef = useRef(onPathChange)
  pathChangeRef.current = onPathChange
  const openLinkedFile = useCallback((path: string) => pathChangeRef.current?.(path), [])

  // Compute status bar info
  const lineCount = isText === true ? countLines(editedContent) : 0
  const byteSize = isText === true ? new TextEncoder().encode(editedContent).length : 0

  return (
    <DrawerShell height={height} onHeightChange={onHeightChange} onHeightCommit={onHeightCommit} title="drawer">
      {/* Top bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '0 12px',
          height: 36,
          borderBottom: '1px solid var(--border-subtle)',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
          <span style={{ color: 'var(--text-faint)', flexShrink: 0 }}>
            {isImage ? (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <rect x="2" y="2" width="12" height="12" rx="1" />
                <circle cx="6" cy="6" r="1.5" />
                <path d="M14 10l-3-3-5 5" />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9 2H5a1 1 0 00-1 1v10a1 1 0 001 1h6a1 1 0 001-1V5L9 2z" />
                <polyline points="9,2 9,5 12,5" />
              </svg>
            )}
          </span>
          <span
            style={{
              color: 'var(--text-primary)',
              fontSize: 13,
              fontFamily: READER_FONT,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {fileName}
          </span>
          {externalChange && (
            <span style={{ color: 'var(--warning)', fontSize: 11, display: 'flex', alignItems: 'center', gap: 3 }}>
              <IconWarning width={12} height={12} />
              {t('drawer.externallyModified')}
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          {isText === true && (
            <>
              <button
                onClick={switchToPreview}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '3px 8px',
                  border: '1px solid',
                  borderColor: mode === 'view' ? 'var(--accent)' : 'var(--border-strong)',
                  borderRadius: 0,
                  background: mode === 'view' ? 'var(--accent-14)' : 'transparent',
                  color: mode === 'view' ? 'var(--accent)' : 'var(--text-muted)',
                  fontSize: 11,
                  cursor: 'pointer',
                  transition: 'all 0.15s ease',
                  fontFamily: READER_FONT,
                }}
                onMouseEnter={(e) => {
                  if (mode !== 'view') {
                    e.currentTarget.style.borderColor = 'var(--accent)'
                    e.currentTarget.style.color = 'var(--accent-bright)'
                  }
                }}
                onMouseLeave={(e) => {
                  if (mode !== 'view') {
                    e.currentTarget.style.borderColor = 'var(--border-strong)'
                    e.currentTarget.style.color = 'var(--text-muted)'
                  }
                }}
              >
                <IconEye width={12} height={12} />
                {t('drawer.preview')}
              </button>
              <button
                onClick={() => setMode('edit')}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '3px 8px',
                  border: '1px solid',
                  borderColor: mode === 'edit' ? 'var(--accent)' : 'var(--border-strong)',
                  borderRadius: 0,
                  background: mode === 'edit' ? 'var(--accent-14)' : 'transparent',
                  color: mode === 'edit' ? 'var(--accent)' : 'var(--text-muted)',
                  fontSize: 11,
                  cursor: 'pointer',
                  transition: 'all 0.15s ease',
                  fontFamily: READER_FONT,
                }}
                onMouseEnter={(e) => {
                  if (mode !== 'edit') {
                    e.currentTarget.style.borderColor = 'var(--accent)'
                    e.currentTarget.style.color = 'var(--accent-bright)'
                  }
                }}
                onMouseLeave={(e) => {
                  if (mode !== 'edit') {
                    e.currentTarget.style.borderColor = 'var(--border-strong)'
                    e.currentTarget.style.color = 'var(--text-muted)'
                  }
                }}
              >
                <IconEdit width={12} height={12} />
                {t('drawer.edit')}
              </button>
            </>
          )}
          {editorVisible && (
            <button
              onClick={() => setSearchOpen((v) => !v)}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 24,
                height: 24,
                border: 'none',
                borderRadius: 0,
                background: searchOpen ? 'var(--accent-14)' : 'transparent',
                color: searchOpen ? 'var(--accent)' : 'var(--text-faint)',
                cursor: 'pointer',
                transition: 'all 0.15s ease',
              }}
              onMouseEnter={(e) => {
                if (!searchOpen) {
                  e.currentTarget.style.color = 'var(--accent)'
                  e.currentTarget.style.background = 'var(--accent-10)'
                }
              }}
              onMouseLeave={(e) => {
                if (!searchOpen) {
                  e.currentTarget.style.color = 'var(--text-faint)'
                  e.currentTarget.style.background = 'transparent'
                }
              }}
              title={t('drawer.search')}
            >
              <IconSearch width={14} height={14} />
            </button>
          )}
          <button
            onClick={handleClose}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 24,
              height: 24,
              border: 'none',
              borderRadius: 0,
              background: 'transparent',
              color: 'var(--text-faint)',
              cursor: 'pointer',
              transition: 'all 0.15s ease',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.color = 'var(--danger)'
              e.currentTarget.style.background = 'var(--danger-12)'
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.color = 'var(--text-faint)'
              e.currentTarget.style.background = 'transparent'
            }}
            title={t('drawer.close')}
          >
            <IconX width={14} height={14} />
          </button>
        </div>
      </div>

      {markdownTooLarge && (
        <div className="fm-preview-notice">{t('drawer.markdownTooLarge', { max: MAX_MARKDOWN_PREVIEW_LINES })}</div>
      )}

      {htmlTooLarge && <div className="fm-preview-notice">{t('drawer.htmlTooLarge')}</div>}

      {/* Content area */}
      <div style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
        {!isSupported ? (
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
            <span>{t('drawer.unsupportedPreview')}</span>
            <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>{fileName}</span>
          </div>
        ) : loading ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              height: '100%',
              color: 'var(--text-faint)',
              fontSize: 13,
              fontFamily: READER_FONT,
            }}
          >
            {t('drawer.loading')}
          </div>
        ) : error ? (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              height: '100%',
              gap: 12,
              color: 'var(--danger)',
              fontSize: 13,
              fontFamily: READER_FONT,
            }}
          >
            <span>{error}</span>
            <button
              onClick={fetchContent}
              style={{
                padding: '4px 12px',
                borderWidth: '1px',
                borderStyle: 'solid',
                borderColor: 'var(--border-strong)',
                borderRadius: 0,
                background: 'transparent',
                color: 'var(--accent)',
                fontSize: 12,
                cursor: 'pointer',
                transition: 'all 0.15s ease',
                fontFamily: READER_FONT,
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
              {t('drawer.retry')}
            </button>
          </div>
        ) : isImage ? (
          <FilePreview filePath={filePath} sessionId={sessionId} workspaceId={workspaceId} projectId={projectId} fileName={fileName} fileChangeEvent={fileChangeEvent} />
        ) : renderHtml ? (
          <HtmlPreview
            content={content}
            filePath={filePath}
            sessionId={sessionId}
            workspaceId={workspaceId}
            projectId={projectId}
          />
        ) : renderMarkdown ? (
          <MarkdownPreview
            content={content}
            filePath={filePath}
            sessionId={sessionId}
            workspaceId={workspaceId}
            projectId={projectId}
            onOpenFile={openLinkedFile}
          />
        ) : (
          <Suspense
            fallback={(
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  height: '100%',
                  color: 'var(--text-faint)',
                  fontSize: 13,
                  fontFamily: READER_FONT,
                }}
              >
                {t('drawer.loading')}
              </div>
            )}
          >
            <FileEditor
              content={mode === 'edit' ? editedContent : content}
              editable={mode === 'edit'}
              fileName={fileName}
              onChange={handleContentChange}
              onSave={handleSave}
              searchOpen={searchOpen}
              onSearchOpenChange={setSearchOpen}
            />
          </Suspense>
        )}
      </div>

      {/* Status bar */}
      {isText === true && !loading && !error && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0 12px',
            height: 28,
            borderTop: '1px solid var(--border-subtle)',
            fontSize: 11,
            color: 'var(--text-faint)',
            fontFamily: READER_FONT,
            flexShrink: 0,
          }}
        >
          <span>UTF-8 · {lineCount} lines · {byteSize} bytes</span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {externalChange && mode === 'edit' && (
              <button
                onClick={handleReload}
                style={{
                  padding: '1px 6px',
                  border: '2px solid var(--warning)',
                  borderRadius: 0,
                  background: 'transparent',
                  color: 'var(--warning)',
                  fontSize: 10,
                  cursor: 'pointer',
                  transition: 'all 0.15s ease',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = 'rgba(245,158,11,0.1)'
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'transparent'
                }}
              >
                {t('drawer.reload')}
              </button>
            )}
            {saving ? (
              <span style={{ color: 'var(--text-muted)' }}>{t('drawer.saving')}</span>
            ) : saveMessage ? (
              <span style={{ color: 'var(--success)' }}>{saveMessage}</span>
            ) : modified ? (
              <span style={{ color: 'var(--accent)' }}>{t('drawer.modified')}</span>
            ) : null}
          </span>
        </div>
      )}

      {/* 越界保存确认：文件超出 workspace 边界，保存需显式放行（请求带 allow_escape=true） */}
      <ConfirmDialog
        open={!!pendingSave}
        onClose={() => setPendingSave(null)}
        onConfirm={handleOutsideSaveConfirm}
        title={t('drawer.outsideSaveTitle')}
        message={t('drawer.outsideSaveMessage', { path: filePath })}
        confirmText={t('drawer.outsideSaveConfirm')}
        // workspaceRoot 为 undefined（project 模式）时勾选框无意义（markOutsideSkipped 为 no-op），只保留确认
        checkbox={workspaceRoot ? { label: t('drawer.outsideSkipCheckbox') } : undefined}
        onConfirmWithChecked={handleOutsideSaveConfirm}
      />
    </DrawerShell>
  )
}
