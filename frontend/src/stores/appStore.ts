import { create } from 'zustand'
import type { PermissionTimeoutMode, Project, Session, Workspace } from '../api/client'
import { toAbsolutePath } from '../utils/path'
import { clampFileManagerWidth } from '../utils/layout'
import {
  ENGINE_PREF_STORAGE_KEY,
  readTerminalEnginePref,
  type TerminalEngine,
} from '../utils/terminalEngine'
import {
  THINKING_EFFECT_ENABLED_STORAGE_KEY,
  THINKING_EFFECT_STORAGE_KEY,
  readThinkingEffectId,
  type ThinkingEffectId,
} from '../utils/thinkingEffects'
import {
  THINKING_COLLAPSED_STORAGE_KEY,
  readThinkingCollapsedMode,
  type ThinkingCollapsedMode,
} from '../utils/thinkingCollapsed'
import {
  loadPromptNavMode,
  persistPromptNavMode,
  type PromptNavMode,
} from '../utils/promptNavMode'

// Re-export for convenience
export type { Project, Workspace, Session }

/** Default UI zoom (%). The layout applies `zoom: uiZoom / 100`, so 100 = 100%.
 *  Keep in sync with the reset button in Settings.tsx. */
export const DEFAULT_UI_ZOOM = 100

export const MIN_SIDEBAR_WIDTH = 200
export const DEFAULT_SIDEBAR_WIDTH = 256

// Disconnect / recycle timeouts (minutes). blur & idle persist via localStorage;
// acp recycle & permission timeout persist in the backend settings table
// (App bootstraps both via GET on startup; PUT hot-updates the backend).
export const MIN_DISCONNECT_MIN = 1
export const MAX_DISCONNECT_MIN = 60
export const DEFAULT_BLUR_DISCONNECT_MIN = 10
export const DEFAULT_IDLE_DISCONNECT_MIN = 15
export const DEFAULT_ACP_IDLE_RECYCLE_MIN = 5

// 权限请求超时时长（秒）。滑块全程 30 秒一档，最左档「总是」（不等待）只对自动
// 推进模式有语义（请求一出现即自动应答），故仅 auto 模式露出该档，其余模式从
// 30 秒起。档位值与后端 `acp::reaper::is_valid_perm_timeout_secs` 同源同值。
export const PERM_TIMEOUT_NEVER_SECS = 0
export const PERM_TIMEOUT_STEP_SECS = 30
export const MAX_PERM_TIMEOUT_SECS = 3600
/** 权限请求超时时长默认秒数（与后端 DEFAULT_PERM_TIMEOUT_SECS 一致 = 30 分钟）。 */
export const DEFAULT_PERM_TIMEOUT_SECS = 1800

/** Clamp a disconnect timeout (minutes) into the supported range. */
function clampDisconnectMin(n: number): number {
  return Math.max(MIN_DISCONNECT_MIN, Math.min(MAX_DISCONNECT_MIN, n))
}

/**
 * Snap a permission timeout (seconds) onto a slider notch: 「总是」档（0）原样
 * 保留，其余吸附到最近的 30 秒档并夹在上限内。非有限值回退默认（防滑块外的脏值）。
 */
export function clampPermTimeoutSecs(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_PERM_TIMEOUT_SECS
  if (n <= PERM_TIMEOUT_NEVER_SECS) return PERM_TIMEOUT_NEVER_SECS
  const snapped = Math.round(n / PERM_TIMEOUT_STEP_SECS) * PERM_TIMEOUT_STEP_SECS
  return Math.min(MAX_PERM_TIMEOUT_SECS, snapped)
}

/**
 * Read a persisted disconnect timeout (minutes). Missing, non-finite, or
 * out-of-range stored values self-heal to the fallback default.
 */
function readDisconnectMin(key: string, fallback: number): number {
  const raw = parseInt(localStorage.getItem(key) ?? '', 10)
  if (!Number.isFinite(raw) || raw < MIN_DISCONNECT_MIN || raw > MAX_DISCONNECT_MIN) {
    return fallback
  }
  return raw
}

interface FmSessionState {
  mode: 'following' | 'manual'
  manualPath: string | null // absolute path when in manual mode
  drawerPath: string | null // file path open in drawer (null = closed)
  drawerMode: 'view' | 'edit' // drawer view/edit mode
}

/** A session's FM state before the user has interacted with the panel. */
export const DEFAULT_FM_SESSION_STATE: FmSessionState = {
  mode: 'following',
  manualPath: null,
  drawerPath: null,
  drawerMode: 'view',
}

export interface AppState {
  // Layout
  sidebarOpen: boolean
  sidebarCollapsed: boolean
  fileManagerOpen: boolean
  fileManagerCollapsed: boolean
  rightPanelTab: 'files' | 'git'
  sidebarWidth: number
  fileManagerWidth: number
  /**
   * 文件管理器容器 DOM 节点，由 Layout 挂载时注册。
   *
   * DRAWER 左上角角标与布局里的竖向拖拽条分处不同子树，角标要逐帧改宽度
   * 只能直改 DOM —— 走 store 会让整棵布局（含终端/聊天面板）每帧重渲染。
   */
  fileManagerEl: HTMLDivElement | null
  setFileManagerEl: (el: HTMLDivElement | null) => void
  /** 尺寸拖拽进行中（侧栏/文件管理器竖向拖拽条、DRAWER 角标）：布局据此关掉宽度 transition */
  isResizing: boolean
  setIsResizing: (v: boolean) => void

