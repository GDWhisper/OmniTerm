import { useToastStore } from '../stores/toastStore'
import { useAppStore } from '../stores/appStore'

const BASE = '/api/v1'

/** 权限请求超时行为模式（后端 settings 表 `acp_perm_timeout_mode` 白名单值）：
 *  `wait` 一直等待；`auto` 超时自动代替用户应答让 agent 继续；`abort` 超时取消
 *  请求并回收会话（默认，2026-08-18 起的安全策略）。 */
export type PermissionTimeoutMode = 'wait' | 'auto' | 'abort'

/** 端口转发代理端口策略（后端 `proxy_port_mode` 白名单值）：
 *  `default` = 现有安全范围（3000..=65535 − 硬编码黑名单 − 自身端口）；
 *  `allowlist` = 仅 `allowed_ports` 内端口（空清单 = 全拒）。 */
export type ProxyPortMode = 'default' | 'allowlist'

/** 代理安全配置（GET/PUT `/settings/proxy` 的线格式，snake_case 由后端决定）。 */
export interface ProxySettings {
  enabled: boolean
  mode: ProxyPortMode
  /** 严格模式放行清单：后端去重升序，最多 64 条；黑名单/自身端口不可加入。 */
  allowed_ports: number[]
}

/** 审计动作枚举（后端 `api::audit::AuditAction::as_str`）。**协议稳定值**，
 *  改名等于改协议；新增动作须后端先落地再在此追加。 */
export type AuditActionName =
  | 'file_write'
  | 'file_delete'
  | 'file_upload'
  | 'git_push'
  | 'agent_create'
  | 'agent_update'
  | 'agent_delete'
  | 'proxy_access'
  | 'proxy_denied'
  | 'proxy_settings_changed'
  | 'auth_login'
  | 'auth_setup'
  | 'auth_logout'
  | 'auth_password_change'
  | 'auth_username_change'
  | 'auth_rate_limited'

/** 一条审计记录（后端 `audit_log` 行，读口返回形态）。 */
export interface AuditEntry {
  id: number
  /** 身份标识，形如 `admin@192.168.1.7`；取不到来源 IP 时为 `admin@-`。 */
  actor: string
  action: AuditActionName
  /** 动作对象：文件路径 / agent id / 端口号；auth 类为账号名（限流触发为 `-`）。 */
  target: string
  /** 绑定范围：`session:<id>` / `workspace:<id>` / `project:<id>` /
   *  `repo:<root>` / `proxy_port:<port>` / `agents`；无绑定时为 null。 */
  scope: string | null
  /** 附加细节 JSON 文本（字段名、allow_escape 标志等），可能已被后端按
   *  字节上限截断并追加 `"__omitted_chars__":N`；无细节时为 null。 */
  detail_json: string | null
  created_at: string
}

/**
 * Error thrown by `request` for non-2xx responses. Carries the HTTP status
 * and the parsed JSON body so callers can react to specific codes
 * (e.g. 409 Conflict on `/projects`).
 */
export class ApiError extends Error {
  status: number
  body: unknown
  constructor(status: number, body: unknown, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.body = body
  }
}

async function request<T>(path: string, opts?: RequestInit & { silent?: boolean; noAuthRedirect?: boolean }): Promise<T> {
  const authVersion = useAppStore.getState().authVersion
  const res = await fetch(`${BASE}${path}`, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...opts?.headers,
    },
  })

  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    // 401 on the public auth endpoints (login/setup/change-password) is a
    // business error — wrong password, not an expired session. Only treat a
    // 401 as "session expired" on protected routes.
    if (res.status === 401 && !opts?.noAuthRedirect) {
      const state = useAppStore.getState()
      if (state.authState === 'authenticated' && state.authVersion === authVersion) {
        useAppStore.getState().setAuthState('unauthenticated')
      }
    }
    const msg = body.error || `HTTP ${res.status}`
    if (!opts?.silent) {
      useToastStore.getState().addToast('error', msg)
    }
    throw new ApiError(res.status, body, msg)
  }

  return res.json()
}

export interface Project {
  id: string
  target_id?: string
  name: string
  path: string
  created_at: string
  /** Sidebar display order (drag-to-reorder); the list endpoint orders by this ASC. */
  position: number
  /** Whether the project path currently exists on disk (computed server-side). */
  path_valid: boolean
}

/** One project inside a duplicate group. */
export interface DuplicateProject {
  id: string
  name: string
  path: string
  created_at: string
  session_count: number
}

/** Group of projects that share coverage of the same git repo (or exact path). */
export interface DuplicateGroup {
  group_id: string
  /** "shared_toplevel" or "exact_path" */
  reason: string
  projects: DuplicateProject[]
}

// Minimal file entry shape returned by /files and /system/dirs.
// Kept here (not in a component file) so both FileManager and
// the new-project modal can use the same type without coupling.
export interface FileListResponse {
  files: FileEntry[]
  cwd?: string
  is_outside_workspace?: boolean
  workspace_root?: string
  /** 截断前的真实条目数；旧服务端可能缺省 */
  total?: number
  /** 是否因 MAX_LIST_ENTRIES 被截断；旧服务端可能缺省 */
  truncated?: boolean
}

export interface FileEntry {
  path_type: 'Dir' | 'File' | 'SymlinkDir' | 'SymlinkFile'
  name: string
  mtime: number
  size: number | null
  /** 相对搜索根的路径，仅 /files/search 返回。 */
  rel_path?: string
}

export interface SearchResponse {
  files: FileEntry[]
  /** 是否触达结果数或扫描预算上限（结果是部分集） */
  truncated?: boolean
}

export interface Workspace {
  id: string
  project_id: string
  path: string
  label: string
  branch?: string
  is_main: boolean
  is_git_repo: boolean
  is_git_worktree: boolean
}

