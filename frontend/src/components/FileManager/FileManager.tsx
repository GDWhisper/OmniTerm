import { getParentPath, joinPath, findCoveringProject, findExactProject } from '../../utils/path'
import { getInitialDrawerHeight } from '../../utils/drawer'
import { useState, useEffect, useRef, useCallback, useMemo, type KeyboardEvent, type DragEvent, type UIEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { api, type Session } from '../../api/client'
import { useToastStore } from '../../stores/toastStore'
import { useAppStore } from '../../stores/appStore'
import { useChatStore } from '../../stores/chatStore'
import { useFileWatcher } from '../../hooks/useFileWatcher'
import { useTerminalEngine } from '../../hooks/useTerminalEngine'
import { isOutsideSkipped, markOutsideSkipped } from '../../utils/fmOutsideSkip'
import { copyWithToast } from '../../utils/clipboard'
import { ConfirmDialog } from '../Modal/ConfirmDialog'
import { OpenTerminalDialog, type OpenTerminalTarget } from './OpenTerminalDialog'
import { OpenTerminalConfirmDialog, type OpenTerminalConfirmTarget } from './OpenTerminalConfirmDialog'
import { createProjectForDir, projectNameFromPath } from './openTerminal'
import { IconLink, IconArrowUp, IconRefresh, IconUpload, IconDownload, IconFolderPlus, IconFilePlus, IconCopy, IconFileEdit, IconPencil, IconTrash, IconFolderOpen, IconWarning, IconSearch, IconHome, IconWorkbench } from './icons'
import { FileDrawer } from './FileDrawer'
import { canInlineEdit, isDirEntry } from './filePreviewShared'
import { FM_COL, FM_COL_CHECKBOX, fitFileTableColumns, type FileTableColWidths } from './fileTableLayout'
import { triggerBump } from '../../utils/pixelAnimations'
import { ContextMenu, type ContextMenuItem, type ContextMenuPoint } from '../Common/ContextMenu'
import { useLongPress, LONG_PRESS_CLICK_SUPPRESS_MS } from '../../hooks/useLongPress'
import { useHoverCapable } from '../../hooks/useMediaQuery'
import { hapticTap } from '../../utils/haptics'
import { FolderSprite, FileSprite, FileCodeSprite } from '../PixelUI/PixelSprites'
import { useFileDrag } from './useFileDrag'
import { computeFileListWindow, FM_ROW_HEIGHT } from './fileListWindow'
import { sortFileEntries } from './fileListSort'

type PathType = 'Dir' | 'File' | 'SymlinkDir' | 'SymlinkFile'

interface FileEntry {
  path_type: PathType
  name: string
  mtime: number
  size: number | null
  /** 相对搜索根的路径，仅搜索结果返回 */
  rel_path?: string
}

type SortKey = 'name' | 'mtime' | 'size'

/** 行级长按弹菜单的时长（ms），与 useLongPress 默认值一致，显式写出以便换算触发时刻。 */
const ROW_LONG_PRESS_MS = 500

const SortIndicator = ({ col, sortKey, sortDesc }: { col: SortKey; sortKey: SortKey; sortDesc: boolean }) =>
  sortKey === col ? (
    <span style={{ marginLeft: 4, fontSize: 10, color: 'var(--accent)', userSelect: 'none' }}>
      {sortDesc ? '▼' : '▲'}
    </span>
  ) : null

// 文件表格列宽分配见 ./fileTableLayout.ts（常量 + 自适应算式单一真源）

function formatSize(bytes: number | null): string {
  if (bytes === null) return '-'
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.floor(Math.log(bytes) / Math.log(1024))
  return (bytes / Math.pow(1024, i)).toFixed(i > 0 ? 1 : 0) + ' ' + units[i]
}

function formatTime(ms: number): string {
  if (!ms) return '-'
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}


function filesEqual(a: FileEntry[], b: FileEntry[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].name !== b[i].name || a[i].mtime !== b[i].mtime || a[i].size !== b[i].size || a[i].path_type !== b[i].path_type || a[i].rel_path !== b[i].rel_path) return false
  }
  return true
}

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.rs', '.js', '.py', '.go', '.c', '.h'])
// SSE 事件刷新防抖窗口：窗口内多次事件（后端去重后仍可能一次操作产生多条，
// 如 create + rename）收敛为一次全量刷新，避免「每事件一次 list」的请求放大
const SSE_REFRESH_DEBOUNCE_MS = 500

function isCodeFile(name: string): boolean {
  const dot = name.lastIndexOf('.')
  if (dot === -1) return false
  return CODE_EXTENSIONS.has(name.slice(dot).toLowerCase())
}

function FileIcon({ entry }: { entry: FileEntry }) {
  const { t } = useTranslation()
  const isDir = isDirEntry(entry.path_type)
  const isSymlink = entry.path_type === 'SymlinkDir' || entry.path_type === 'SymlinkFile'
  // 基线图标保留真实类型（文件夹 / 代码 / 普通文件）；软链接只叠加角标。
  // 此前 SymlinkFile 整体替换成链环，丢了文件类型；目录则完全没有软链接标识。
  const icon = isDir
    ? <FolderSprite size={14} />
    : isCodeFile(entry.name)
      ? <FileCodeSprite size={14} />
      : <FileSprite size={14} />
  if (!isSymlink) return icon
  const label = t('fm.symlink')
  return (
    <span className="fm-symlink-icon" title={label}>
      {icon}
      <span className="fm-symlink-badge" role="img" aria-label={label}>
        {/* 显示 8px：viewBox 16 下 strokeWidth 3 ≈ §13.1 的 1.5px 视觉描边 */}
        <IconLink width={8} height={8} strokeWidth={3} />
      </span>
    </span>
  )
}