  // Terminal
  fontSize: number

  // UI zoom (browser-level page zoom via CSS zoom)
  uiZoom: number

  // ACP chat font size (base px for ChatView content)
  chatFontSize: number

  // Keybinding
  keybindingMode: 'tmux' | 'modern'

  // Terminal behavior
  autoCopySelect: boolean

  /** 终端会话的默认引擎（设置 → 终端可调，弹窗内显式点选也会写回）。
   *  实际生效值还需过 `resolveTerminalEngine` 收敛宿主复用器可用性。 */
  defaultTerminalEngine: TerminalEngine

  /** Agent the user last created an ACP session with. null = no record yet;
   *  the modal falls back to the first agent when unset or stale. */
  lastAcpAgentId: string | null

  // Disconnect / recycle timeouts (minutes)
  blurDisconnectMin: number
  idleDisconnectMin: number
  acpIdleRecycleMin: number
  // 权限请求超时（后端 settings 表为真相源，store 仅持当前值供面板渲染）
  // 时长单位是秒（`acp_perm_timeout_secs`）：0 = 「总是」档，见 PERM_TIMEOUT_NEVER_SECS。
  permTimeoutMode: PermissionTimeoutMode
  permTimeoutSecs: number

  // Data
  projects: Project[]
  worktrees: Record<string, Workspace[]> // keyed by project_id
  sessions: Record<string, Session[]> // keyed by project_id
  // 归档会话（跨项目全局列表，GET /sessions/archived）。与项目切片分离：
  // 默认列表服务端已排除归档行，SessionView 据此兜底解析只读查看的活跃会话。
  archivedSessions: Session[]
  activeProjectId: string | null
  activeWorkspaceId: string | null // worktree id
  activeSessionId: string | null
  activeExternalSession: string | null // tmux session name (not in DB yet)

  // Per-workspace terminal memory: workspaceId → last active sessionId
  workspaceSessionMemory: Record<string, string>

  // FM session states
  fmSessionStates: Record<string, FmSessionState>

  // Connection
  connected: boolean
  /**
   * Per-terminal disconnect flag, decoupled from the global `connected`
   * (which is driven by the Sidebar health poll and only reflects whether
   * the backend is reachable). This is set true only when the *terminal's
   * own* WebSocket/xterm instance is torn down (blur/idle disconnect,
   * ws onclose/onerror), and cleared on a successful terminal WS open.
   * The reconnect overlay keys off this so the Sidebar health poll can't
   * silently hide it.
   */
  terminalDisconnected: boolean

  /**
   * Terminal multiplexer name reported by the backend (`/system/info`):
   * "tmux" on unix, "psmux" on Windows. Display-only — API fields and
   * runtime_kind stay 'tmux' regardless of platform.
   */
  multiplexer: string

  /**
   * Whether the multiplexer (tmux/psmux) is actually usable on the backend
   * host (`/system/multiplexer` probe). Gates the tmux engine option in the
   * create-session modal and the sidebar external-sessions section (both are
   * tmux-only capabilities). Default false until the probe resolves — a
   * pty-only host never flickers tmux UI.
   */
  multiplexerAvailable: boolean
  setMultiplexerAvailable: (v: boolean) => void

  /** Registered sendData from the active terminal for cross-component access. */
  terminalSendData: ((data: string) => void) | null
  setTerminalSendData: (fn: ((data: string) => void) | null) => void

  // Mobile
  isMobile: boolean
  activeTab: 'terminal' | 'files' | 'sessions'
  mobileGestureEnabled: boolean
  mobileHapticEnabled: boolean
  mobileFontSize: number
  mobileLastTab: string

  // Auth
  authState: 'loading' | 'authenticated' | 'unauthenticated'
  authVersion: number
  /** Password-verification master switch (mirrors backend settings.auth_enabled). */
  authEnabled: boolean
  setAuthState: (state: AppState['authState']) => void
  setAuthEnabled: (v: boolean) => void