export interface Session {
  id: string
  project_id: string
  workspace_path: string
  name?: string
  tmux_session_name?: string
  hook_enabled: boolean
  hook_status?: string
  created_at: string
  // Runtime discriminator: 'tmux' = tmux-backed pane, 'pty' = self-managed PTY
  // engine (no multiplexer), 'acp' = ACP adapter subprocess
  runtime_kind: 'tmux' | 'pty' | 'acp'
  // ACP adapter session id; present only when runtime_kind='acp'
  acp_session_id?: string
  // agent 侧会话标题快照（live session_info_update / session/list 回填）。
  // **仅作展示兜底**：显示口径恒为 `name ?? agent_title ?? 宿主默认名`，故
  // `name` 非空（用户手写过）时本字段被完全忽略——「用户命名不被 agent 自动
  // 标题覆盖」由该优先级 + schema 保证，不需要额外的 provenance 标记列。
  agent_title?: string
  // Agent config id (from `agents` table); present when runtime_kind='acp'
  agent_id?: string
  // 归档时间戳（RFC3339）；undefined/null = 未归档。仅 acp 会话可归档：
  // 归档 = 释放 agent 进程 + 从默认列表隐藏，聊天记录保留（只读可看）。
  archived_at?: string | null
  // Runtime activity indicator (tmux control mode)
  is_active?: boolean
  // ACP agent subprocess currently resident in the backend supervisor.
  // true = process alive (can chat directly); false = released/reaped (restore to resume).
  acp_process_alive?: boolean
  // Agent state fields (from tmux @omniterm_agent option)
  agent_kind?: string
  agent_state?: string
  attention_reason?: string
  agent_event?: string
  agent_nonce?: string
  // Agent process detection (runtime scan, not hook-based)
  agent_detected?: string
  // ACP turn 记账（sessions 表增量累计）：work_ms = agent 实际工作时长，
  // 已扣除 wait_ms（等人工审批的挂起时长）；0 = 尚无 turn 定稿。
  work_ms?: number
  wait_ms?: number
  turn_count?: number
  last_turn_at?: string | null
}

/**
 * agent 侧记录清理结果（后端 `agent_side` 字段）。**协议稳定值**：
 * - `not_requested` — 未勾选（或非 ACP 会话）；
 * - `deleted` — agent 确认删除（软删/硬删由 agent 实现决定）；
 * - `skipped` — 请求了但未能删除（agent 未声明能力 / 进程已释放 / RPC 失败）。
 *
 * 只有 `deleted` 才能对用户说「agent 侧记录已删除」；`skipped` 必须如实告知
 * （宁可漏删，不可谎报已删）。
 */
export type AgentSideDeleteResult = 'not_requested' | 'deleted' | 'skipped' | 'pending'

export interface DeleteSessionResponse {
  ok: true
  /** 后端缺省（旧版本）时不返回：按 `not_requested` 处理。 */
  agent_side?: AgentSideDeleteResult
}

/** agent 侧一条会话历史（`GET /agents/{id}/acp-sessions` 的条目）。 */
export interface AgentAcpSession {
  session_id: string
  cwd: string
  /** agent 给的标题。**可能缺省**（§8 多实现：opencode 全给、omp 部分缺省、
   *  pi-acp 给用户首条消息原文、codebuddy 整个方法 -32601）——缺省时面板回落
   *  显示 session_id 截断，不得显示空行或占位符。 */
  title?: string
  updated_at?: string
  /** omniterm 侧是否已有会话行绑定了这个 id（「已纳管」徽标）。只读标识。 */
  managed: boolean
}

export interface AgentEnvVar {
  key: string
  value: string
}

/**
 * Agent configuration (row in `agents` table). Describes how to spawn an
 * ACP-compatible agent subprocess: the executable, its argv, and env vars.
 * Credential management is the agent's own responsibility — OmniTerm only
 * spawns the process and speaks ACP over its stdio.
 */
export interface Agent {
  id: string
  display_name: string
  command: string
  args: string[]
  env: AgentEnvVar[]
  npm_package?: string
  created_at: string
  updated_at: string
}

export interface CreateAgent {
  id?: string
  display_name: string
  command: string
  args?: string[]
  env?: AgentEnvVar[]
  npm_package?: string
}

export interface UpdateAgent {
  display_name?: string
  command?: string
  args?: string[]
  env?: AgentEnvVar[]
  npm_package?: string | null
}

/** GET /tmux/health — tmux server 健康快照（聋 server 探测 + 孤儿客户端监控，
 *  计划 docs/dev/plans/2026-09-22-tmux-server-shutdown-hang.md P1-1/P1-2）。 */
export interface TmuxHealth {
  /** 四态分类：healthy / no_server（正常空态）/ deaf（聋 server 半死态）/
   *  other（未知失败，后端不自动处理、前端不触发自愈 UI）。 */
  state: 'healthy' | 'no_server' | 'deaf' | 'other'
  /** 连续确认聋签名的探测次数（后端 DEAF_CONFIRM_COUNT 连续确认阈值 = 3）。 */
  consecutive_deaf: number
  /** 最近一次确认聋签名的时间（RFC3339），从未发生为 null。 */
  last_deaf_at: string | null
  /** 孤儿 tmux control 客户端数量（「一 SIGTERM 就假死」高危先兆）。 */
  orphan_count: number
  /** 孤儿堆积告警阈值（orphan_count 超过它才提示）。 */
  orphan_warn_threshold: number
  /** 后端健康探测周期（秒）。 */
  probe_interval_secs: number
}

/** POST /tmux/rebuild — 内建自愈：重探针确认聋 → 单飞互斥 → SIGKILL stale
 *  server → 删 stale socket，下一条命令自动拉起新 server。 */
export interface TmuxRebuildResult {
  ok: boolean
  /** 重建后的新 server PID（如可得）。 */
  server_pid: number | null
  socket_removed: boolean
  detail: string
}

export interface ExternalSession {
  name: string
  attached: boolean
  windows: number
  created: string
  cwd?: string
  agent_kind?: string
  agent_state?: string
  attention_reason?: string
  agent_event?: string
  agent_nonce?: string
}

/** `GET /auth/settings` — master switch + local-access verification mirror +
 *  the account's current username (`null` when no user row exists yet). */
export interface AuthSettings {
  auth_enabled: boolean
  local_auth_required: boolean
  username: string | null
}

/** Default account username. Backend-authoritative (D1): a missing / empty /
 *  whitespace-only username on setup or login falls back to this value. */
export const DEFAULT_USERNAME = 'admin'