export function FileManager() {
  const { t } = useTranslation()
  const addToast = useToastStore((s) => s.addToast)
  const activeSessionId = useAppStore((s) => s.activeSessionId)
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId)
  const activeProjectId = useAppStore((s) => s.activeProjectId)
  const uiZoom = useAppStore((s) => s.uiZoom)
  const fmSessionStates = useAppStore((s) => s.fmSessionStates)
  const setFmSessionMode = useAppStore((s) => s.setFmSessionMode)
  const setFmManualPath = useAppStore((s) => s.setFmManualPath)
  const resetFmToFollowing = useAppStore((s) => s.resetFmToFollowing)
  const activateSession = useAppStore((s) => s.activateSession)
  const setActiveProject = useAppStore((s) => s.setActiveProject)
  const setFmDrawerPath = useAppStore((s) => s.setFmDrawerPath)
  const closeFmDrawer = useAppStore((s) => s.closeFmDrawer)
  // 「在此打开终端」用的引擎：设置 → 终端的默认引擎按宿主复用器可用性收敛
  const terminalEngine = useTerminalEngine()

  // Workspace drawer state (local since fmSessionStates is session-keyed)
  const [workspaceDrawerPath, setWorkspaceDrawerPath] = useState<string | null>(null)

  // Current session's FM state (defaults to following)
  const fmState = activeSessionId
    ? (fmSessionStates[activeSessionId] ?? { mode: 'following' as const, manualPath: null, drawerPath: null, drawerMode: 'view' as const })
    : { mode: 'following' as const, manualPath: null, drawerPath: null, drawerMode: 'view' as const }

  // Drawer state from store (persists across session switches)
  const drawerFilePath = fmState.drawerPath

  // Drawer height (sessionStorage, shared across sessions; default = 50% viewport)
  const [drawerHeight, setDrawerHeight] = useState(() => getInitialDrawerHeight('omniterm_drawer_height'))

  // 面板可见性：切到 GIT tab 时 FileManager 仅 CSS 隐藏（组件仍挂载），
  // 断开 SSE 让后端 watcher 注销，避免不可见时仍持续 watch 目录树
  const rightPanelTab = useAppStore((s) => s.rightPanelTab)
  // SSE file watcher (replaces 3s polling)
  const { lastEvent: fileChangeEvent } = useFileWatcher({
    sessionId: activeSessionId,
    enabled: !!activeSessionId && rightPanelTab === 'files',
  })

  const [files, setFiles] = useState<FileEntry[]>([])
  const [cwd, setCwd] = useState('')  // absolute path from server
  // 虚拟滚动窗口状态：真实滚动元素是内层 .fm-table-scroll（外层 wrap 不滚动）
  const fileListScrollRef = useRef<HTMLDivElement | null>(null)
  const [fileListScrollTop, setFileListScrollTop] = useState(0)
  const [fileListViewportH, setFileListViewportH] = useState(() =>
    typeof window === 'undefined' ? 0 : window.innerHeight,
  )
  // 列表截断状态：后端默认只返回前 MAX_LIST_ENTRIES 条；「加载全部」是显式出口
  const [fileListTruncated, setFileListTruncated] = useState(false)
  const [fileListTotal, setFileListTotal] = useState(0)
  const showAllFilesRef = useRef(false)
  const [isOutsideWorkspace, setIsOutsideWorkspace] = useState(false)
  // workspace 边界根路径（listFiles2 返回的 workspace_root）；project 模式为 undefined
  const [workspaceRoot, setWorkspaceRoot] = useState<string | undefined>(undefined)

  // ── 越界写拦截弹窗状态 ──
  // pendingOutsideAction: 越界且未「暂时别提醒」时挂起的写操作（确认后执行，请求带 allow_escape=true）
  const [pendingOutsideAction, setPendingOutsideAction] = useState<{ run: () => void } | null>(null)
  // deleteDialog: 非越界删除的普通确认弹窗（取代原 window.confirm）
  const [deleteDialog, setDeleteDialog] = useState<{ count: number; run: () => void } | null>(null)

  // Per-session file list cache for instant display on session switch
  const fileCache = useRef<Map<string, { files: FileEntry[]; cwd: string; isOutsideWorkspace: boolean; workspaceRoot?: string; truncated: boolean; total: number }>>(new Map())
  const [loading, setLoading] = useState(false)
  const [sortKey, setSortKey] = useState<SortKey>('name')
  const [sortDesc, setSortDesc] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [editingName, setEditingName] = useState<string | null>(null)
  const [editValue, setEditValue] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  // 已生效的搜索（结果横幅/本地排序/SSE 抑制都以此为准）；输入框内容可与之不同
  const [activeSearchQuery, setActiveSearchQuery] = useState('')
  const [searchTruncated, setSearchTruncated] = useState(false)
  const activeSearchQueryRef = useRef('')
  activeSearchQueryRef.current = activeSearchQuery
  const searchRef = useRef<HTMLInputElement>(null)
  const searchWrapRef = useRef<HTMLDivElement>(null)
  // Download mode: button toggles a selection mode; checkboxes are inactive until activated
  const [downloadMode, setDownloadMode] = useState(false)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  // Create (folder/file) inline input
  const [createOpen, setCreateOpen] = useState<null | 'folder' | 'file'>(null)
  const [createName, setCreateName] = useState('')
  const createInputRef = useRef<HTMLInputElement>(null)
  const createAreaRef = useRef<HTMLDivElement>(null)
  const bcRef = useRef<HTMLDivElement>(null)
  const [bcOverflow, setBcOverflow] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [colWidths, setColWidths] = useState<FileTableColWidths>({ name: 300, mtime: FM_COL.mtime, size: FM_COL.size })
  const [nameColAuto, setNameColAuto] = useState(true)
  // 桌面（可 hover）把操作列变成零宽 sticky 的行内悬浮，触屏保留常驻列。
  // 判据只此一处：样式挂在 `.fm-actions-overlay` 类上，列宽算式用同一个值，
  // 不再用 @media 各判一次（两处判据漂移会让算式与渲染错位）。
  const hoverCapable = useHoverCapable()
  const actionsColWidth = hoverCapable ? 0 : FM_COL.actions
  // 行级动作菜单（右键 / 长按）：与图标列同一组动作，桌面与触屏共用。
  const [rowMenu, setRowMenu] = useState<{ point: ContextMenuPoint; items: ContextMenuItem[] } | null>(null)
  // 菜单条目闭包持有打开时的路径；列表刷新（SSE / 手动）后条目可能已失效，关掉。
  useEffect(() => { setRowMenu(null) }, [files])
  const colRefs = useRef<Record<'name' | 'mtime' | 'size', HTMLTableColElement | null>>({
    name: null,
    mtime: null,
    size: null,
  })
  const resizingRef = useRef<{ col: string; startX: number; startW: number } | null>(null)
  const colWidthsRef = useRef(colWidths)
  colWidthsRef.current = colWidths

  // Data source: session > workspace > null
  type FmSource = { type: 'session'; id: string } | { type: 'workspace'; id: string }
  const fmSource: FmSource | null = useMemo(() => {
    if (activeSessionId) return { type: 'session', id: activeSessionId }
    if (activeWorkspaceId) return { type: 'workspace', id: activeWorkspaceId }
    return null
  }, [activeSessionId, activeWorkspaceId])
  const sourceKey = useMemo(() => fmSource ? `${fmSource.type}:${fmSource.id}` : null, [fmSource])

  // 搜索结果的 rel_path 相对 cwd；目录列表没有 rel_path，直接用 name
  const entryPath = (entry: FileEntry) => joinPath(cwd, entry.rel_path ?? entry.name)

  const fetchFiles = useCallback(async (path?: string, sort?: string, desc?: boolean, silent = false, all?: boolean): Promise<string | undefined> => {
    if (!fmSource) {
      setFiles([])
      setFileListTruncated(false)
      setFileListTotal(0)
      return undefined
    }
    if (!silent) {
      setLoading(true)
      // 非静默刷新会卸载再重挂表格；滚动容器回到 0，窗口状态必须同步归零
      setFileListScrollTop(0)
      // 目录列表重新加载 = 退出搜索态（导航/刷新/写操作后都走这里）
      setActiveSearchQuery('')
      setSearchTruncated(false)
      setSearchOpen(false)
      setSearchQuery('')
    }
    try {
      // Workspace mode has no session-keyed manualPath: fall back to current
      // cwd so parameterless refreshes (create/upload/rename) keep the path.
      const effectivePath = path ?? (
        fmSource.type === 'workspace'
          ? (cwdRef.current || '.')
          : (fmState.mode === 'manual' && fmState.manualPath ? fmState.manualPath : '.')
      )
      const data = await api.listFiles2({
        session: fmSource.type === 'session' ? fmSource.id : undefined,
        workspaceId: fmSource.type === 'workspace' ? fmSource.id : undefined,
        projectId: activeProjectId ?? undefined,
        path: effectivePath,
        sort: sort ?? sortKeyRef.current,
        desc: desc ?? sortDescRef.current,
        all: all ?? showAllFilesRef.current,
      })
      const newFiles = data.files ?? []
      const truncated = data.truncated ?? false
      const total = data.total ?? newFiles.length
      setFiles((prev) => filesEqual(prev, newFiles) ? prev : newFiles)
      setFileListTruncated(truncated)
      setFileListTotal(total)
      if (data.cwd) setCwd(data.cwd)
      setIsOutsideWorkspace(data.is_outside_workspace ?? false)
      // project 模式无 workspace_root（undefined）→ 重置为 undefined，此时总是弹确认（安全默认）
      setWorkspaceRoot(data.workspace_root)
      if (data.cwd) {
        fileCache.current.set(sourceKey!, { files: newFiles, cwd: data.cwd, isOutsideWorkspace: data.is_outside_workspace ?? false, workspaceRoot: data.workspace_root, truncated, total })
      }
      if (!silent) setSelected(new Set())
      return data.cwd
    } catch (err: unknown) {
      if (!silent) addToast('error', (err instanceof Error ? err.message : String(err)) || t('fm.loadFailed'))
      if (!silent) {
        setFiles([])
        setFileListTruncated(false)
        setFileListTotal(0)
      }
      return undefined
    } finally {
      if (!silent) setLoading(false)
    }
  }, [fmSource, fmState.mode, fmState.manualPath, activeProjectId])

  // Stable refs to decouple sort state from fetchFiles identity,
  // preventing effect re-trigger on every sort change.
  const sortKeyRef = useRef(sortKey)
  sortKeyRef.current = sortKey
  const sortDescRef = useRef(sortDesc)
  sortDescRef.current = sortDesc
  const cwdRef = useRef(cwd)
  cwdRef.current = cwd
  const fetchFilesRef = useRef(fetchFiles)
  fetchFilesRef.current = fetchFiles

  // ── 越界写拦截 ──
  // 越界（isOutsideWorkspace）且未勾选「暂时别提醒」时，挂起写操作并弹 ConfirmDialog；
  // 否则直接执行（越界已跳过时同样直接执行，请求仍带 allow_escape=true）。
  const gateWrite = (run: () => void) => {
    if (isOutsideWorkspace && !isOutsideSkipped(workspaceRoot)) {
      setPendingOutsideAction({ run })
    } else {
      run()
    }
  }

  const handleOutsideConfirm = (checked: boolean) => {
    if (checked) markOutsideSkipped(workspaceRoot)
    const action = pendingOutsideAction
    setPendingOutsideAction(null)
    action?.run()
  }

  const handleDeleteDialogConfirm = () => {
    const d = deleteDialog
    setDeleteDialog(null)
    d?.run()
  }

  // ── 在此打开终端 ──
  // 会话必须归属项目（sessions.project_id NOT NULL），按目录归属分三档：
  // 1. 浏览目录仍在当前工作区内 → 确认后挂当前激活项目；
  // 2. 越界但某个已打开项目覆盖该目录（前缀探测，含未激活项目）→ 确认后挂过去；
  // 3. 无任何项目覆盖 → 弹窗引导为目录新建项目（次选项：挂到当前项目）。
  // 前两档曾有静默直开，现经 OpenTerminalConfirmDialog 二次确认（告知归属项目、
  // 生效引擎及更改入口；展示路径在侧栏无同根项目时另有「创建新项目并打开终端」
  // 备选，见 handleTerminalConfirmCreate）；第三档 OpenTerminalDialog 自身即承担
  // 告知与确认。
  // 启动目录恒为浏览目录 cwd（「在此」语义；不再回退 workspaceRoot）。
  const [terminalDialogTarget, setTerminalDialogTarget] = useState<OpenTerminalTarget | null>(null)
  const [terminalConfirmTarget, setTerminalConfirmTarget] = useState<OpenTerminalConfirmTarget | null>(null)

  const finishOpenTerminal = (session: Session, projectId: string) => {
    if (projectId !== activeProjectId) setActiveProject(projectId)
    activateSession(session.id, { switchTab: true })
    addToast('success', t('fm.terminalOpened'))
  }

  const openTerminalInProject = async (projectId: string) => {
    try {
      const session = await api.createSession(projectId, cwd, undefined, undefined, terminalEngine)
      finishOpenTerminal(session, projectId)
    } catch {
      // api client already shows error toast
    }
  }

  const handleTerminalConfirm = (projectId: string) => {
    setTerminalConfirmTarget(null)
    void openTerminalInProject(projectId)
  }

  const handleOpenTerminalHere = () => {
    if (!cwd) return
    const { projects } = useAppStore.getState()
    // 覆盖探测优先：后端 list_files 的 effective-root 兜底（同项目 worktree /
    // git toplevel）会把浏览到其它项目 git 仓库的目录报成界内（见
    // resolve_effective_workspace_root），界内快路径在前会挂错项目。
    const covering = findCoveringProject(cwd, projects)
    // 「创建新项目」备选只在展示路径无同根项目时出现——路径本身已是某项目
    // 根时，打开终端即挂该项目，新建只会造重复项。
    const canCreateProject = !findExactProject(cwd, projects)
    if (covering) {
      setTerminalConfirmTarget({ projectId: covering.id, projectName: covering.name, cwd, canCreateProject })
      return
    }
    if (!isOutsideWorkspace && activeProjectId) {
      const active = projects.find((p) => p.id === activeProjectId)
      setTerminalConfirmTarget({
        projectId: activeProjectId,
        projectName: active?.name ?? t('fm.openTerminalConfirm.currentProject'),
        cwd,
        canCreateProject,
      })
      return
    }
    const active = projects.find((p) => p.id === activeProjectId) ?? null
    setTerminalDialogTarget({
      cwd,
      attachProject: active ? { id: active.id, name: active.name } : null,
    })
  }

  const handleTerminalDialogDone = async (session: Session, projectId: string, projectCreated: boolean) => {
    if (projectCreated) {
      try {
        useAppStore.getState().setProjects(await api.listProjects())
      } catch {
        // api client already shows error toast；侧栏项目列表下次刷新时补齐
      }
    }
    finishOpenTerminal(session, projectId)
  }

  // 「创建新项目并打开终端」（确认弹窗备选）：以展示目录为根新建项目并在其下
  // 开终端，创建步骤与 OpenTerminalDialog 主路径共用 openTerminal.ts；后端 409
  // already_covered（前端前缀探测看不到的同仓库 worktree）时 createProjectForDir
  // 回退到归属项目，此时等价于主按钮「打开终端」。
  const handleTerminalConfirmCreate = async () => {
    const target = terminalConfirmTarget
    if (!target) return
    setTerminalConfirmTarget(null)
    try {
      const { projectId, created } = await createProjectForDir(
        target.cwd,
        projectNameFromPath(target.cwd),
      )
      const session = await api.createSession(projectId, target.cwd, undefined, undefined, terminalEngine)
      handleTerminalDialogDone(session, projectId, created)
    } catch {
      // api client already shows error toast
    }
  }

  // 拖到 ChatInput：只接受文件（目录的 @ 引用会被后端静默跳过），绝对路径交给
  // ChatInput 按 session workspace_path 转相对路径。
  const handleDropToChat = useCallback((paths: string[]) => {
    if (!activeSessionId) return
    const typeByPath = new Map(
      files.map((f) => [joinPath(cwd, f.rel_path ?? f.name), f.path_type]),
    )
    const filePaths: string[] = []
    let skipped = 0
    for (const path of paths) {
      const type = typeByPath.get(path)
      if (type === 'File' || type === 'SymlinkFile') filePaths.push(path)
      else skipped += 1
    }
    if (skipped > 0) addToast('warning', t('chat.input.atDropSkipped', { count: skipped }))
    if (filePaths.length > 0) {
      useChatStore.getState().requestMention(activeSessionId, filePaths)
    }
  }, [activeSessionId, files, cwd, addToast, t])

  const {
    handlePointerDown: handleFileDragStart,
    preview: dragPreview,
    dropTarget,
    isDragging: isFileDragActive,
    suppressClick,
    tableWrapRef: fileDragTableRef,
  } = useFileDrag({
    cwd, selected, fmSource, activeProjectId,
    onMoveComplete: () => fetchFiles(),
    onDropAtMention: handleDropToChat,
    scrollRef: fileListScrollRef,
  })

  // 列宽随容器自适应（name/mtime/size 三列统一分配，算式见 fileTableLayout.ts）；
  // 用户一旦手动拖拽任何列，永久退出自适应（D5）——此后列宽与横向滚动行为
  // 与历史一致。downloadMode 影响列预算（多一列复选框），须重 fit。
  useEffect(() => {
    if (!nameColAuto) return
    const el = fileDragTableRef.current
    if (!el) return
    const fit = () =>
      setColWidths((cw) => {
        const next = fitFileTableColumns(
          el.clientWidth,
          downloadMode ? FM_COL_CHECKBOX : 0,
          actionsColWidth,
        )
        return cw.name === next.name && cw.mtime === next.mtime && cw.size === next.size
          ? cw
          : next
      })
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [nameColAuto, fileDragTableRef, downloadMode, actionsColWidth])

  // SSE-driven refresh: debounce 防抖，把窗口内多次事件收敛为一次全量刷新
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    // 搜索结果是一份快照；SSE 事件不应把它悄悄替换成目录列表
    if (!fileChangeEvent || !activeSessionId || activeSearchQueryRef.current) return
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current)
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null
      fetchFilesRef.current(undefined, undefined, undefined, true)
    }, SSE_REFRESH_DEBOUNCE_MS)
    return () => {
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current)
        refreshTimerRef.current = null
      }
    }
  }, [fileChangeEvent, activeSessionId])

  // 虚拟滚动：测量真实滚动容器高度（面板隐藏/恢复时 ResizeObserver 也会补测）
  const hasFiles = files.length > 0
  useEffect(() => {
    const el = fileListScrollRef.current
    if (!el) return
    const measure = () => setFileListViewportH(el.clientHeight)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [hasFiles, loading])

  // 目录导航回到顶部；SSE 刷新同一目录不重置
  useEffect(() => {
    setFileListScrollTop(0)
    if (fileListScrollRef.current) fileListScrollRef.current.scrollTop = 0
  }, [cwd])

  const handleFileListScroll = (e: UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    setFileListViewportH(el.clientHeight)
    // 量化到行边界：逐像素滚动不触发重渲染，跨行才更新窗口
    const next = Math.floor(el.scrollTop / FM_ROW_HEIGHT) * FM_ROW_HEIGHT
    setFileListScrollTop((prev) => (prev === next ? prev : next))
  }

  // 拖拽松手才落盘：逐帧写 sessionStorage 会在一次拖拽里写上百次
  const commitDrawerHeight = useCallback((h: number) => {
    sessionStorage.setItem('omniterm_drawer_height', String(h))
  }, [])

  // ── Primary fetch effect: triggers on source/mode/path change ──
  // Replaces 3 previously-separate effects (manual mode, following mode, source switch)
  // that redundantly overlapped on session switch, causing duplicate requests.
  const prevSourceTypeRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!fmSource) {
      setFiles([])
      setCwd('')
      setFileListTruncated(false)
      setFileListTotal(0)
      return
    }
    // 新目录/新 source 默认回到截断视图；SSE 刷新与排序保持当前「加载全部」选择
    showAllFilesRef.current = false
    setFileListTruncated(false)
    setFileListTotal(0)
    // 切换 source 类型（workspace ↔ session）时清空旧 source 留下的 drawer 路径，
    // 避免 workspaceRoot 更新为新源后与旧 filePath 失配而误弹越界确认
    // （FileDrawer 的 workspaceDrawerPath 属于 workspace 模式，fmState.drawerPath 属于 session 模式）。
    const newType = fmSource.type
    if (prevSourceTypeRef.current && prevSourceTypeRef.current !== newType) {
      setWorkspaceDrawerPath(null)
    }
    prevSourceTypeRef.current = newType
    const cached = fileCache.current.get(sourceKey!)
    if (cached) {
      setFiles(cached.files)
      setCwd(cached.cwd)
      setIsOutsideWorkspace(cached.isOutsideWorkspace)
      setWorkspaceRoot(cached.workspaceRoot)
      setFileListTruncated(cached.truncated)
      setFileListTotal(cached.total)
    }
    if (fmSource.type === 'workspace') {
      fetchFilesRef.current('.')
    } else if (fmState.mode === 'manual' && fmState.manualPath) {
      fetchFilesRef.current(fmState.manualPath)
    } else {
      fetchFilesRef.current('.')
    }
  }, [sourceKey, fmState.mode, fmState.manualPath])

  useEffect(() => {
    const onMove = (e: MouseEvent | TouchEvent) => {
      const r = resizingRef.current
      if (!r) return
      e.preventDefault()
      const mvX = 'touches' in e ? e.touches[0].clientX : e.clientX
      const newW = Math.max(80, r.startW + (mvX - r.startX))
      const colEl = colRefs.current[r.col as 'name' | 'mtime' | 'size']
      if (colEl) {
        colEl.style.width = `${newW}px`
      }
    }
    const onUp = () => {
      const r = resizingRef.current
      if (!r) return
      const colEl = colRefs.current[r.col as 'name' | 'mtime' | 'size']
      const finalW = colEl ? parseInt(colEl.style.width) || r.startW : r.startW
      colWidthsRef.current = { ...colWidthsRef.current, [r.col]: finalW }
      setColWidths((prev) => ({ ...prev, [r.col]: finalW }))
      resizingRef.current = null
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('touchmove', onMove, { passive: false })
    window.addEventListener('touchend', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('touchmove', onMove)
      window.removeEventListener('touchend', onUp)
    }
  }, [])

  const handleResizeStart = (col: string, e: React.MouseEvent | React.TouchEvent) => {
    setNameColAuto(false)
    e.preventDefault()
    e.stopPropagation()
    const clientX = 'touches' in e ? e.touches[0].clientX : e.clientX
    const startW = colWidthsRef.current[col as 'name' | 'mtime' | 'size']
    resizingRef.current = { col, startX: clientX, startW }
  }

  const navigateTo = (absolutePath: string) => {
    if (!fmSource) return
    // Directory change exits download selection mode (stale paths)
    setDownloadMode(false)
    setChecked(new Set())
    if (fmSource.type === 'session') {
      // Switch to manual mode with absolute path
      setFmSessionMode(fmSource.id, 'manual')
      setFmManualPath(fmSource.id, absolutePath)
    } else {
      // Workspace mode: directly set path, no session mode to track
      // Use a pseudo-session approach: we need to store the manual path somewhere
      // The fetchFiles logic already treats workspace as always-manual
      // Just fetch the target path directly
      fetchFiles(absolutePath)
    }
  }

  const selectAnchor = useRef<number>(-1)

  const handleRowClick = (entry: FileEntry, e?: React.MouseEvent) => {
    if (suppressClick.current) return
    if (editingName) return
    // 长按弹菜单后浏览器会在 touchend 补发一次 click：别让它选中 / 打开文件。
    if (isLongPressEcho(e)) return
    const fullPath = entryPath(entry)
    const idx = files.indexOf(entry)

    if (e?.shiftKey && selectAnchor.current >= 0) {
      const start = Math.min(selectAnchor.current, idx)
      const end = Math.max(selectAnchor.current, idx)
      const range = files.slice(start, end + 1).map((f) => entryPath(f))
      setSelected(new Set(range))
      return
    }
    if (e?.ctrlKey || e?.metaKey) {
      selectAnchor.current = idx
      setSelected((prev) => {
        const next = new Set(prev)
        if (next.has(fullPath)) next.delete(fullPath)
        else next.add(fullPath)
        return next
      })
      return
    }
    selectAnchor.current = idx
    if (entry.path_type === 'Dir' || entry.path_type === 'SymlinkDir') {
      navigateTo(fullPath)
      return
    }
    // Open file in drawer (single click)
    if (activeSessionId) {
      setFmDrawerPath(activeSessionId, fullPath, 'view')
    } else if (activeWorkspaceId) {
      setWorkspaceDrawerPath(fullPath)
    }
    setSelected(new Set([fullPath]))
  }

  const handleSort = (key: SortKey) => {
    let newDesc: boolean
    if (key === sortKey) {
      newDesc = !sortDesc
    } else {
      newDesc = key === 'name' ? false : true
    }
    setSortKey(key)
    setSortDesc(newDesc)
    if (activeSearchQuery) {
      // 搜索结果最多 100 条，本地排序；不要为了排序把结果替换成目录列表
      setFiles((prev) => sortFileEntries(prev, key, newDesc))
      return
    }
    fetchFiles(undefined, key, newDesc)
  }

  // Close search on click outside
  // Breadcrumb overflow detection — toggle RTL direction for left-side truncation
  useEffect(() => {
    const el = bcRef.current
    if (!el) return
    const check = () => setBcOverflow(el.scrollWidth > el.clientWidth)
    const ro = new ResizeObserver(check)
    ro.observe(el)
    check()
    return () => ro.disconnect()
  }, [cwd])

  // Defined before the create-close effect below to avoid a TDZ ReferenceError
  // (the effect references it during the first render before a later const init).
  const closeCreate = useCallback(() => {
    setCreateOpen(null)
    setCreateName('')
  }, [])

  useEffect(() => {
    if (!searchOpen) return
    const onClick = (e: MouseEvent) => {
      if (searchWrapRef.current && !searchWrapRef.current.contains(e.target as Node)) {
        setSearchOpen(false)
        setSearchQuery('')
      }
    }
    document.addEventListener('mousedown', onClick)
    return () => document.removeEventListener('mousedown', onClick)
  }, [searchOpen])

  // Close create input on click outside (both folder & file buttons share a single area)
  useEffect(() => {
    if (!createOpen) return
    const onClick = (e: MouseEvent) => {
      const target = e.target as Node
      if (createAreaRef.current && createAreaRef.current.contains(target)) return
      closeCreate()
    }
    document.addEventListener('mousedown', onClick)
    return () => document.removeEventListener('mousedown', onClick)
  }, [createOpen, closeCreate])

  // Reset transient UI state when source changes
  useEffect(() => {
    setDownloadMode(false)
    setChecked(new Set())
    setCreateOpen(null)
    setCreateName('')
    setSearchOpen(false)
    setSearchQuery('')
    setActiveSearchQuery('')
    setSearchTruncated(false)
  }, [sourceKey])

  const toggleSearch = () => {
    if (searchOpen) {
      setSearchOpen(false)
      setSearchQuery('')
    } else {
      setSearchOpen(true)
      // 重新打开时带回当前生效的查询，避免用户只看到结果却想不起搜了什么
      setSearchQuery(activeSearchQuery)
      setTimeout(() => searchRef.current?.focus(), 0)
    }
  }

  const handleKeyDown = (e: KeyboardEvent) => {
    if (editingName) return
    // Don't intercept keys when focus is in an input/textarea or any contenteditable
    // subtree (CodeMirror editor .cm-content, etc.). Otherwise Ctrl+A / r / Delete
    // would leak from the editor into the file list shortcuts below.
    const target = e.target as HTMLElement
    if (target.isContentEditable) return
    const tag = target.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA') return
    if (e.key === 'Escape') {
      if (searchOpen) { setSearchOpen(false); setSearchQuery(''); return }
      if (activeSearchQuery) { clearSearch(); return }
      if (createOpen) { closeCreate(); return }
      if (downloadMode) { exitDownloadMode(); return }
    } else if (e.key === 'Delete') {
      e.preventDefault()
      handleDelete()
    } else if (e.key === 'r' && !e.metaKey && !e.ctrlKey) {
      e.preventDefault()
      if (selected.size === 1) startRename(Array.from(selected)[0])
    } else if (e.key === 'a' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      setSelected(new Set(files.map((f) => entryPath(f))))
    }
  }

  const handleDragOver = (e: DragEvent) => { if (isFileDragActive) return; e.preventDefault(); e.stopPropagation(); setDragOver(true) }
  const handleDragLeave = (e: DragEvent) => { if (isFileDragActive) return; e.preventDefault(); e.stopPropagation(); setDragOver(false) }

  // 拖放与上传按钮共用的批量上传：逐文件报错；全部成功才算「上传完成」。
  const runFileUpload = async (files: File[]) => {
    if (!fmSource) return
    let failed = 0
    for (let i = 0; i < files.length; i++) {
      const file = files[i]
      try {
        await api.uploadFile2({
          session: fmSource.type === 'session' ? fmSource.id : undefined,
          workspaceId: fmSource.type === 'workspace' ? fmSource.id : undefined,
          projectId: activeProjectId ?? undefined,
          path: cwd,
          file,
          allowEscape: isOutsideWorkspace ? true : undefined,
        })
      } catch (err: unknown) {
        failed++
        addToast('error', t('fm.uploadFileFailed', { name: file.name, msg: err instanceof Error ? err.message : String(err) }))
      }
    }
    if (failed === 0) {
      addToast('success', t('fm.uploadComplete'))
      import('../../utils/audioFeedback').then(m => m.play8BitSound('coin'))
    }
    fetchFiles()
  }

  const handleDrop = (e: DragEvent) => {
    if (isFileDragActive) return
    e.preventDefault()
    e.stopPropagation()
    setDragOver(false)
    const droppedFiles = e.dataTransfer?.files
    if (!droppedFiles?.length) return
    gateWrite(() => runFileUpload(Array.from(droppedFiles)))
  }

  /**
   * 进入行内改名。路径必须显式传入：行内图标与右键菜单都在同一个 tick 里先
   * `setSelected` 再改名，读 `selected`（上一帧的闭包值）会因 `size !== 1`
   * 静默 bail（既有缺陷，键盘 `r` 分支此前内联了同一段逻辑，现统一走这里）。
   */
  const startRename = (path: string) => {
    const name = path.split('/').pop() || ''
    setEditingName(path)
    setEditValue(name)
  }

  const runRename = async () => {
    if (!editingName || !editValue.trim() || !fmSource) { setEditingName(null); return }
    const newName = editValue.trim()
    try {
      await api.rename2({
        session: fmSource.type === 'session' ? fmSource.id : undefined,
        workspaceId: fmSource.type === 'workspace' ? fmSource.id : undefined,
        projectId: activeProjectId ?? undefined,
        path: editingName,
        newName,
        allowEscape: isOutsideWorkspace ? true : undefined,
      })
      addToast('success', t('fm.renameSuccess'))
      fetchFiles()
      // Drawer 正打开被改名的文件时，同步 drawerPath 到新路径，
      // 避免预览继续请求已不存在的旧路径而 404（图片预览会显示「加载失败」）
      const slashIdx = editingName.lastIndexOf('/')
      const newPath = slashIdx >= 0 ? `${editingName.slice(0, slashIdx)}/${newName}` : newName
      if (drawerFilePath === editingName) {
        if (activeSessionId) setFmDrawerPath(activeSessionId, newPath, 'view')
      } else if (workspaceDrawerPath === editingName) {
        setWorkspaceDrawerPath(newPath)
      }
    } catch (err: unknown) {
      addToast('error', (err instanceof Error ? err.message : String(err)) || t('fm.renameFailed'))
    }
    setEditingName(null)
  }

  const commitRename = () => {
    if (!editingName || !editValue.trim() || !fmSource) { setEditingName(null); return }
    gateWrite(runRename)
  }

  const handleDelete = (paths?: Set<string>) => {
    const targets = paths ?? selected
    if (targets.size === 0 || !fmSource) return
    const runDelete = async () => {
      try {
        for (const p of targets) {
          await api.deleteFile2({
            session: fmSource.type === 'session' ? fmSource.id : undefined,
            workspaceId: fmSource.type === 'workspace' ? fmSource.id : undefined,
            projectId: activeProjectId ?? undefined,
            path: p,
            allowEscape: isOutsideWorkspace ? true : undefined,
          })
        }
        addToast('success', t('fm.deleted', { count: targets.size }))
        import('../../utils/audioFeedback').then(m => m.play8BitSound('stomp'))
        fetchFiles()
      } catch (err: unknown) {
        addToast('error', (err instanceof Error ? err.message : String(err)) || t('fm.deleteFailed'))
      }
    }
    if (isOutsideWorkspace) {
      // 越界：未跳过则弹越界确认；已勾选「暂时别提醒」则直接放行
      gateWrite(runDelete)
    } else {
      // 非越界：普通删除确认弹窗（取代 window.confirm）
      setDeleteDialog({ count: targets.size, run: runDelete })
    }
  }

  const handleCopyPath = async (fullPath: string) => {
    // D1：统一走 utils/clipboard.ts（async API + textarea 兜底）；成败 toast 收在
    // copyWithToast，各复制入口不重写一遍判断。
    await copyWithToast(fullPath, t('fm.copyPathSuccess'), t('fm.copyPathFailed'))
  }

  // 「编辑」：与单击行开抽屉完全同一条链路，仅把模式换成 edit。
  // 写盘本身发生在 FileDrawer 内部（runSave → api.writeFile2，带越界确认），
  // 故此处不需要 gateWrite——那是「入口本身触发写操作」时才用的闸。
  // workspace 模式（无 session）的 drawer 无 mode 伴随，只开抽屉，
  // 用户可在抽屉顶栏手点「编辑」（已知不对称，见 initialMode 注释）。
  const handleEditFile = (fullPath: string) => {
    if (activeSessionId) setFmDrawerPath(activeSessionId, fullPath, 'edit')
    else if (activeWorkspaceId) setWorkspaceDrawerPath(fullPath)
    else addToast('error', t('fm.selectSessionFirst'))
  }

  /**
   * 行级动作菜单（右键 / 长按）。与图标列同一组动作；不可编辑的行（目录、
   * 超限文件）不出「编辑」项——原因仍由图标列的禁用态 tooltip 承担，菜单里
   * 塞一条不可点的长文案只会把菜单撑宽。
   */
  const openRowMenu = (point: ContextMenuPoint, entry: FileEntry) => {
    if (editingName) return
    const fullPath = entryPath(entry)
    // 常规文件管理器语义：菜单作用于被触发的行，未选中的行先收敛选中，
    // 让高亮与菜单作用对象一致（右键与长按共用；已选中的行保持多选）。
    if (!selected.has(fullPath)) setSelected(new Set([fullPath]))
    const isDir = isDirEntry(entry.path_type)
    const items: ContextMenuItem[] = [
      {
        id: 'copy',
        icon: <IconCopy />,
        label: t('fm.copyPath'),
        run: () => { void handleCopyPath(fullPath) },
      },
    ]
    if (!isDir && canInlineEdit(entry.size, entry.path_type)) {
      items.push({
        id: 'edit',
        icon: <IconFileEdit />,
        label: t('fm.edit'),
        run: () => { handleEditFile(fullPath) },
      })
    }
    items.push(
      {
        id: 'rename',
        icon: <IconPencil />,
        label: t('fm.rename'),
        run: () => { startRename(fullPath) },
      },
      {
        id: 'delete',
        icon: <IconTrash />,
        label: t('fm.delete'),
        danger: true,
        run: () => { handleDelete(new Set([fullPath])) },
      },
    )
    setRowMenu({ point, items })
  }

  // 长按（触屏）弹同一菜单。hook 是组件级单例，行身份经 ref 传入。
  // 与 useFileDrag 的触摸长按起拖（300ms）互斥：按在文件图标上时先起拖，
  // 菜单必须让位，否则「拖拽预览 + 菜单」同屏，松手还可能把文件拖进目录。
  const longPressAtRef = useRef(0)
  const longPressEntryRef = useRef<FileEntry | null>(null)
  const {
    onTouchStart: onRowTouchStart,
    onTouchMove: onRowTouchMove,
    onTouchEnd: onRowTouchEnd,
    onTouchCancel: onRowTouchCancel,
  } = useLongPress({
    longPressMs: ROW_LONG_PRESS_MS,
    disabled: isFileDragActive,
    onLongPress: (point, e) => {
      const entry = longPressEntryRef.current
      if (!entry || isFileDragActive) return
      // 记「触发时刻」而非 touchstart 时刻：长按按住超过抑制窗口再松手时，
      // 浏览器补发的 click 仍须被吃掉（与 SessionRow / GitPanel 同一约定）。
      // 触发时刻 = touchstart 的 timeStamp + 长按时长（hook 的定时器自 touchstart
      // 起算）；不用 Date.now()——本组件里它会被 react-hooks/purity 判为渲染期
      // 副作用（SessionRow / GitPanel 的写法能过是因为调用点形态不同）。
      longPressAtRef.current = e.timeStamp + ROW_LONG_PRESS_MS
      hapticTap()
      openRowMenu({ x: point.x, y: point.y }, entry)
    },
  })

  /** 长按弹菜单后浏览器补发的 click / dblclick 不该再触发行动作。 */
  const isLongPressEcho = (e?: { timeStamp: number }) =>
    !!e &&
    longPressAtRef.current > 0 &&
    e.timeStamp - longPressAtRef.current < LONG_PRESS_CLICK_SUPPRESS_MS

  const handleRowDoubleClick = (entry: FileEntry, e: React.MouseEvent) => {
    if (isLongPressEcho(e)) return
    if (isDirEntry(entry.path_type)) navigateTo(entryPath(entry))
  }

  const handleUpload = () => {
    if (!fmSource) return
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.onchange = () => {
      if (!input.files?.length) return
      // 快照 File 列表：上传可能被挂起到确认弹窗之后才执行
      const files = Array.from(input.files)
      gateWrite(() => runFileUpload(files))
    }
    input.click()
  }

  const clearSearch = () => {
    setSearchOpen(false)
    setSearchQuery('')
    setActiveSearchQuery('')
    setSearchTruncated(false)
    fetchFiles()
  }

  const runSearch = async (query: string) => {
    if (!fmSource) return
    setLoading(true)
    try {
      const data = await api.searchFiles2({
        session: fmSource.type === 'session' ? fmSource.id : undefined,
        workspaceId: fmSource.type === 'workspace' ? fmSource.id : undefined,
        projectId: activeProjectId ?? undefined,
        query,
        path: cwd,
      })
      const results = data.files ?? []
      setFiles(sortFileEntries(results, sortKeyRef.current, sortDescRef.current))
      setActiveSearchQuery(query)
      setSearchTruncated(data.truncated ?? false)
      setFileListTruncated(false)
      setFileListTotal(results.length)
    } catch (err: unknown) {
      addToast('error', (err instanceof Error ? err.message : String(err)) || t('fm.searchFailed'))
    } finally {
      setLoading(false)
    }
  }

  const handleSearch = () => {
    const query = searchQuery.trim()
    if (!query) {
      clearSearch()
      return
    }
    void runSearch(query)
  }

  // 用户显式要求完整列表：绕过后端 MAX_LIST_ENTRIES，后续刷新保持该选择
  const handleLoadAllFiles = () => {
    showAllFilesRef.current = true
    void fetchFilesRef.current(undefined, undefined, undefined, false, true)
  }

  // ── Download mode handlers ──
  const exitDownloadMode = () => {
    setDownloadMode(false)
    setChecked(new Set())
  }

  const handleDownloadClick = () => {
    if (!fmSource) return
    if (downloadMode) {
      if (checked.size > 0) {
        // Trigger downloads. Directories are zipped server-side, so they are
        // included explicitly (no longer skipped).
        const filePaths = Array.from(checked)
        filePaths.forEach((p) => {
          const a = document.createElement('a')
          a.href = api.downloadUrl2({
            session: fmSource.type === 'session' ? fmSource.id : undefined,
            workspaceId: fmSource.type === 'workspace' ? fmSource.id : undefined,
            projectId: activeProjectId ?? undefined,
            path: p,
          })
          a.download = p.split('/').pop() || 'download'
          document.body.appendChild(a)
          a.click()
          document.body.removeChild(a)
        })
        if (filePaths.length === 1) {
          const filePath = filePaths[0]
          const name = filePath.split('/').pop() || ''
          // 搜索结果可能有同名文件，按完整路径匹配而不是仅按 name
          const entry = files.find((f) => entryPath(f) === filePath)
          const isDir = entry && (entry.path_type === 'Dir' || entry.path_type === 'SymlinkDir')
          addToast('success', isDir
            ? t('fm.downloadStartedDir', { name })
            : t('fm.downloadStarted', { name }))
        } else {
          addToast('success', t('fm.downloadStartedMulti', { count: filePaths.length }))
        }
        exitDownloadMode()
      } else {
        // 0 selected → cancel mode
        exitDownloadMode()
      }
    } else {
      // Enter download mode; close search/create overlays
      if (searchOpen) { setSearchOpen(false); setSearchQuery('') }
      if (createOpen) { setCreateOpen(null); setCreateName('') }
      setDownloadMode(true)
    }
  }

  const handleCheckboxToggle = (fullPath: string) => {
    setChecked((prev) => {
      const next = new Set(prev)
      if (next.has(fullPath)) next.delete(fullPath)
      else next.add(fullPath)
      return next
    })
  }

  const handleSelectAllToggle = () => {
    if (checked.size === files.length) {
      setChecked(new Set())
    } else {
      setChecked(new Set(files.map((f) => entryPath(f))))
    }
  }

  // ── Create (folder/file) handlers ──
  const openCreate = (mode: 'folder' | 'file') => {
    if (createOpen === mode) {
      setCreateOpen(null)
      setCreateName('')
      return
    }
    // Mutual exclusion
    if (searchOpen) { setSearchOpen(false); setSearchQuery('') }
    if (downloadMode) exitDownloadMode()
    setCreateOpen(mode)
    setCreateName('')
    setTimeout(() => createInputRef.current?.focus(), 0)
  }

  const submitCreate = () => {
    if (!fmSource || !createOpen) return
    const name = createName.trim()
    if (!name) { addToast('error', t('fm.nameRequired')); return }
    if (name.includes('/')) { addToast('error', t('fm.nameInvalid')); return }
    const mode = createOpen
    const runCreate = async () => {
      try {
        if (mode === 'folder') {
          await api.mkdir2({
            session: fmSource.type === 'session' ? fmSource.id : undefined,
            workspaceId: fmSource.type === 'workspace' ? fmSource.id : undefined,
            projectId: activeProjectId ?? undefined,
            path: cwd,
            name,
            allowEscape: isOutsideWorkspace ? true : undefined,
          })
        } else {
          const fullPath = joinPath(cwd, name)
          await api.writeFile2({
            session: fmSource.type === 'session' ? fmSource.id : undefined,
            workspaceId: fmSource.type === 'workspace' ? fmSource.id : undefined,
            projectId: activeProjectId ?? undefined,
            path: fullPath,
            content: '',
            allowEscape: isOutsideWorkspace ? true : undefined,
          })
        }
        addToast('success', t('fm.createSuccess', { name }))
        closeCreate()
        fetchFiles()
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        addToast('error', msg || t('fm.createFailed', { msg: msg || '' }))
      }
    }
    gateWrite(runCreate)
  }

  // Breadcrumb segments — always in original order; RTL direction only changes
  // alignment (right) and clip side (left), never reverses LTR character flow.
  // Windows drive-letter paths ("G:/Codes") have no leading '/'; prepending one
  // would both display "/G:/Codes" and break navigation (not absolute on Windows).
  // POSIX root is rendered as a clickable leading "/" segment in the JSX below
  // (navigates to '/', so browsing can continue above e.g. /home).
  const isWinPath = /^[A-Za-z]:/.test(cwd)
  const bcSegments = cwd.split('/').filter(Boolean)
  const bcItems = bcSegments.map((s, i) => {
    const joined = bcSegments.slice(0, i + 1).join('/')
    return {
      name: s,
      // Drive segment alone ("G:") is drive-relative on Windows; keep it rooted ("G:/")
      path: isWinPath ? (i === 0 ? joined + '/' : joined) : '/' + joined
    }
  })

  // 大列表窗口化：阈值以下 start/end 覆盖全量，行为与虚拟滚动前一致
  const fileWindow = useMemo(
    () => computeFileListWindow(files.length, fileListScrollTop, fileListViewportH),
    [files.length, fileListScrollTop, fileListViewportH],
  )
  const visibleFiles = fileWindow.start === 0 && fileWindow.end === files.length
    ? files
    : files.slice(fileWindow.start, fileWindow.end)
  const fileColumnCount = downloadMode ? 5 : 4

  return (
    <div
      className="omnifm-root"
      style={{ height: '100%', display: 'flex', flexDirection: 'column' }}
      tabIndex={0}
      onKeyDown={handleKeyDown}
    >
      <div className="fm-toolbar">
        <div className="fm-toolbar-left">
          {/* "回到终端目录" 按钮 — 脱离终端时脉冲 */}
          {fmSource && (
            <button
              className={`fm-bc-root ${(fmSource?.type === 'session' && fmState.mode === 'manual') ? 'fm-btn-terminal-active' : ''}`}
              onClick={() => {
                if (activeSessionId) resetFmToFollowing(activeSessionId)
              }}
              title={t('fm.backToTerminalDir')}
            >
              <IconHome width={15} height={15} />
            </button>
          )}
          {/* "在此打开终端" — 在 FM 当前目录下按默认引擎新建会话（越界归属处理见 handleOpenTerminalHere） */}
          {fmSource && (
            <button
              className="fm-bc-root"
              onClick={handleOpenTerminalHere}
              title={t('fm.openTerminalHere')}
            >
              <IconWorkbench width={13} height={13} />
            </button>
          )}
        </div>
        <div className="fm-toolbar-right">
          {/* 1. Search */}
          <div className="fm-search-wrap" ref={searchWrapRef}>
            <button className="fm-btn" onClick={toggleSearch} title={t('fm.search')}>
              <IconSearch />
            </button>
            {searchOpen && (
              <input
                className="fm-search"
                placeholder={t('fm.searchPlaceholder')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSearch()
                  if (e.key === 'Escape') { setSearchOpen(false); setSearchQuery('') }
                }}
                ref={searchRef}
                autoFocus
              />
            )}
          </div>

          {/* 2. Back to parent */}
          <button
            className="fm-btn"
            data-drop-path={getParentPath(cwd) || undefined}
            onClick={() => {
              const parentPath = getParentPath(cwd)
              if (parentPath) navigateTo(parentPath)
            }}
            disabled={!cwd}
            title={t('fm.backToParent')}
          >
            <IconArrowUp />
          </button>

          {/* 3. Download (mode toggle) */}
          <button
            className={`fm-btn ${downloadMode ? 'fm-btn-download-active' : ''}`}
            onClick={handleDownloadClick}
            disabled={!cwd}
            title={t('fm.download')}
          >
            <IconDownload />
          </button>

          {/* 4. Upload */}
          <button className="fm-btn" onClick={handleUpload} title={t('fm.upload')}>
            <IconUpload />
          </button>

          {/* 5+6. New folder / New file (shared click-outside area) */}
          <div ref={createAreaRef} className="flex items-center" style={{ gap: 'inherit' }}>
            <div className="fm-search-wrap">
              <button className="fm-btn" onClick={() => openCreate('folder')} disabled={!cwd} title={t('fm.newFolder')}>
                <IconFolderPlus />
              </button>
              {createOpen === 'folder' && (
                <input
                  ref={createInputRef}
                  className="fm-search"
                  placeholder={t('fm.createNamePlaceholder')}
                  value={createName}
                  onChange={(e) => setCreateName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') submitCreate()
                    if (e.key === 'Escape') closeCreate()
                  }}
                  autoFocus
                />
              )}
            </div>
            <div className="fm-search-wrap">
              <button className="fm-btn" onClick={() => openCreate('file')} disabled={!cwd} title={t('fm.newFile')}>
                <IconFilePlus />
              </button>
              {createOpen === 'file' && (
                <input
                  ref={createInputRef}
                  className="fm-search"
                  placeholder={t('fm.createNamePlaceholder')}
                  value={createName}
                  onChange={(e) => setCreateName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') submitCreate()
                    if (e.key === 'Escape') closeCreate()
                  }}
                  autoFocus
                />
              )}
            </div>
          </div>

          {/* 7. Refresh (moved to the end) */}
          <button
            className="fm-btn"
            onClick={() => {
              if (activeSearchQuery) void runSearch(activeSearchQuery)
              else fetchFiles()
            }}
            title={t('fm.refresh')}
          >
            <IconRefresh />
          </button>
        </div>
      </div>

      {cwd && (
        <div style={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
          <div
            ref={bcRef}
            className="fm-breadcrumb"
            style={{ direction: bcOverflow ? 'rtl' : 'ltr', flex: 1, minWidth: 0 }}
            title={cwd}
          >
            {/* POSIX root segment: clickable leading "/" → navigate to '/' (also renders at cwd === '/'); Windows drive segment already is the root. Must stay first in DOM order to display before the segments. */}
            {!isWinPath && (
              <span
                key="bc-root"
                className={`fm-bc-seg ${dropTarget === '/' ? 'fm-bc-seg-drop' : ''}`}
                data-drop-path="/"
                onClick={(e) => { e.stopPropagation(); navigateTo('/') }}
              >/
              </span>
            )}
            {bcItems.flatMap((item, i) => [
              // No separator before the first segment: on Windows it is the drive
              // ("G:/Codes", not "/G:/Codes"); on POSIX the root "/" segment above
              // already renders the leading slash.
              ...(i === 0 ? [] : [<span key={`sep-${item.path}`} className="fm-bc-sep">/</span>]),
              <span key={item.path} className={`fm-bc-seg ${dropTarget === item.path ? 'fm-bc-seg-drop' : ''}`} data-drop-path={item.path} onClick={(e) => { e.stopPropagation(); navigateTo(item.path); }}>{item.name}</span>
            ])}
          </div>
          {isOutsideWorkspace && (
            <span
              className="fm-warning-icon"
              title={t('fm.outOfWorkspace')}
              style={{ marginLeft: 6, color: 'var(--warning)', cursor: 'help', flexShrink: 0 }}
            >
              <IconWarning width={14} height={14} />
            </span>
          )}
        </div>
      )}

      <div
        ref={fileDragTableRef}
        className={`fm-table-wrap ${dragOver ? 'fm-drag-over' : ''}`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {!loading && activeSearchQuery && (
          <div className="fm-search-results-bar">
            <span>
              {t('fm.searchResults', { query: activeSearchQuery, count: files.length })}
              {searchTruncated ? ` · ${t('fm.searchTruncated')}` : ''}
            </span>
            <button className="fm-search-clear" onClick={clearSearch}>
              {t('fm.clearSearch')}
            </button>
          </div>
        )}
        {!loading && files.length > 0 && fileListTruncated && (
          <div className="fm-truncated-bar">
            <span>{t('fm.listTruncated', { shown: files.length, total: fileListTotal })}</span>
            <button className="fm-truncated-action" onClick={handleLoadAllFiles}>
              {t('fm.loadAll')}
            </button>
          </div>
        )}
        {!fmSource ? (
          <div className="fm-empty">
            <span className="fm-empty-icon"><IconFolderOpen width={32} height={32} style={{ color: 'var(--accent)', filter: 'drop-shadow(0 0 10px rgba(167,139,250,0.4))' }} /></span>
            <span>{t('fm.selectSessionFirst')}</span>
          </div>
        ) : loading ? (
          <div className="fm-empty">{t('fm.loading')}</div>
        ) : files.length === 0 ? (
          <div className="fm-empty">
            <span className="fm-empty-icon"><IconFolderOpen width={32} height={32} style={{ color: 'var(--accent)', filter: 'drop-shadow(0 0 10px rgba(167,139,250,0.4))' }} /></span>
            <span>{activeSearchQuery ? t('fm.searchNoResults') : t('fm.emptyDir')}</span>
            {!activeSearchQuery && <span className="fm-empty-hint">{t('fm.dragHint')}</span>}
          </div>
        ) : (
          <div
            ref={fileListScrollRef}
            className="fm-table-scroll"
            style={{ flex: '1 1 0', minHeight: 0, overflow: 'auto' }}
            onScroll={handleFileListScroll}
          >
            {/* 自适应模式给 table 显式宽度，让 table-layout: fixed 真正生效
                （列宽由 JS 精确分配、总宽=容器宽，窄面板下按优先级压缩而非
                溢出被 sticky 遮挡，X17）；手动态保持无宽度的 auto 布局，
                D5 的「调列不互挤」行为不变。 */}
            <table
              className={`${nameColAuto ? 'fm-table fm-table-fit' : 'fm-table'}${hoverCapable ? ' fm-actions-overlay' : ''}`}
              style={nameColAuto ? { width: '100%' } : undefined}
            >
              <colgroup>
                {downloadMode && <col style={{ width: 32 }} />}
                <col ref={(el) => { colRefs.current.name = el }} style={{ width: colWidths.name }} />
                <col ref={(el) => { colRefs.current.mtime = el }} style={{ width: colWidths.mtime }} />
                <col ref={(el) => { colRefs.current.size = el }} style={{ width: colWidths.size }} />
                <col style={{ width: actionsColWidth }} />
              </colgroup>
              <thead>
                <tr>
                  {downloadMode && (
                  <th className="fm-checkbox-cell">
                    <input
                      type="checkbox"
                      className="fm-checkbox"
                      checked={files.length > 0 && checked.size === files.length}
                      ref={(el) => {
                        if (el) el.indeterminate = checked.size > 0 && checked.size < files.length
                      }}
                      onChange={handleSelectAllToggle}
                    />
                  </th>
                  )}
                  <th>
                    <span className="fm-th-sort" onClick={() => handleSort('name')}>
                      {t('fm.name')} <SortIndicator col="name" sortKey={sortKey} sortDesc={sortDesc} />
                    </span>
                    <span className="fm-th-resize" onMouseDown={(e) => handleResizeStart('name', e)} onTouchStart={(e) => handleResizeStart('name', e)} />
                  </th>
                  <th>
                    <span className="fm-th-sort" onClick={() => handleSort('mtime')}>
                      {t('fm.lastModified')} <SortIndicator col="mtime" sortKey={sortKey} sortDesc={sortDesc} />
                    </span>
                    <span className="fm-th-resize" onMouseDown={(e) => handleResizeStart('mtime', e)} onTouchStart={(e) => handleResizeStart('mtime', e)} />
                  </th>
                  <th>
                    <span className="fm-th-sort" onClick={() => handleSort('size')}>
                      {t('fm.size')} <SortIndicator col="size" sortKey={sortKey} sortDesc={sortDesc} />
                    </span>
                    <span className="fm-th-resize" onMouseDown={(e) => handleResizeStart('size', e)} onTouchStart={(e) => handleResizeStart('size', e)} />
                  </th>
                  <th className="fm-th-actions">{t('fm.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {fileWindow.topPad > 0 && (
                  <tr className="fm-spacer-row" aria-hidden="true">
                    <td colSpan={fileColumnCount} style={{ height: fileWindow.topPad }} />
                  </tr>
                )}
                {visibleFiles.map((f) => {
                  const fullPath = entryPath(f)
                  const isDir = isDirEntry(f.path_type)
                  const isEditing = editingName === fullPath
                  const isSel = selected.has(fullPath)
                  const isChecked = checked.has(fullPath)
                  // 搜索结果按相对路径展示父目录；目录列表没有 rel_path，不渲染
                  const relDir = f.rel_path?.includes('/')
                    ? f.rel_path.slice(0, f.rel_path.lastIndexOf('/'))
                    : ''
                  return (
                    <tr
                      key={fullPath}
                      className={`${isSel ? 'fm-tr-selected' : ''} ${dropTarget === fullPath ? 'fm-drop-target' : ''}`}
                      data-drop-path={isDir ? fullPath : undefined}
                      onClick={(e) => handleRowClick(f, e)}
                      onContextMenu={(e) => {
                        // 行内改名进行中：不拦原生菜单（输入框里要能右键粘贴），
                        // 也不弹动作菜单（它的「重命名」会重入编辑态）。
                        if (editingName) return
                        e.preventDefault()
                        e.stopPropagation()
                        openRowMenu({ x: e.clientX, y: e.clientY }, f)
                      }}
                      onTouchStart={(e) => {
                        longPressEntryRef.current = f
                        onRowTouchStart(e)
                      }}
                      onTouchMove={onRowTouchMove}
                      onTouchEnd={onRowTouchEnd}
                      onTouchCancel={onRowTouchCancel}
                      onDoubleClick={(e) => handleRowDoubleClick(f, e)}
                    >
                      {downloadMode && (
                      <td className="fm-checkbox-cell">
                        <input
                          type="checkbox"
                          className="fm-checkbox"
                          checked={isChecked}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => handleCheckboxToggle(fullPath)}
                        />
                      </td>
                      )}
                      <td className="fm-td-name">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, overflow: 'hidden' }}>
                          <span className="fm-drag-handle" onPointerDown={(e) => handleFileDragStart(e, f)}><FileIcon entry={f} /></span>
                          {isEditing ? (
                            <input
                              className="fm-edit-input"
                              value={editValue}
                              onChange={(e) => setEditValue(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') commitRename()
                                if (e.key === 'Escape') setEditingName(null)
                              }}
                              onBlur={commitRename}
                              autoFocus
                              onClick={(e) => e.stopPropagation()}
                            />
                          ) : (
                            <>
                              <span className="fm-name-text" title={f.rel_path ?? f.name}>{f.name}</span>
                              {relDir && <span className="fm-search-relpath" title={f.rel_path}>{relDir}</span>}
                            </>
                          )}
                        </div>
                      </td>
                      {/* 容器 direction:rtl 只为左侧省略号；bdi 隔离避免日期中的 - : 被 bidi 重排 */}
                      <td className="fm-td-time" title={formatTime(f.mtime)}><bdi dir="ltr">{formatTime(f.mtime)}</bdi></td>
                      <td className="fm-td-size" title={isDir ? undefined : formatSize(f.size)}>{isDir ? '-' : formatSize(f.size)}</td>
                      <td className="fm-td-actions-cell">
                        {/* 触屏：常驻列（无 hover，隐藏即不可达）。桌面
                            （.fm-actions-overlay）：零宽 sticky 单元格，组内图标在
                            hover / focus-within 时浮在行右缘，宽度全部让给名称列。 */}
                        <div className="fm-act-group">
                          <button
                            type="button"
                            className="fm-act-icon"
                            title={`${t('fm.copyPath')}\n${fullPath}`}
                            aria-label={t('fm.copyPath')}
                            onClick={(e) => { e.stopPropagation(); void handleCopyPath(fullPath) }}
                          >
                            <IconCopy />
                          </button>
                          {/* 行内编辑入口。三态：
                            - 可编辑 → 可点图标
                            - 文件但超 MAX_INLINE_EDIT_BYTES → 退让图标 + 说明为何不可用
                            - 目录 → 不渲染（目录没有「内容」可编辑，其 size 语义是条目数；
                              若渲染禁用态会用「文件较大」解释一个不是文件的行，事实错误）
                            图标用 IconFileEdit（文档+铅笔）而非 rename 的 IconPencil：
                            语义不同（改内容 vs 改文件名），且两者形态必须可分辨
                            ——相邻按钮同形会让用户只能靠 tooltip 区分。 */}
                          {!isDir && canInlineEdit(f.size, f.path_type) && (
                            <button
                              type="button"
                              className="fm-act-icon"
                              title={t('fm.edit')}
                              aria-label={t('fm.edit')}
                              onClick={(e) => { e.stopPropagation(); setSelected(new Set([fullPath])); handleEditFile(fullPath) }}
                            >
                              <IconFileEdit />
                            </button>
                          )}
                          {!isDir && !canInlineEdit(f.size, f.path_type) && (
                            <span
                              className="fm-act-icon fm-act-icon-disabled"
                              role="img"
                              title={t('fm.editTooLarge', { size: formatSize(f.size) })}
                              aria-label={t('fm.editTooLarge', { size: formatSize(f.size) })}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <IconFileEdit />
                            </span>
                          )}
                          <button
                            type="button"
                            className="fm-act-icon"
                            title={t('fm.rename')}
                            aria-label={t('fm.rename')}
                            onClick={(e) => { e.stopPropagation(); setSelected(new Set([fullPath])); startRename(fullPath) }}
                          >
                            <IconPencil />
                          </button>
                          <button
                            type="button"
                            className="fm-act-icon fm-act-icon-danger"
                            title={t('fm.delete')}
                            aria-label={t('fm.delete')}
                            onClick={(e) => { e.stopPropagation(); triggerBump(e.currentTarget); setSelected(new Set([fullPath])); handleDelete(new Set([fullPath])) }}
                          >
                            <IconTrash />
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
                {fileWindow.bottomPad > 0 && (
                  <tr className="fm-spacer-row" aria-hidden="true">
                    <td colSpan={fileColumnCount} style={{ height: fileWindow.bottomPad }} />
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {dragPreview.visible && (
        <div
          className="fm-drag-preview"
          style={{ transform: `translate(${dragPreview.x / (uiZoom / 100)}px, ${dragPreview.y / (uiZoom / 100)}px)` }}
        >
          <span className="fm-drag-preview-icon">
            {dragPreview.icon === 'folder' && <FolderSprite size={14} />}
            {dragPreview.icon === 'file' && <FileSprite size={14} />}
            {dragPreview.icon === 'code' && <FileCodeSprite size={14} />}
            {dragPreview.icon === 'multi' && <FolderSprite size={14} />}
          </span>
          <span className="fm-drag-preview-label">
            {dragPreview.names.length === 1 ? dragPreview.names[0] : `${dragPreview.names.length} items`}
          </span>
        </div>
      )}

      {/* 越界写入确认：当前目录超出 workspace 边界，写操作需显式放行（请求带 allow_escape=true） */}
      <ConfirmDialog
        open={pendingOutsideAction !== null}
        onClose={() => setPendingOutsideAction(null)}
        onConfirmWithChecked={handleOutsideConfirm}
        title={t('fm.outsideConfirmTitle')}
        message={t('fm.outsideConfirmMessage')}
        checkbox={{ label: t('fm.outsideSkipCheckbox') }}
        confirmText={t('fm.outsideConfirm')}
      />
      <ContextMenu
        point={rowMenu?.point ?? null}
        items={rowMenu?.items ?? []}
        onClose={() => setRowMenu(null)}
      />
      {/* 删除确认（非越界，取代原 window.confirm） */}
      <ConfirmDialog
        open={deleteDialog !== null}
        onClose={() => setDeleteDialog(null)}
        onConfirm={handleDeleteDialogConfirm}
        title={t('fm.deleteConfirmTitle')}
        message={deleteDialog ? t('fm.confirmDelete', { count: deleteDialog.count }) : ''}
        confirmText={t('fm.delete')}
        destructive
      />
      {/* 在此打开终端：目录有归属项目（覆盖探测/当前激活）时的二次确认 */}
      <OpenTerminalConfirmDialog
        target={terminalConfirmTarget}
        onClose={() => setTerminalConfirmTarget(null)}
        onConfirm={handleTerminalConfirm}
        onCreateProject={handleTerminalConfirmCreate}
      />
      {/* 在此打开终端：目录不被任何已打开项目覆盖时的归属引导 */}
      <OpenTerminalDialog
        target={terminalDialogTarget}
        onClose={() => setTerminalDialogTarget(null)}
        onDone={handleTerminalDialogDone}
      />

      {/* File Drawer — slides up from bottom when a file is opened */}
      {(drawerFilePath || workspaceDrawerPath) && (
        <FileDrawer
          filePath={drawerFilePath ?? workspaceDrawerPath!}
          sessionId={activeSessionId ?? undefined}
          workspaceId={activeWorkspaceId ?? undefined}
          projectId={activeProjectId}
          workspaceRoot={workspaceRoot}
          onPathChange={(newPath) => {
            if (activeSessionId) setFmDrawerPath(activeSessionId, newPath, 'view')
            else setWorkspaceDrawerPath(newPath)
          }}
          onClose={() => {
            if (activeSessionId) closeFmDrawer(activeSessionId)
            else setWorkspaceDrawerPath(null)
          }}
          height={drawerHeight}
          onHeightChange={setDrawerHeight}
          onHeightCommit={commitDrawerHeight}
          fileChangeEvent={fileChangeEvent}
          initialMode={activeSessionId ? fmState.drawerMode : undefined}
        />
      )}
    </div>
  )
}