  // Settings panel
  settingsOpen: boolean
  tmuxCheatsheetOpen: boolean
  agentHistoryOpen: boolean
  immersiveMode: boolean
  pixelAnimationsEnabled: boolean
  /** ACP 等待特效（消息流底部等待指示器）总开关，默认开。 */
  thinkingEffectEnabled: boolean
  /** 等待特效样式（注册表见 utils/thinkingEffects.ts），默认乱码流。 */
  thinkingEffectId: ThinkingEffectId
  soundEnabled: boolean
  soundCoinEnabled: boolean
  soundStompEnabled: boolean
  soundPingEnabled: boolean
  /**
   * 浏览器桌面通知开关（`Notification` API）。
   *
   * 存 localStorage 而非 settings 表（D8）：通知权限本身是**浏览器级**状态，
   * 跨设备无法共享，落库没有语义优势；且落表要 X11（settings 共享读写助手）前置。
   *
   * 语义是**用户意图**（想不想收桌面通知），不是「现在能不能收」——后者由
   * 浏览器权限决定，在设置面板里如实展示为独立状态行（见
   * `components/Settings/DesktopNotificationSection.tsx`）。默认关：开启要走
   * 浏览器权限弹窗，属于必须显式 opt-in 的能力。
   */
  desktopNotificationEnabled: boolean
  crtScanlines: boolean
  parchmentTextureEnabled: boolean
  /** Pixel display font (BETA). Off = pixel text falls back to reader font;
   *  the top bar row (logo + panel title bars) stays pixel regardless. */
  pixelFontEnabled: boolean
  /** Expand thinking blocks in chat by default (ON = visible, OFF = collapsed). */
  expandThinking: boolean
  /** What a collapsed thinking block shows (only meaningful when `expandThinking`
   *  is OFF): 'hide' = no thinking content at all (the pre-setting behaviour),
   *  'brief' = one live line of the raw streamed thought under the header. */
  thinkingCollapsedMode: ThinkingCollapsedMode
  /** Expand tool-call blocks in chat by default (ON = visible, OFF = collapsed). */
  expandToolCalls: boolean
  /** ACP 提问导航形态：书签栏 / 顶部「上次输入」卡片 / 关闭（单一真源见
   *  `utils/promptNavMode.ts`，三态互斥）。 */
  promptNavMode: PromptNavMode
  /** Expand all session-hosting worktrees in the sidebar (ON = all expanded, OFF = focused worktree only). */
  expandAllSessions: boolean

  // Actions
  toggleSidebar: () => void
  toggleSidebarCollapsed: () => void
  toggleFileManager: () => void
  toggleFileManagerCollapsed: () => void
  toggleSettings: () => void
  toggleTmuxCheatsheet: () => void
  toggleAgentHistory: () => void
  setSidebarWidth: (w: number) => void
  setFileManagerWidth: (w: number) => void
  setFontSize: (s: number) => void
  setUiZoom: (z: number) => void
  setChatFontSize: (s: number) => void
  setKeybindingMode: (mode: 'tmux' | 'modern') => void
  setAutoCopySelect: (v: boolean) => void
  setDefaultTerminalEngine: (engine: TerminalEngine) => void
  setLastAcpAgentId: (agentId: string) => void
  setBlurDisconnectMin: (n: number) => void
  setIdleDisconnectMin: (n: number) => void
  setAcpIdleRecycleMin: (n: number) => void
  setPermTimeoutMode: (mode: PermissionTimeoutMode) => void
  setPermTimeoutSecs: (n: number) => void
  setProjects: (p: Project[]) => void
  setWorktrees: (projectId: string, ws: Workspace[]) => void
  setSessions: (projectId: string, sessions: Session[]) => void
  setArchivedSessions: (sessions: Session[]) => void
  // ACP 进程存活状态由后端 WS 事件驱动即时更新（替代 3 秒轮询）。
  setAcpProcessAlive: (sessionId: string, alive: boolean) => void
  setActiveProject: (id: string | null) => void
  setActiveWorkspace: (id: string | null) => void
  setActiveSession: (id: string | null) => void
  setActiveExternalSession: (name: string | null) => void
  /**
   * Activate a session in one atomic update: clears any active external
   * session, sets the active session, and (if a workspace is active)
   * remembers the session for that workspace. Use this whenever a user
   * picks a session (clicking the sidebar, just-created session, etc.)
   * — sites that need side-effects (e.g. attention notifications) can
   * call those *after* this returns.
   *
   * Exception: an ARCHIVED session (present in `archivedSessions`) is a
   * read-only history view — only `activeSessionId` is set in memory. The
   * persisted slots (`omniterm_active_session` localStorage key +
   * `workspaceSessionMemory`) stay untouched so browsing archived history
   * can't displace the session the user actually works in; those slots are
   * claimed only when the session is back in the default list (after
   * manual unarchive) and activated from there.
   *
   * @param opts.switchTab 移动端点击会话行时传 true：把底部 tab 条切到内容面板。
   *   不传则只换会话、保持当前面板（状态栏滑动等路径依赖这一点）。
   */
  activateSession: (sessionId: string, opts?: { switchTab?: boolean }) => void
  setConnected: (v: boolean) => void
  setTerminalDisconnected: (v: boolean) => void
  setMultiplexer: (v: string) => void
  setIsMobile: (v: boolean) => void
  setActiveTab: (tab: AppState['activeTab']) => void
  setRightPanelTab: (tab: AppState['rightPanelTab']) => void
  setMobileGestureEnabled: (v: boolean) => void
  setMobileHapticEnabled: (v: boolean) => void
  setMobileFontSize: (s: number) => void
  setImmersiveMode: (v: boolean) => void
  setPixelAnimationsEnabled: (v: boolean) => void
  setThinkingEffectEnabled: (v: boolean) => void
  setThinkingEffectId: (id: ThinkingEffectId) => void
  setSoundEnabled: (v: boolean) => void
  setSoundCoinEnabled: (v: boolean) => void
  setSoundStompEnabled: (v: boolean) => void
  setSoundPingEnabled: (v: boolean) => void
  setDesktopNotificationEnabled: (v: boolean) => void
  setCrtScanlines: (v: boolean) => void
  setParchmentTextureEnabled: (v: boolean) => void
  setExpandThinking: (v: boolean) => void
  setThinkingCollapsedMode: (v: ThinkingCollapsedMode) => void
  setExpandToolCalls: (v: boolean) => void
  setPromptNavMode: (mode: PromptNavMode) => void
  setExpandAllSessions: (v: boolean) => void
  setPixelFontEnabled: (v: boolean) => void