export const api = {
  // Health
  health: () => request<{ status: string }>('/health'),

  // System
  systemInfo: () =>
    request<{
      home_dir: string
      multiplexer?: string
      proxy_domain?: string | null
      /** 端口转发代理全局开关（P4）；旧后端缺省时按 true 处理。 */
      proxy_enabled?: boolean
    }>('/system/info'),
  // Multiplexer (tmux/psmux) availability probe: 200 {available:true} or
  // 503 {available:false, install_hints}. silent — absence is a normal state
  // (pty-only hosts), surfaced as a disabled option, not an error toast.
  multiplexerStatus: () =>
    request<{ available: boolean; error?: string; install_hints?: string }>('/system/multiplexer', { silent: true }),
  listDirs: (path: string) =>
    request<{ files: FileEntry[]; total?: number; truncated?: boolean }>(
      `/system/dirs?path=${encodeURIComponent(path)}`,
      { silent: true },
    ),
  pathExists: (path: string) =>
    request<{ exists: boolean }>(`/system/exists?path=${encodeURIComponent(path)}`),
  /** 在运行 OmniTerm 的本机调起系统目录选择器；远程访问会被后端 403
   *  （body.code = "native_picker_local_only"）。用户取消返回
   *  `{ cancelled: true }`。AbortSignal 用于关闭弹窗时取消请求（后端 handler
   *  被丢弃 → 子进程 kill_on_drop → 原生对话框关闭）。
   *
   *  silent：错误由调用方本地化（localhost 限制文案），勿走统一 toast。 */
  pickDirectory: (initialDir: string | null, signal?: AbortSignal) =>
    request<{ path?: string; cancelled?: boolean }>('/system/pick-directory', {
      method: 'POST',
      body: JSON.stringify({ initial_dir: initialDir }),
      signal,
      silent: true,
    }),
  versionCheck: () =>
    request<{
      current: string
      latest: string
      update_available: boolean
      channel: 'npm' | 'cargo' | 'github_release'
      container: boolean
      restart_command: string
      pending_restart?: boolean
      target_version?: string | null
      restart_supported?: boolean
    }>('/system/version', { silent: true }),
  systemUpdate: () =>
    request<{
      status: string
      version: string
      restart_required: boolean
      restart_supported?: boolean
      auto_restart?: boolean
    }>('/system/update', { method: 'POST' }),
  // 重启影响预检：返回会被重启中断的会话进程数（pty = 引擎常驻会话，
  // acp = supervisor 驻留子进程）。tmux server 不受重启影响，不计数。
  systemRestartPreflight: () =>
    request<{ pty: number; acp: number }>('/system/restart-preflight', { silent: true }),
  systemRestart: () =>
    request<{ status: string }>('/system/restart', { method: 'POST' }),

  // tmux options
  tmuxGetMouse: () =>
    request<{ enabled: boolean }>('/system/tmux/mouse'),
  tmuxSetMouse: (enabled: boolean) =>
    request<{ ok: boolean; enabled: boolean }>('/system/tmux/mouse', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),

  // tmux server health / rebuild（聋 server 自愈，P1-1）。两者均 silent：
  // 健康轮询是常态动作，不得每 10s 弹错误 toast；rebuild 的成败提示由
  // TmuxHealthAlert 按 i18n 键自行映射（409 not_deaf / heal_in_progress 是
  // 业务结果而非异常，后端 error 串不直接展示）。
  tmuxHealth: () => request<TmuxHealth>('/tmux/health', { silent: true }),
  tmuxRebuild: () =>
    request<TmuxRebuildResult>('/tmux/rebuild', { method: 'POST', silent: true }),

  // Settings
  getAcpIdleRecycle: () =>
    request<{ minutes: number }>('/settings/acp-idle-recycle'),
  setAcpIdleRecycle: (minutes: number) =>
    request<{ minutes: number }>('/settings/acp-idle-recycle', {
      method: 'PUT',
      body: JSON.stringify({ minutes }),
    }),
  /** 权限请求超时配置：模式（wait/auto/abort）+ 超时时长（秒）。
   *  `seconds = 0` 是「总是」档（面板滑块最左档），含义随模式而变，见
   *  `stores/appStore.ts` 的 `PERM_TIMEOUT_NEVER_SECS`。 */
  getPermissionTimeout: () =>
    request<{ mode: PermissionTimeoutMode; seconds: number }>('/settings/permission-timeout'),
  setPermissionTimeout: (mode: PermissionTimeoutMode, seconds: number) =>
    request<{ mode: PermissionTimeoutMode; seconds: number }>('/settings/permission-timeout', {
      method: 'PUT',
      body: JSON.stringify({ mode, seconds }),
    }),
  /** 端口转发代理安全配置（P4）：全局开关 + 端口策略 + 放行清单。
   *  失败由 ProxySection 内联展示，故 silent（避免全局 toast 重复报错）。 */
  getProxySettings: () =>
    request<ProxySettings>('/settings/proxy', { silent: true }),
  setProxySettings: (settings: ProxySettings) =>
    request<ProxySettings>('/settings/proxy', {
      method: 'PUT',
      body: JSON.stringify(settings),
      silent: true,
    }),
  /** 安全审计日志（只读）：最近若干条敏感操作留痕（文件写/删/上传、git push、
   *  agent 配置变更、代理端口首次被访问）。后端对 limit 收敛（缺省 50、硬顶 200）。
   *
   *  默认 `silent`：读不到审计时调用方自行降级为空态，不该再抢一个全局 error
   *  toast——否则用户同时看到 toast 和「暂无审计记录」两处重复提示。 */
  getAuditLog: (limit?: number, opts?: { silent?: boolean }) =>
    request<{ entries: AuditEntry[] }>(
      `/settings/audit-log${limit ? `?limit=${limit}` : ''}`,
      { silent: opts?.silent ?? true },
    ),

  // Auth — 认证类端点的失败由调用方就地展示（表单内联文案 / 静默降级），
  // 故统一 `silent`：避免同一次失败被全局 toast 再报一遍，或把裸 `HTTP 429`
  // 抛给用户。`noAuthRedirect` 把 401 当业务错误（密码错误）而非会话过期——
  // change-password / change-username 虽在受保护路由上，401 同样交表单展示。
  // Username is the single account's custom label (default `admin`, backend
  // authoritative for normalization); it is required on screen, and the
  // backend falls back to `admin` when omitted by scripts.
  setup: (username: string, password: string) =>
    request('/auth/setup', { method: 'POST', body: JSON.stringify({ username, password }), noAuthRedirect: true, silent: true }),
  login: (username: string, password: string) =>
    request('/auth/login', { method: 'POST', body: JSON.stringify({ username, password }), noAuthRedirect: true, silent: true }),
  /** 失败由 handleLogout 忽略（本地登出照常进行）。 */
  logout: () => request('/auth/logout', { method: 'POST', silent: true }),
  /** `local_bypass` = the request hit the loopback bypass (only when local
   *  verification is disabled); absent/false otherwise. */
  check: () =>
    request<{
      authenticated: boolean
      needs_setup?: boolean
      auth_enabled?: boolean
      local_bypass?: boolean
    }>('/auth/check', { silent: true }),
  /** Auth settings mirror: master switch + local-access verification + the
   *  account's current username (`null` when no user row exists yet). */
  getAuthSettings: () =>
    request<AuthSettings>('/auth/settings', { silent: true }),
  /** Partial update — omitted fields keep their stored value (backend 400s
   *  when both are missing). */
  setAuthSettings: (update: { auth_enabled?: boolean; local_auth_required?: boolean }) =>
    request('/auth/settings', { method: 'POST', body: JSON.stringify(update), silent: true }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request('/auth/change-password', { method: 'POST', body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }), noAuthRedirect: true, silent: true }),
  /** Renames the account and bumps the token version server-side (all old
   *  sessions are revoked) — the caller must re-enter the login flow. */
  changeUsername: (currentPassword: string, newUsername: string) =>
    request('/auth/change-username', { method: 'POST', body: JSON.stringify({ current_password: currentPassword, new_username: newUsername }), noAuthRedirect: true, silent: true }),

  // Projects (formerly workspaces)
  listProjects: () => request<Project[]>('/projects'),
  /** Persist the full sidebar order (drag-to-reorder). */
  reorderProjects: (ids: string[]) =>
    request<{ ok: true }>('/projects/order', { method: 'PUT', body: JSON.stringify({ ids }) }),
  createProject: (data: { name: string; path: string; target_id?: string }) =>
    request<Project>('/projects', { method: 'POST', body: JSON.stringify(data) }),
  updateProject: (id: string, data: { name?: string; path?: string }) =>
    request<Project>(`/projects/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteProject: (id: string) =>
    request(`/projects/${id}`, { method: 'DELETE' }),

  /** Find groups of projects that share a git toplevel (or exact path). */
  listDuplicates: () =>
    request<DuplicateGroup[]>('/projects/duplicates'),
  /** Merge source project `id` into `target_id` (moves sessions, deletes source). */
  mergeProject: (id: string, targetId: string) =>
    request<{ ok: true; merged_into: string }>(
      `/projects/${id}/merge-into/${targetId}`,
      { method: 'POST' },
    ),

  // Worktrees (real-time git worktree discovery)
  listWorktrees: (projectId: string) =>
    request<Workspace[]>(`/projects/${projectId}/worktrees`),
  createWorktree: (projectId: string, data: { branch: string; path?: string; base_branch?: string; detach?: boolean; init?: boolean }) =>
    request<Workspace>(`/projects/${projectId}/worktrees`, {
      method: 'POST',
      body: JSON.stringify(data),
      silent: true, // caller handles the not_a_git_repo prompt / error toast
    }),
  deleteWorktree: (projectId: string, path: string, opts?: { deleteBranch?: boolean }) =>
    request<{ ok: true; branch_deleted?: string; branch_error?: string }>(
      `/projects/${projectId}/worktrees?path=${encodeURIComponent(path)}` +
        (opts?.deleteBranch ? '&delete_branch=true' : ''),
      { method: 'DELETE' },
    ),
  listBranches: (projectId: string) =>
    request<{ branches: string[]; current: string }>(`/projects/${projectId}/branches`, { silent: true }),
  initGit: (projectId: string) =>
    request<{ ok: true }>(`/projects/${projectId}/git-init`, { method: 'POST' }),

  // Sessions
  listSessions: (projectId: string) =>
    request<Session[]>(`/projects/${projectId}/sessions`),
  createSession: (
    projectId: string,
    workspacePath: string,
    name?: string,
    command?: string,
    runtimeKind?: 'tmux' | 'pty' | 'acp',
    agentId?: string,
  ) =>
    request<Session>(`/projects/${projectId}/sessions`, {
      method: 'POST',
      body: JSON.stringify({
        name,
        workspace_path: workspacePath,
        command,
        runtime_kind: runtimeKind,
        agent_id: agentId,
      }),
    }),
  updateSession: (id: string, data: { name?: string }) =>
    request<Session>(`/sessions/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  /**
   * Delete a session (kills its process and drops the DB row).
   *
   * `deleteAgentSide` requests that the agent's own copy of the session record
   * is removed too (`session/delete`). Best-effort and gated on the agent
   * declaring `sessionCapabilities.delete` — read `agent_side` in the response
   * to tell the user what actually happened (`deleted` / `skipped` /
   * `not_requested` / `pending`)。`pending` = 进程不驻留，后端**不在本请求内**
   * 临时拉起 agent（秒级），由调用方随后调 {@link deleteAgentAcpSession} 补做
   * （两段式：立即报已删、稍后补报 agent 侧结果）。
   */
  deleteSession: (id: string, opts?: { deleteAgentSide?: boolean }) =>
    request<DeleteSessionResponse>(
      `/sessions/${id}${opts?.deleteAgentSide ? '?delete_agent_side=true' : ''}`,
      { method: 'DELETE' },
    ),
  /**
   * 两段式的第二段：临时拉起 agent 进程删除它在 agent 侧的会话记录
   * （`session/delete`）。`cwd` 取会话行的 `workspace_path`（agent 侧按 cwd
   * 组织会话历史）。best-effort：能力未声明 / 拉起失败 / RPC 失败都返回
   * `agent_side:"skipped"`，由调用方如实告知用户。
   */
  deleteAgentAcpSession: (agentId: string, acpSessionId: string, cwd: string) =>
    request<{ ok: true; agent_side: AgentSideDeleteResult }>(
      `/agents/${agentId}/acp-sessions/${encodeURIComponent(acpSessionId)}?cwd=${encodeURIComponent(cwd)}`,
      { method: 'DELETE' },
    ),
  /**
   * 枚举 agent 侧的会话历史（`session/list`）——「Agent 历史」面板的数据源。
   *
   * 后端临时拉起一个短命 agent 进程问完即收尸，故**不要轮询**：只在展开面板与
   * 手动刷新时调。顺带把命中行的 agent 侧标题回填进 omniterm 自己的会话
   * （侧栏显示名的兜底来源，见 utils/sessionDisplayName.ts）。
   *
   * `truncated` = 看到的是截断后的列表（后端有条数/页数双上限），必须明示。
   */
  listAgentAcpSessions: (agentId: string, cwd: string) =>
    request<{ sessions: AgentAcpSession[]; truncated: boolean }>(
      `/agents/${agentId}/acp-sessions?cwd=${encodeURIComponent(cwd)}`,
    ),
  /** Release a running ACP agent subprocess without deleting the session record. */
  releaseSession: (id: string) =>
    request(`/sessions/${id}/release`, { method: 'POST' }),
  /** Archive an ACP session: release its agent process and hide it from the
   *  default session list (chat history kept, viewable read-only). */
  archiveSession: (id: string) =>
    request(`/sessions/${id}/archive`, { method: 'POST' }),
  /** Remove the archive flag — the session returns to its project's default list. */
  unarchiveSession: (id: string) =>
    request(`/sessions/${id}/unarchive`, { method: 'POST' }),
  /** All archived sessions across projects (agent processes already released). */
  listArchivedSessions: () =>
    request<Session[]>('/sessions/archived', { silent: true }),
  /** Send a user prompt to an ACP session. Returns the model's stop reason. */
  sendPrompt: (sessionId: string, text: string) =>
    request<{ stop_reason?: string }>(`/sessions/${sessionId}/prompt`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),

  // Agents (ACP-compatible agent process configurations)
  listAgents: () => request<Agent[]>('/agents'),
  getAgent: (id: string) => request<Agent>(`/agents/${id}`),
  createAgent: (data: CreateAgent) =>
    request<Agent>('/agents', { method: 'POST', body: JSON.stringify(data) }),
  updateAgent: (id: string, data: UpdateAgent) =>
    request<Agent>(`/agents/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteAgent: (id: string) =>
    request(`/agents/${id}`, { method: 'DELETE' }),
  testAgent: (id: string) =>
    request<{ ok: boolean }>(`/agents/${id}/test`, { method: 'POST' }),
  testAgentRaw: (data: CreateAgent) =>
    request<{ ok: boolean }>('/agents/test-raw', { method: 'POST', body: JSON.stringify(data) }),

  // Session CWD
  getSessionCwd: (sessionId: string) =>
    request<{ cwd: string }>(`/sessions/${sessionId}/cwd`),

  // External sessions (not yet adopted into any project)
  listExternalSessions: () =>
    request<{ sessions: ExternalSession[] }>('/sessions/external', { silent: true }),
  adoptSession: (tmuxName: string, projectId: string) =>
    request<Session>('/sessions/adopt', {
      method: 'POST',
      body: JSON.stringify({ tmux_name: tmuxName, project_id: projectId }),
    }),

  // Hooks
  hookStatus: (sessionId: string) =>
    request<unknown>(`/sessions/${sessionId}/hook-status`),
  hookEnable: (sessionId: string) =>
    request(`/sessions/${sessionId}/hook-enable`, { method: 'POST' }),
  hookDisable: (sessionId: string) =>
    request(`/sessions/${sessionId}/hook-disable`, { method: 'POST' }),

  // Files
  listFiles: (workspace: string, path?: string, sort?: string, desc?: boolean) => {
    let url = `/files?workspace=${workspace}&path=${path || ''}`
    if (sort) url += `&sort=${sort}`
    if (desc) url += `&order=desc`
    return request<FileListResponse>(url)
  },
  deleteFile: (workspace: string, path: string) =>
    request(`/files?workspace=${workspace}&path=${encodeURIComponent(path)}`, {
      method: 'DELETE',
    }),
  uploadFile: (workspace: string, path: string, file: File) => {
    const form = new FormData()
    form.append('file', file)
    return fetch(`/api/v1/files?workspace=${workspace}&path=${encodeURIComponent(path)}`, {
      method: 'POST',
      body: form,
    }).then((r) => {
      if (!r.ok) throw new Error(`Upload failed: ${r.status}`)
      return r.json()
    })
  },
  downloadUrl: (workspace: string, path: string) =>
    `/api/v1/files/download?workspace=${workspace}&path=${encodeURIComponent(path)}`,
  downloadUrlBySession: (sessionId: string, path: string) =>
    `/api/v1/files/download?session=${sessionId}&path=${encodeURIComponent(path)}`,
  readFile: (workspace: string, path: string) =>
    request<{ content: string }>(`/files/read?workspace=${workspace}&path=${encodeURIComponent(path)}`),
  writeFile: (workspace: string, path: string, content: string) =>
    request(`/files/write?workspace=${workspace}&path=${encodeURIComponent(path)}`, {
      method: 'POST',
      body: JSON.stringify({ content }),
    }),
  mkdir: (workspace: string, path: string, name: string) =>
    request('/files/mkdir', { method: 'POST', body: JSON.stringify({ path, name, workspace }) }),
  rename: (workspace: string, path: string, newName: string) =>
    request('/files/rename', { method: 'POST', body: JSON.stringify({ path, newName, workspace }) }),
  moveFiles: (workspace: string, paths: string[], destination: string) =>
    request('/files/move', { method: 'POST', body: JSON.stringify({ paths, destination, workspace }) }),
  copyFiles: (workspace: string, paths: string[], destination: string) =>
    request('/files/copy', { method: 'POST', body: JSON.stringify({ paths, destination, workspace }) }),
  searchFiles: (workspace: string, query: string, path?: string) =>
    request<SearchResponse>(`/files/search?workspace=${workspace}&q=${encodeURIComponent(query)}&path=${path || ''}`),

  // Files by session (follows terminal CWD)
  listFilesBySession: (sessionId: string, path?: string, sort?: string, desc?: boolean) => {
    let url = `/files?session=${sessionId}&path=${path || ''}`
    if (sort) url += `&sort=${sort}`
    if (desc) url += `&order=desc`
    return request<FileListResponse>(url)
  },
  uploadFileBySession: (sessionId: string, path: string, file: File) => {
    const form = new FormData()
    form.append('file', file)
    return fetch(`/api/v1/files?session=${sessionId}&path=${encodeURIComponent(path)}`, {
      method: 'POST',
      body: form,
    }).then((r) => {
      if (!r.ok) throw new Error(`Upload failed: ${r.status}`)
      return r.json()
    })
  },
  deleteFileBySession: (sessionId: string, path: string) =>
    request(`/files?session=${sessionId}&path=${encodeURIComponent(path)}`, {
      method: 'DELETE',
    }),
  mkdirBySession: (sessionId: string, path: string, name: string) =>
    request('/files/mkdir', { method: 'POST', body: JSON.stringify({ path, name, session: sessionId }) }),
  renameBySession: (sessionId: string, path: string, newName: string) =>
    request('/files/rename', { method: 'POST', body: JSON.stringify({ path, newName, session: sessionId }) }),
  searchFilesBySession: (sessionId: string, query: string, path?: string) =>
    request<SearchResponse>(`/files/search?session=${sessionId}&q=${encodeURIComponent(query)}&path=${path || ''}`),
  readFileBySession: (sessionId: string, path: string) =>
    request<{ content: string }>(`/files/read?session=${sessionId}&path=${encodeURIComponent(path)}`),
  writeFileBySession: (sessionId: string, path: string, content: string) =>
    request(`/files/write?session=${sessionId}&path=${encodeURIComponent(path)}`, {
      method: 'POST',
      body: JSON.stringify({ content }),
    }),

  // Generic file methods — support session or workspaceId (choose one)
  listFiles2: (params: { session?: string; workspaceId?: string; projectId?: string; path?: string; sort?: string; desc?: boolean; all?: boolean }) => {
    let url = `/files?path=${params.path || ''}`
    if (params.session) url += `&session=${params.session}`
    if (params.workspaceId) url += `&workspace_id=${params.workspaceId}`
    if (params.projectId) url += `&workspace=${params.projectId}`
    if (params.sort) url += `&sort=${params.sort}`
    if (params.desc) url += `&order=desc`
    if (params.all) url += `&all=true`
    return request<FileListResponse>(url)
  },
  deleteFile2: (params: { session?: string; workspaceId?: string; projectId?: string; path: string; allowEscape?: boolean }) => {
    let url = `/files?path=${encodeURIComponent(params.path)}`
    if (params.session) url += `&session=${params.session}`
    if (params.workspaceId) url += `&workspace_id=${params.workspaceId}`
    if (params.projectId) url += `&workspace=${params.projectId}`
    if (params.allowEscape) url += `&allow_escape=true`
    return request(url, { method: 'DELETE' })
  },
  // 上传走 fetch 而非 request()：multipart 不能带 request() 的 JSON Content-Type。
  // 非 2xx 时提取后端 error 字段（如 413 的「文件过大」），调用方 toast 直接可用。
  uploadFile2: (params: { session?: string; workspaceId?: string; projectId?: string; path: string; file: File; allowEscape?: boolean }) => {
    const form = new FormData()
    form.append('file', params.file)
    let url = `/api/v1/files?path=${encodeURIComponent(params.path)}`
    if (params.session) url += `&session=${params.session}`
    if (params.workspaceId) url += `&workspace_id=${params.workspaceId}`
    if (params.projectId) url += `&workspace=${params.projectId}`
    if (params.allowEscape) url += `&allow_escape=true`
    return fetch(url, { method: 'POST', body: form }).then(async (r) => {
      if (!r.ok) {
        const body = await r.json().catch(() => ({}))
        throw new ApiError(r.status, body, body.error || `Upload failed: ${r.status}`)
      }
      return r.json()
    })
  },
  downloadUrl2: (params: { session?: string; workspaceId?: string; projectId?: string; path: string }) => {
    let url = `/api/v1/files/download?path=${encodeURIComponent(params.path)}`
    if (params.session) url += `&session=${params.session}`
    if (params.workspaceId) url += `&workspace_id=${params.workspaceId}`
    if (params.projectId) url += `&workspace=${params.projectId}`
    return url
  },
  readFile2: (params: { session?: string; workspaceId?: string; projectId?: string; path: string; silent?: boolean }) => {
    let url = `/files/read?path=${encodeURIComponent(params.path)}`
    if (params.session) url += `&session=${params.session}`
    if (params.workspaceId) url += `&workspace_id=${params.workspaceId}`
    if (params.projectId) url += `&workspace=${params.projectId}`
    return request<{ content: string | null; is_text: boolean }>(url, params.silent ? { silent: true } : undefined)
  },
  writeFile2: (params: { session?: string; workspaceId?: string; projectId?: string; path: string; content: string; allowEscape?: boolean }) => {
    let url = `/files/write?path=${encodeURIComponent(params.path)}`
    if (params.session) url += `&session=${params.session}`
    if (params.workspaceId) url += `&workspace_id=${params.workspaceId}`
    if (params.projectId) url += `&workspace=${params.projectId}`
    if (params.allowEscape) url += `&allow_escape=true`
    return request(url, { method: 'POST', body: JSON.stringify({ content: params.content }) })
  },
  mkdir2: (params: { session?: string; workspaceId?: string; projectId?: string; path: string; name: string; allowEscape?: boolean }) => {
    const body: { path: string; name: string; session?: string; workspace_id?: string; workspace?: string } = {
      path: params.path,
      name: params.name,
    }
    if (params.session) body.session = params.session
    if (params.workspaceId) body.workspace_id = params.workspaceId
    if (params.projectId) body.workspace = params.projectId
    let url = '/files/mkdir'
    if (params.allowEscape) url += '?allow_escape=true'
    return request(url, { method: 'POST', body: JSON.stringify(body) })
  },
  rename2: (params: { session?: string; workspaceId?: string; projectId?: string; path: string; newName: string; allowEscape?: boolean }) => {
    const body: { path: string; newName: string; session?: string; workspace_id?: string; workspace?: string } = {
      path: params.path,
      newName: params.newName,
    }
    if (params.session) body.session = params.session
    if (params.workspaceId) body.workspace_id = params.workspaceId
    if (params.projectId) body.workspace = params.projectId
    let url = '/files/rename'
    if (params.allowEscape) url += '?allow_escape=true'
    return request(url, { method: 'POST', body: JSON.stringify(body) })
  },
  moveFiles2: (params: { session?: string; workspaceId?: string; projectId?: string; paths: string[]; destination: string; allowEscape?: boolean }) => {
    const body: { paths: string[]; destination: string; session?: string; workspace_id?: string; workspace?: string } = {
      paths: params.paths,
      destination: params.destination,
    }
    if (params.session) body.session = params.session
    if (params.workspaceId) body.workspace_id = params.workspaceId
    if (params.projectId) body.workspace = params.projectId
    let url = '/files/move'
    if (params.allowEscape) url += '?allow_escape=true'
    return request(url, { method: 'POST', body: JSON.stringify(body) })
  },
  // ── AI commit message settings ──
  getAiCommitConfig: () =>
    request<AiCommitConfig>('/settings/ai-commit', { silent: true }),
  setAiCommitConfig: (body: {
    provider: AiCommitProvider
    base_url: string
    model: string
    api_key?: string
    clear_api_key?: boolean
  }) =>
    request<AiCommitConfig>('/settings/ai-commit', {
      method: 'PUT',
      body: JSON.stringify(body),
      silent: true,
    }),
  listAiCommitModels: (body: {
    provider: Exclude<AiCommitProvider, 'off'>
    base_url: string
    api_key?: string
  }) =>
    request<{ models: AiCommitModel[]; truncated: boolean }>('/settings/ai-commit/models', {
      method: 'POST',
      body: JSON.stringify(body),
      silent: true,
    }),
  searchFiles2: (params: { session?: string; workspaceId?: string; projectId?: string; query: string; path?: string }) => {
    let url = `/files/search?q=${encodeURIComponent(params.query)}&path=${params.path || ''}`
    if (params.session) url += `&session=${params.session}`
    if (params.workspaceId) url += `&workspace_id=${params.workspaceId}`
    if (params.projectId) url += `&workspace=${params.projectId}`
    return request<SearchResponse>(url)
  },

  // ── Git panel (docs/dev/plans/archive/2026-07-26-git-panel.md ADR-2: repo bound
  //    to session/workspace id only; the backend resolves the repo root) ──
  gitStatus: (bind: GitBind) =>
    request<GitStatus>(`/git/status?${gitBindQuery(bind)}`, { silent: true }),
  gitDiff: (bind: GitBind, params: { path: string; staged?: boolean; untracked?: boolean; context_lines?: number }) => {
    let url = `/git/diff?${gitBindQuery(bind)}&path=${encodeURIComponent(params.path)}`
    if (params.staged) url += '&staged=true'
    if (params.untracked) url += '&untracked=true'
    if (params.context_lines != null) url += `&context_lines=${params.context_lines}`
    return request<{ diff: string; truncated: boolean; root: string }>(url)
  },
  gitHunks: (bind: GitBind, params: { path: string; staged?: boolean; context_lines?: number }) => {
    let url = `/git/hunks?${gitBindQuery(bind)}&path=${encodeURIComponent(params.path)}`
    if (params.staged) url += '&staged=true'
    if (params.context_lines != null) url += `&context_lines=${params.context_lines}`
    return request<GitHunksResponse>(url)
  },
  gitHunk: (bind: GitBind, params: {
    path: string
    action: GitHunkAction
    patch: string
    context_lines: number
  }) =>
    request('/git/hunk', {
      method: 'POST',
      body: JSON.stringify({
        ...gitBindBody(bind),
        path: params.path,
        action: params.action,
        patch: params.patch,
        context_lines: params.context_lines,
      }),
      silent: true,
    }),
  gitLog: (bind: GitBind, params: {
    skip?: number
    limit?: number
    /** Only commits touching this repo-relative path. */
    path?: string
    /** Include commits from every ref (`git log --all`). */
    all?: boolean
  }) => {
    let url = `/git/log?${gitBindQuery(bind)}&skip=${params.skip ?? 0}&limit=${params.limit ?? 50}`
    if (params.path) url += `&path=${encodeURIComponent(params.path)}`
    if (params.all) url += '&all=true'
    return request<{ entries: GitLogEntry[]; has_more: boolean } | { is_repo: false }>(url)
  },
  gitShow: (bind: GitBind, sha: string) =>
    request<GitCommitDetail>(`/git/show?${gitBindQuery(bind)}&sha=${encodeURIComponent(sha)}`),
  gitRangeFiles: (bind: GitBind, base: string) =>
    request<GitRangeOverview>(
      `/git/range?${gitBindQuery(bind)}&base=${encodeURIComponent(base)}`,
    ),
  gitRangeDiff: (bind: GitBind, base: string, path: string) =>
    request<{ diff: string; truncated: boolean; root: string }>(
      `/git/range?${gitBindQuery(bind)}&base=${encodeURIComponent(base)}&path=${encodeURIComponent(path)}`,
    ),
  gitBranches: (bind: GitBind) =>
    request<{ branches: GitBranch[] } | { is_repo: false }>(`/git/branches?${gitBindQuery(bind)}`),
  gitStage: (bind: GitBind, paths: string[]) =>
    request('/git/stage', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), paths }), silent: true }),
  gitUnstage: (bind: GitBind, paths: string[]) =>
    request('/git/unstage', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), paths }), silent: true }),
  gitCommit: (bind: GitBind, message: string, amend = false) =>
    request('/git/commit', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), message, amend }), silent: true }),
  gitDiscard: (bind: GitBind, files: { path: string; untracked: boolean }[]) =>
    request('/git/discard', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), files }), silent: true }),
  gitStashList: (bind: GitBind) =>
    request<{ stashes: GitStashEntry[]; truncated?: boolean } | { is_repo: false }>(
      `/git/stash/list?${gitBindQuery(bind)}`,
    ),
  gitStashPush: (bind: GitBind, message: string | undefined, includeUntracked: boolean) =>
    request('/git/stash/push', {
      method: 'POST',
      body: JSON.stringify({ ...gitBindBody(bind), message, include_untracked: includeUntracked }),
      silent: true,
    }),
  gitStashApply: (bind: GitBind, index: number) =>
    request('/git/stash/apply', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), index }), silent: true }),
  gitStashPop: (bind: GitBind, index: number) =>
    request('/git/stash/pop', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), index }), silent: true }),
  gitStashDrop: (bind: GitBind, index: number) =>
    request('/git/stash/drop', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), index }), silent: true }),
  gitCherryPick: (bind: GitBind, sha: string) =>
    request('/git/cherry-pick', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), sha }), silent: true }),
  gitRevertCommit: (bind: GitBind, sha: string) =>
    request('/git/revert-commit', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), sha }), silent: true }),
  gitReset: (bind: GitBind, sha: string, mode: 'soft' | 'mixed') =>
    request('/git/reset', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), sha, mode }), silent: true }),
  gitMerge: (bind: GitBind, branch: string) =>
    request('/git/merge', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), branch }), silent: true }),
  gitRebase: (bind: GitBind, branch: string) =>
    request('/git/rebase', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), branch }), silent: true }),
  gitOperationContinue: (bind: GitBind) =>
    request('/git/operation/continue', {
      method: 'POST',
      body: JSON.stringify(gitBindBody(bind)),
      silent: true,
    }),
  gitOperationAbort: (bind: GitBind) =>
    request('/git/operation/abort', {
      method: 'POST',
      body: JSON.stringify(gitBindBody(bind)),
      silent: true,
    }),
  gitGenerateCommitMessage: (bind: GitBind) =>
    request<AiCommitGeneratedMessage>('/git/commit-message', {
      method: 'POST',
      body: JSON.stringify(gitBindBody(bind)),
      silent: true,
    }),
  gitCheckout: (bind: GitBind, branch: string) =>
    request('/git/checkout', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), branch }), silent: true }),
  gitCreateBranch: (bind: GitBind, name: string) =>
    request('/git/branch', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), name }), silent: true }),
  gitDeleteBranch: (bind: GitBind, name: string, force: boolean) =>
    request('/git/branch/delete', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), name, force }), silent: true }),
  gitRenameBranch: (bind: GitBind, name: string, newName: string) =>
    request('/git/branch/rename', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), name, new_name: newName }), silent: true }),
  gitDeleteRemoteBranch: (bind: GitBind, name: string, remote: string) =>
    request('/git/branch/delete-remote', { method: 'POST', body: JSON.stringify({ ...gitBindBody(bind), name, remote }), silent: true }),
  gitPush: (bind: GitBind) =>
    request('/git/push', { method: 'POST', body: JSON.stringify(gitBindBody(bind)), silent: true }),
  gitPull: (bind: GitBind) =>
    request('/git/pull', { method: 'POST', body: JSON.stringify(gitBindBody(bind)), silent: true }),
  gitFetch: (bind: GitBind) =>
    request('/git/fetch', { method: 'POST', body: JSON.stringify(gitBindBody(bind)), silent: true }),
}

// ── Git panel types ──
export interface GitBind {
  session?: string
  workspaceId?: string
  projectId?: string
}

function gitBindQuery(bind: GitBind): string {
  const parts: string[] = []
  if (bind.session) parts.push(`session=${bind.session}`)
  if (bind.workspaceId) parts.push(`workspace_id=${bind.workspaceId}`)
  if (bind.projectId) parts.push(`workspace=${bind.projectId}`)
  return parts.join('&')
}

function gitBindBody(bind: GitBind): { session?: string; workspace_id?: string; workspace?: string } {
  return {
    ...(bind.session ? { session: bind.session } : {}),
    ...(bind.workspaceId ? { workspace_id: bind.workspaceId } : {}),
    ...(bind.projectId ? { workspace: bind.projectId } : {}),
  }
}

export interface GitStatusEntry {
  path: string
  orig_path?: string
  index_status: string
  worktree_status: string
  conflicted: boolean
}

export type GitOperationKind = 'merge' | 'rebase' | 'cherry_pick' | 'revert' | 'am'

/** Paused merge/rebase/cherry-pick/revert/am detected on disk (plan D5). */
export interface GitInProgress {
  kind: GitOperationKind
  /** Unmerged entries currently in the index. */
  conflicted: number
}

export interface GitStatus {
  is_repo: boolean
  repo_root?: string
  branch?: string | null
  detached?: boolean
  upstream?: string | null
  ahead?: number
  behind?: number
  entries?: GitStatusEntry[]
  in_progress?: GitInProgress | null
}

export interface GitLogEntry {
  sha: string
  short_sha: string
  author: string
  date: string
  subject: string
}

export interface GitCommitDetail {
  sha: string
  short_sha: string
  author: string
  email: string
  date: string
  message: string
  diff: string
  truncated: boolean
  /** Files touched by the commit (`git show --name-status`). */
  files: GitChangedFile[]
  /** True when the file list hit the server-side cap. */
  files_truncated: boolean
}

export interface GitBranch {
  name: string
  current: boolean
  /** Short upstream ref (e.g. `origin/dev`) when the branch tracks one. */
  upstream?: string
}

export interface GitStashEntry {
  index: number
  date: string
  message: string
}

export type GitHunkAction = 'stage' | 'unstage' | 'revert'

/** One apply-able hunk. `patch` is an opaque token echoed back to `/git/hunk`. */
export interface GitHunk {
  /** The `@@ ... @@` line, matched against the display parser before use. */
  header: string
  patch: string
}

export interface GitHunksResponse {
  diff: string
  truncated: boolean
  hunks: GitHunk[]
  /** Effective context-line count used to build `hunks` (server-clamped). */
  context_lines: number
  root: string
}

/** One changed file from `--name-status` (branch comparison or commit). */
export interface GitChangedFile {
  path: string
  /** Rename/copy source when `status` is `R`/`C`. */
  orig_path?: string
  /** Single status letter: A/M/D/R/C/T/U. */
  status: string
}

export interface GitRangeOverview {
  merge_base: string
  files: GitChangedFile[]
  /** True when the file list hit the server-side cap. */
  files_truncated: boolean
  diff: string
  truncated: boolean
  root: string
}

// ── AI commit message settings ──
export type AiCommitProvider = 'off' | 'openai' | 'anthropic'

export type AiCommitKeySource = 'file' | 'env' | null

export interface AiCommitConfig {
  provider: AiCommitProvider
  base_url: string
  model: string
  /** Server only reports presence; the key itself is never returned. */
  has_api_key: boolean
  /** `file` = stored literal, `env` = `$VAR` reference resolved at request time. */
  api_key_source: AiCommitKeySource
  api_key_env: string | null
  /** `false` when the referenced environment variable is not currently set. */
  api_key_env_set: boolean | null
}

export interface AiCommitModel {
  id: string
  label: string
}

export interface AiCommitGeneratedMessage {
  message: string
  provider: AiCommitProvider
  model: string
  file_count: number
  omitted_files: number
  omitted_chars: number
}