  // Workspace switching (batched update, replaces 3-4 separate set* calls)
  switchWorkspace: (project: Project, workspace: Workspace) => void

  // Workspace session memory
  setWorkspaceSession: (workspaceId: string, sessionId: string) => void
  clearWorkspaceSession: (workspaceId: string) => void

  // FM session actions
  setFmSessionMode: (sessionId: string, mode: 'following' | 'manual') => void
  setFmManualPath: (sessionId: string, path: string | null) => void
  resetFmToFollowing: (sessionId: string) => void
  setFmDrawerPath: (sessionId: string, path: string | null, mode?: 'view' | 'edit') => void
  /**
   * Open a file or navigate to a directory reported from outside the FileManager.
   * If `isDirectory` is true, navigates the FileManager list to `reportedPath`.
   * Otherwise opens the file in the drawer.
   */
  revealPathInFileManager: (sessionId: string, reportedPath: string, isDirectory?: boolean) => void
  closeFmDrawer: (sessionId: string) => void
}

export const useAppStore = create<AppState>((set, get) => ({
  sidebarOpen: true,
  sidebarCollapsed: false,
  fileManagerOpen: true,
  fileManagerCollapsed: false,
  rightPanelTab: (localStorage.getItem('omniterm_right_panel_tab') as AppState['rightPanelTab']) || 'files',
  sidebarWidth: (() => {
    const fallback = Math.max(DEFAULT_SIDEBAR_WIDTH, Math.floor((typeof window !== 'undefined' ? window.innerWidth : 1920) / 8))
    const stored = parseInt(localStorage.getItem('omniterm_sidebar_width') || String(fallback))
    // 旧版本默认 160 留下的过窄存档值自愈到合法区间
    return Number.isFinite(stored) ? Math.max(MIN_SIDEBAR_WIDTH, stored) : fallback
  })(),
  // 存档值缺失/损坏时取视口 7/24；钳制复用 clampFileManagerWidth，
  // 窗口变窄后遗留的超宽存档值会自愈回合法区间（与拖拽共用上下界）。
  fileManagerWidth: (() => {
    const fallback = Math.floor((typeof window !== 'undefined' ? window.innerWidth : 1920) * 7 / 24)
    const stored = parseInt(localStorage.getItem('omniterm_fm_width') ?? '')
    return clampFileManagerWidth(Number.isFinite(stored) ? stored : fallback)
  })(),
  fileManagerEl: null,
  isResizing: false,
  fontSize: parseInt(localStorage.getItem('omniterm_font_size') || '14'),
  // Read persisted zoom; fall back to default if missing OR corrupted (e.g. a
  // previously-written 'NaN' is truthy and parses to NaN, so the `||` above
  // would not catch it). Non-finite values self-heal instead of breaking layout.
  uiZoom: (() => {
    const raw = parseInt(localStorage.getItem('omniterm_ui_zoom') ?? String(DEFAULT_UI_ZOOM))
    return Number.isFinite(raw) ? raw : DEFAULT_UI_ZOOM
  })(),
  chatFontSize: parseInt(localStorage.getItem('omniterm_chat_font_size') || '13'),
  keybindingMode: (localStorage.getItem('omniterm_keybinding_mode') as 'tmux' | 'modern') || 'tmux',
  autoCopySelect: localStorage.getItem('omniterm_auto_copy_select') !== 'false',
  // 只认白名单字面量，新键缺失时继承旧「上次使用」键，都未命中则用默认引擎
  defaultTerminalEngine: readTerminalEnginePref(),
  // agent id 是后端生成的字符串，无法枚举合法值——只挡空串；失效 id 由消费方对照当前列表回落
  lastAcpAgentId: localStorage.getItem('omniterm_last_acp_agent') || null,
  blurDisconnectMin: readDisconnectMin('omniterm_blur_disconnect_min', DEFAULT_BLUR_DISCONNECT_MIN),
  idleDisconnectMin: readDisconnectMin('omniterm_idle_disconnect_min', DEFAULT_IDLE_DISCONNECT_MIN),
  // In-memory mirror of the backend setting (App bootstrap GETs the persisted
  // value; no localStorage — the settings table is the source of truth).
  acpIdleRecycleMin: DEFAULT_ACP_IDLE_RECYCLE_MIN,
  permTimeoutMode: 'abort' as PermissionTimeoutMode,
  permTimeoutSecs: DEFAULT_PERM_TIMEOUT_SECS,
  terminalSendData: null as ((data: string) => void) | null,

  projects: [],
  worktrees: {},
  sessions: {},
  archivedSessions: [],
  activeProjectId: localStorage.getItem('omniterm_active_project') || null,
  activeWorkspaceId: localStorage.getItem('omniterm_active_workspace') || null,
  activeSessionId: localStorage.getItem('omniterm_active_session') || null,
  activeExternalSession: null,

  workspaceSessionMemory: (() => {
    try {
      return JSON.parse(localStorage.getItem('omniterm_ws_session_memory') || '{}')
    } catch {
      return {}
    }
  })(),

  fmSessionStates: {},

  authState: 'loading' as const,
  authVersion: 0,
  authEnabled: true,

  connected: false,
  terminalDisconnected: false,
  multiplexer: 'tmux',
  multiplexerAvailable: false,
  isMobile: typeof window !== 'undefined' ? window.matchMedia('(max-width: 768px)').matches : false,
  activeTab: (localStorage.getItem('omniterm_mobile_last_tab') as AppState['activeTab']) || 'terminal',
  mobileGestureEnabled: localStorage.getItem('omniterm_mobile_gesture_enabled') !== 'false',
  mobileHapticEnabled: localStorage.getItem('omniterm_mobile_haptic_enabled') !== 'false',
  mobileFontSize: parseInt(localStorage.getItem('omniterm_mobile_font_size') || '13'),
  mobileLastTab: localStorage.getItem('omniterm_mobile_last_tab') || 'terminal',
  settingsOpen: false,
  tmuxCheatsheetOpen: false,
  agentHistoryOpen: false,
  immersiveMode: false,  // Disabled by default - feature not yet verified
  pixelAnimationsEnabled: localStorage.getItem('omniterm_pixel_animations') === 'true',
  // 默认开：只有显式存过 'false' 才关闭（与 autoCopySelect / parchmentTexture 同口径）。
  thinkingEffectEnabled: localStorage.getItem(THINKING_EFFECT_ENABLED_STORAGE_KEY) !== 'false',
  thinkingEffectId: readThinkingEffectId(),
  soundEnabled: localStorage.getItem('omniterm_sound_enabled') === 'true',
  soundCoinEnabled: localStorage.getItem('omniterm_sound_coin_enabled') !== 'false',
  soundStompEnabled: localStorage.getItem('omniterm_sound_stomp_enabled') !== 'false',
  soundPingEnabled: localStorage.getItem('omniterm_sound_ping_enabled') !== 'false',
  desktopNotificationEnabled: localStorage.getItem('omniterm_desktop_notification') === 'true',
  crtScanlines: localStorage.getItem('omniterm_crt_scanlines') === 'true',
  expandThinking: localStorage.getItem('omniterm_expand_thinking') === 'true',
  thinkingCollapsedMode: readThinkingCollapsedMode(),
  expandToolCalls: localStorage.getItem('omniterm_expand_tool_calls') === 'true',
  // 默认书签栏；旧布尔键 `omniterm_last_prompt_card` 在 load 时迁移（见 utils/promptNavMode.ts）。
  promptNavMode: loadPromptNavMode(),
  expandAllSessions: localStorage.getItem('omniterm_expand_all_sessions') === 'true',
  parchmentTextureEnabled: localStorage.getItem('omniterm_parchment_texture') !== 'false',
  // Default off: first-run users get the uniform reader font (BETA opt-in).
  pixelFontEnabled: localStorage.getItem('omniterm_pixel_font') === 'true',

  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
  toggleSidebarCollapsed: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
  toggleFileManager: () => set((s) => ({ fileManagerOpen: !s.fileManagerOpen })),
  toggleFileManagerCollapsed: () => set((s) => ({ fileManagerCollapsed: !s.fileManagerCollapsed })),
  setRightPanelTab: (tab) => {
    localStorage.setItem('omniterm_right_panel_tab', tab)
    set({ rightPanelTab: tab })
  },
  toggleSettings: () => set((s) => ({ settingsOpen: !s.settingsOpen, tmuxCheatsheetOpen: false })),
  toggleTmuxCheatsheet: () => set((s) => ({ tmuxCheatsheetOpen: !s.tmuxCheatsheetOpen, settingsOpen: false })),
  // 三个底部弹面板互斥（开 A 关 B/C），照 toggleSettings / toggleTmuxCheatsheet。
  toggleAgentHistory: () =>
    set((s) => ({ agentHistoryOpen: !s.agentHistoryOpen, settingsOpen: false, tmuxCheatsheetOpen: false })),

  setSidebarWidth: (w) => set({ sidebarWidth: w }),

  setFileManagerWidth: (w) => set({ fileManagerWidth: w }),

  setFileManagerEl: (el) => set({ fileManagerEl: el }),

  setIsResizing: (v) => set({ isResizing: v }),

  setFontSize: (s) => {
    const clamped = Math.max(10, Math.min(24, s))
    localStorage.setItem('omniterm_font_size', String(clamped))
    set({ fontSize: clamped })
  },

  setUiZoom: (z) => {
    // Guard against non-finite input (e.g. undefined/NaN) so we never persist a
    // 'NaN' string that would later poison the layout. Clamp only valid numbers.
    if (!Number.isFinite(z)) return
    const clamped = Math.max(50, Math.min(200, z))
    localStorage.setItem('omniterm_ui_zoom', String(clamped))
    set({ uiZoom: clamped })
  },

  setChatFontSize: (s) => {
    const clamped = Math.max(10, Math.min(20, s))
    localStorage.setItem('omniterm_chat_font_size', String(clamped))
    set({ chatFontSize: clamped })
  },

  setKeybindingMode: (mode) => {
    localStorage.setItem('omniterm_keybinding_mode', mode)
    set({ keybindingMode: mode })
  },

  setAutoCopySelect: (v) => {
    localStorage.setItem('omniterm_auto_copy_select', String(v))
    set({ autoCopySelect: v })
  },

  setDefaultTerminalEngine: (engine) => {
    localStorage.setItem(ENGINE_PREF_STORAGE_KEY, engine)
    set({ defaultTerminalEngine: engine })
  },

  setLastAcpAgentId: (agentId) => {
    localStorage.setItem('omniterm_last_acp_agent', agentId)
    set({ lastAcpAgentId: agentId })
  },

  setBlurDisconnectMin: (n) => {
    const clamped = clampDisconnectMin(n)
    localStorage.setItem('omniterm_blur_disconnect_min', String(clamped))
    set({ blurDisconnectMin: clamped })
  },

  setIdleDisconnectMin: (n) => {
    const clamped = clampDisconnectMin(n)
    localStorage.setItem('omniterm_idle_disconnect_min', String(clamped))
    set({ idleDisconnectMin: clamped })
  },

  // In-memory only — no localStorage write.
  setAcpIdleRecycleMin: (n) => {
    set({ acpIdleRecycleMin: clampDisconnectMin(n) })
  },

  // 权限请求超时：后端持久化 + 热更新，store 只作面板镜像（App 启动时 GET 回填）。
  setPermTimeoutMode: (mode) => {
    set({ permTimeoutMode: mode })
  },

  setPermTimeoutSecs: (n) => {
    set({ permTimeoutSecs: clampPermTimeoutSecs(n) })
  },

  setExpandThinking: (v) => {
    localStorage.setItem('omniterm_expand_thinking', String(v))
    set({ expandThinking: v })
  },

  // 思考块收起态档位：与 expandThinking 各自独立——开时块恒展开，档位无语义
  // （设置面板此时不渲染该行）；关时由它决定收起态显示什么。
  setThinkingCollapsedMode: (mode) => {
    localStorage.setItem(THINKING_COLLAPSED_STORAGE_KEY, mode)
    set({ thinkingCollapsedMode: mode })
  },

  setExpandToolCalls: (v) => {
    localStorage.setItem('omniterm_expand_tool_calls', String(v))
    set({ expandToolCalls: v })
  },

  setPromptNavMode: (mode) => {
    persistPromptNavMode(mode)
    set({ promptNavMode: mode })
  },

  setExpandAllSessions: (v) => {
    localStorage.setItem('omniterm_expand_all_sessions', String(v))
    set({ expandAllSessions: v })
  },

  setTerminalSendData: (fn) => set({ terminalSendData: fn }),

  setProjects: (projects) => set({ projects }),
  setWorktrees: (projectId, ws) =>
    set((s) => ({ worktrees: { ...s.worktrees, [projectId]: ws } })),
  setSessions: (projectId, sessions) =>
    set((s) => ({ sessions: { ...s.sessions, [projectId]: sessions } })),
  setArchivedSessions: (archivedSessions) => set({ archivedSessions }),
  setAcpProcessAlive: (sessionId, alive) =>
    set((s) => {
      const next: Record<string, Session[]> = {}
      for (const [pid, list] of Object.entries(s.sessions)) {
        next[pid] = list.map((x) =>
          x.id === sessionId ? { ...x, acp_process_alive: alive } : x,
        )
      }
      return { sessions: next }
    }),
  setActiveProject: (id) => {
    if (id) localStorage.setItem('omniterm_active_project', id)
    else localStorage.removeItem('omniterm_active_project')
    set({ activeProjectId: id })
  },
  setActiveWorkspace: (id) => {
    if (id) localStorage.setItem('omniterm_active_workspace', id)
    else localStorage.removeItem('omniterm_active_workspace')
    set({ activeWorkspaceId: id })
  },
  setActiveSession: (id) => {
    if (id) localStorage.setItem('omniterm_active_session', id)
    else localStorage.removeItem('omniterm_active_session')
    set({ activeSessionId: id })
  },
  setActiveExternalSession: (name) => set({ activeExternalSession: name }),

  /**
   * Atomic session activation — see interface for contract. Batches all
   * related state + localStorage writes into one set() so subscribers
   * re-render at most once. Mirrors the pattern used by switchWorkspace.
   *
   * Resolves the session's owning project/worktree from `workspace_path` and
   * activates them together, so the sidebar worktree highlight follows the
   * focused session. Worktree resolution spans all projects — a session may
   * be registered under one project while its `workspace_path` maps to a
   * worktree of another (it renders as an orphan under the registered
   * project's main worktree, but the focused worktree should be the one its
   * path actually belongs to). When the owner can't be resolved (genuine
   * orphan / adopted external session with no matching worktree anywhere,
   * or sessions aren't loaded yet) the active project/workspace are left
   * untouched; session memory falls back to the currently active workspace
   * (legacy contract).
   */
  activateSession: (sessionId, opts) => {
    const { sessions, worktrees, activeWorkspaceId, workspaceSessionMemory, archivedSessions, isMobile } = get()

    // 移动端：点会话行的意图是「打开它」，故把底部 tab 条切到 terminal
    // 面板——那是唯一显示会话内容的面板。不切换的话用户点完还停在会话列表，
    // 要再点一次底部 tab（U11）。只有点击入口显式传 `switchTab` 才切：
    // 状态栏滑动（在 files 面板对比会话文件）等路径必须保持当前面板。
    // 桌面没有 tab 条，不触碰、也不写存档。
    const switchTab = isMobile && opts?.switchTab === true
    const mobileTabPatch = switchTab
      ? { activeTab: 'terminal' as const, mobileLastTab: 'terminal' as const }
      : {}
    if (switchTab) localStorage.setItem('omniterm_mobile_last_tab', 'terminal')

    // 归档会话 = 只读查看历史（Sidebar「已归档」区块）。查看不得抢占持久化位：
    // 不写 omniterm_active_session（刷新后恢复位）、不写 workspaceSessionMemory
    // （worktree 的「回到上次会话」位）。否则用户一个个查看归档历史时，每点一行
    // 就把当前 worktree 的会话记忆改写/擦除（prune effect 发现记忆指向已归档行会
    // 直接清除），刷新后真正在用的会话也恢复不出来。只有会话经「取消归档」回到
    // 默认列表后被正常激活，才写这些位。
    if (archivedSessions.some((s) => s.id === sessionId)) {
      set({ activeExternalSession: null, activeSessionId: sessionId, ...mobileTabPatch })
      return
    }

    localStorage.setItem('omniterm_active_session', sessionId)

    // Resolve the owning project + worktree from loaded session data. The
    // worktree lookup spans ALL projects (not just the session's registered
    // project) because a session can carry a `workspace_path` that belongs to
    // another project's worktree — such sessions render as orphans under the
    // registered project's main worktree, but focusing them should highlight
    // the worktree their path actually maps to.
    let ownerProjectId: string | null = null
    let ownerWorkspaceId: string | null = null
    for (const [pid, sessList] of Object.entries(sessions)) {
      const s = sessList.find((x) => x.id === sessionId)
      if (s) {
        ownerProjectId = pid
        for (const [wpid, wtList] of Object.entries(worktrees)) {
          const wt = (wtList || []).find((w) => w.path === s.workspace_path)
          if (wt) {
            ownerProjectId = wpid
            ownerWorkspaceId = wt.id
            break
          }
        }
        break
      }
    }

    // Memory keyed to the resolved worktree (or legacy: current active one).
    const memoryTarget = ownerWorkspaceId ?? activeWorkspaceId
    const newMemory = memoryTarget
      ? { ...workspaceSessionMemory, [memoryTarget]: sessionId }
      : workspaceSessionMemory
    if (memoryTarget) {
      localStorage.setItem('omniterm_ws_session_memory', JSON.stringify(newMemory))
    }
    if (ownerProjectId) localStorage.setItem('omniterm_active_project', ownerProjectId)
    if (ownerWorkspaceId) localStorage.setItem('omniterm_active_workspace', ownerWorkspaceId)

    set({
      activeExternalSession: null,
      activeSessionId: sessionId,
      activeProjectId: ownerProjectId ?? get().activeProjectId,
      activeWorkspaceId: ownerWorkspaceId ?? get().activeWorkspaceId,
      workspaceSessionMemory: newMemory,
      ...mobileTabPatch,
    })
  },
  setConnected: (v) => set({ connected: v }),
  setAuthState: (state) =>
    set((s) => ({ authState: state, authVersion: s.authVersion + 1 })),
  setAuthEnabled: (v) => set({ authEnabled: v }),
  setTerminalDisconnected: (v) => set({ terminalDisconnected: v }),
  setMultiplexer: (v) => set({ multiplexer: v }),
  setMultiplexerAvailable: (v) => set({ multiplexerAvailable: v }),
  setIsMobile: (v) => set({ isMobile: v }),
  setActiveTab: (tab) => {
    localStorage.setItem('omniterm_mobile_last_tab', tab)
    set({ activeTab: tab, mobileLastTab: tab })
  },
  setMobileGestureEnabled: (v) => {
    localStorage.setItem('omniterm_mobile_gesture_enabled', String(v))
    set({ mobileGestureEnabled: v })
  },
  setMobileHapticEnabled: (v) => {
    localStorage.setItem('omniterm_mobile_haptic_enabled', String(v))
    set({ mobileHapticEnabled: v })
  },
  setMobileFontSize: (s) => {
    const clamped = Math.max(12, Math.min(20, s))
    localStorage.setItem('omniterm_mobile_font_size', String(clamped))
    set({ mobileFontSize: clamped })
  },
  setImmersiveMode: (v) => {
    localStorage.setItem('omniterm_immersive_mode', String(v))
    set({ immersiveMode: v })
  },
  setPixelAnimationsEnabled: (v) => {
    localStorage.setItem('omniterm_pixel_animations', String(v))
    set({ pixelAnimationsEnabled: v })
  },
  setThinkingEffectEnabled: (v) => {
    localStorage.setItem(THINKING_EFFECT_ENABLED_STORAGE_KEY, String(v))
    set({ thinkingEffectEnabled: v })
  },
  setThinkingEffectId: (id) => {
    localStorage.setItem(THINKING_EFFECT_STORAGE_KEY, id)
    set({ thinkingEffectId: id })
  },
  setSoundEnabled: (v) => {
    localStorage.setItem('omniterm_sound_enabled', String(v))
    set({ soundEnabled: v })
  },
  setSoundCoinEnabled: (v) => {
    localStorage.setItem('omniterm_sound_coin_enabled', String(v))
    set({ soundCoinEnabled: v })
  },
  setSoundStompEnabled: (v) => {
    localStorage.setItem('omniterm_sound_stomp_enabled', String(v))
    set({ soundStompEnabled: v })
  },
  setSoundPingEnabled: (v) => {
    localStorage.setItem('omniterm_sound_ping_enabled', String(v))
    set({ soundPingEnabled: v })
  },
  setDesktopNotificationEnabled: (v) => {
    localStorage.setItem('omniterm_desktop_notification', String(v))
    set({ desktopNotificationEnabled: v })
  },
  setCrtScanlines: (v) => {
    localStorage.setItem('omniterm_crt_scanlines', String(v))
    set({ crtScanlines: v })
  },
  setParchmentTextureEnabled: (v) => {
    localStorage.setItem('omniterm_parchment_texture', String(v))
    set({ parchmentTextureEnabled: v })
  },
  setPixelFontEnabled: (v) => {
    localStorage.setItem('omniterm_pixel_font', String(v))
    set({ pixelFontEnabled: v })
  },

  /** Batch all workspace-switch state into one set() to avoid cascading re-renders. */
  switchWorkspace: (project, workspace) => {
    const state = get()
    const isSameWorkspace = workspace.id === state.activeWorkspaceId
    const newWorkspaceId = isSameWorkspace ? null : workspace.id

    let newSessionId: string | null = null
    if (!isSameWorkspace) {
      const rememberedId = state.workspaceSessionMemory[workspace.id]
      const wtSessions = (state.sessions[project.id] || []).filter(
        (s) => s.workspace_path === workspace.path,
      )
      if (rememberedId && wtSessions.some((s) => s.id === rememberedId)) {
        newSessionId = rememberedId
      }
    }

    // localStorage — mirrors the individual set*() helpers but all at once
    localStorage.setItem('omniterm_active_project', project.id)
    if (newWorkspaceId) {
      localStorage.setItem('omniterm_active_workspace', newWorkspaceId)
    } else {
      localStorage.removeItem('omniterm_active_workspace')
    }
    if (newSessionId) {
      localStorage.setItem('omniterm_active_session', newSessionId)
    } else {
      localStorage.removeItem('omniterm_active_session')
    }

    set({
      activeProjectId: project.id,
      activeWorkspaceId: newWorkspaceId,
      activeSessionId: newSessionId,
      activeExternalSession: null,
    })
  },

  setWorkspaceSession: (workspaceId, sessionId) =>
    set((s) => {
      const next = { ...s.workspaceSessionMemory, [workspaceId]: sessionId }
      localStorage.setItem('omniterm_ws_session_memory', JSON.stringify(next))
      return { workspaceSessionMemory: next }
    }),

  clearWorkspaceSession: (workspaceId) =>
    set((s) => {
      const next = { ...s.workspaceSessionMemory }
      delete next[workspaceId]
      localStorage.setItem('omniterm_ws_session_memory', JSON.stringify(next))
      return { workspaceSessionMemory: next }
    }),

  setFmSessionMode: (sessionId, mode) =>
    set((s) => ({
      fmSessionStates: {
        ...s.fmSessionStates,
        [sessionId]: {
          ...s.fmSessionStates[sessionId],
          mode,
          ...(mode === 'following' ? { manualPath: null } : {}),
        },
      },
    })),

  setFmManualPath: (sessionId, path) =>
    set((s) => ({
      fmSessionStates: {
        ...s.fmSessionStates,
        [sessionId]: { ...s.fmSessionStates[sessionId], mode: 'manual', manualPath: path },
      },
    })),

  resetFmToFollowing: (sessionId) =>
    set((s) => ({
      fmSessionStates: {
        ...s.fmSessionStates,
        [sessionId]: {
          ...s.fmSessionStates[sessionId],
          mode: 'following',
          manualPath: null,
        },
      },
    })),

  setFmDrawerPath: (sessionId, path, mode = 'view') =>
    set((s) => ({
      fmSessionStates: {
        ...s.fmSessionStates,
        [sessionId]: {
          ...s.fmSessionStates[sessionId],
          drawerPath: path,
          drawerMode: mode,
        },
      },
    })),

  revealPathInFileManager: (sessionId, reportedPath, isDirectory = false) => {
    const s = get()
    const session = Object.values(s.sessions)
      .flat()
      .find((x) => x.id === sessionId)
    const abs = toAbsolutePath(reportedPath, session?.workspace_path)
    if (!abs) return

    localStorage.setItem('omniterm_right_panel_tab', 'files')
    if (s.isMobile) localStorage.setItem('omniterm_mobile_last_tab', 'files')

    const currentFm = s.fmSessionStates[sessionId] ?? DEFAULT_FM_SESSION_STATE

    set({
      fileManagerOpen: true,
      fileManagerCollapsed: false,
      rightPanelTab: 'files',
      ...(s.isMobile ? { activeTab: 'files' as const, mobileLastTab: 'files' } : {}),
      fmSessionStates: {
        ...s.fmSessionStates,
        [sessionId]: isDirectory
          ? {
              ...currentFm,
              mode: 'manual',
              manualPath: abs,
              drawerPath: null,
            }
          : {
              ...currentFm,
              drawerPath: abs,
              drawerMode: 'view' as const,
            },
      },
    })
  },

  closeFmDrawer: (sessionId) =>
    set((s) => ({
      fmSessionStates: {
        ...s.fmSessionStates,
        [sessionId]: {
          ...s.fmSessionStates[sessionId],
          drawerPath: null,
        },
      },
    })),
}))
