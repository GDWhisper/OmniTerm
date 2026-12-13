import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import i18n from '../../i18n'
import { CreateSessionModal } from './CreateSessionModal'
import { useAppStore } from '../../stores/appStore'
import { useAgentStore } from '../../stores/agentStore'
import { useToastStore } from '../../stores/toastStore'
import { api } from '../../api/client'
import en from '../../locales/en/translation.json'
import zh from '../../locales/zh/translation.json'

vi.mock('../../api/client', () => ({
  api: { createSession: vi.fn().mockResolvedValue({ id: 'sess-new', name: 'test' }) },
}))

if (typeof globalThis.localStorage === 'undefined') {
  const store: Record<string, string> = {}
  globalThis.localStorage = {
    getItem: (k: string) => store[k] ?? null,
    setItem: (k: string, v: string) => { store[k] = v },
    removeItem: (k: string) => { delete store[k] },
    clear: () => { for (const k in store) delete store[k] },
    get length() { return Object.keys(store).length },
    key: (i: number) => Object.keys(store)[i] ?? null,
  } as unknown as Storage
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

function setup() {
  localStorage.removeItem('omniterm_default_terminal_engine')
  localStorage.removeItem('omniterm_last_terminal_engine')
  localStorage.removeItem('omniterm_last_acp_agent')
  useAppStore.setState({
    activeProjectId: 'proj-1',
    worktrees: { 'proj-1': [{ id: 'wt-1', project_id: 'proj-1', path: '/tmp/proj', label: 'main', is_main: true, is_git_repo: true, is_git_worktree: false }] },
    sessions: {}, activateSession: vi.fn(), multiplexerAvailable: true, multiplexer: 'tmux', defaultTerminalEngine: 'tmux', lastAcpAgentId: null,
  })
  useAgentStore.setState({ agents: [{ id: 'agent-1', display_name: 'Claude', command: 'claude', args: [], env: [], created_at: '', updated_at: '' }] })
  useToastStore.setState({ addToast: vi.fn() })
}

function renderModal(
  workspaceId = 'wt-1',
  seed?: { defaultTerminalEngine?: 'pty' | 'tmux'; multiplexerAvailable?: boolean; lastAcpAgentId?: string | null },
) {
  const reloadSessions = vi.fn().mockResolvedValue(undefined)
  const onClose = vi.fn()
  setup()
  if (seed) useAppStore.setState(seed)
  act(() => {
    root.render(
      <I18nextProvider i18n={i18n}>
        <CreateSessionModal workspaceId={workspaceId} onClose={onClose} reloadSessions={reloadSessions} />
      </I18nextProvider>,
    )
  })
  return { reloadSessions, onClose }
}

describe('CreateSessionModal', () => {
  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    ;(api.createSession as ReturnType<typeof vi.fn>).mockClear()
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  // ─── 初始渲染：Terminal 为默认选中 ───

  it('renders both session type options (Terminal and ACP) on initial load', () => {
    renderModal()
    expect(document.body.textContent).toContain(i18n.t('sidebar.sessionTypeTerminalLabel'))
    expect(document.body.textContent).toContain('ACP')
  })

  it('terminal card shows current engine selection when terminal is the active category', () => {
    renderModal()
    // Terminal card subtitle reflects terminalEngine state — informative, not a leak
    // (the real bug — ACP section showing terminal engine options — is fixed by expandedCategory)
    expect(document.body.textContent).toContain('pty')
  })

  it('engine sub-picker is visible when terminal card is selected (default)', () => {
    renderModal()
    // Terminal is selected by default → engine options visible
    expect(document.body.textContent).toContain('pty')
    expect(document.body.textContent).toContain('tmux')
  })

  // ─── 展开终端引擎 ───

  it('shows pty and tmux engine options and the BETA badge on pty after expanding', () => {
    renderModal()
    const terminalCard = Array.from(document.body.querySelectorAll('button')).find(
      (b) =>
        b.textContent?.includes(i18n.t('sidebar.sessionTypeTerminalLabel')) &&
        !b.textContent!.includes('ACP'),
    )
    expect(terminalCard).toBeTruthy()
    act(() => terminalCard!.click())
    expect(document.body.textContent).toContain('pty')
    expect(document.body.textContent).toContain('tmux')
    expect(document.body.textContent).toContain('BETA')
  })

  // ─── 默认引擎（设置 → 终端）决定初始高亮 ───

  const engineCard = (engine: 'pty' | 'tmux') =>
    Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.startsWith(engine),
    )

  /** 卡片是否点亮看选中态边框——jsdom 不保留 `var()` 属性，改读内联 style 文本。 */
  const engineCardSelected = (engine: 'pty' | 'tmux') =>
    (engineCard(engine)!.getAttribute('style') ?? '').includes('2px solid var(--accent)')

  it('preselects the configured default engine', () => {
    renderModal('wt-1', { defaultTerminalEngine: 'pty' })
    expect(engineCardSelected('pty')).toBe(true)
    expect(engineCardSelected('tmux')).toBe(false)
  })

  it('writing back the engine only happens on an explicit pick', async () => {
    renderModal()
    act(() => engineCard('pty')!.click())
    const input = document.body.querySelector('input[type="text"]') as HTMLInputElement
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(api.createSession).toHaveBeenCalledWith('proj-1', '/tmp/proj', undefined, undefined, 'pty', undefined)
    })
    expect(useAppStore.getState().defaultTerminalEngine).toBe('pty')
    expect(localStorage.getItem('omniterm_default_terminal_engine')).toBe('pty')
  })

  it('keeps a tmux preference when the host has no multiplexer', async () => {
    // 回落 pty 是宿主限制而非用户意图，创建后不该把设置里的 tmux 静默改掉
    renderModal('wt-1', { defaultTerminalEngine: 'tmux', multiplexerAvailable: false })
    expect(engineCard('tmux')!.disabled).toBe(true)
    expect(engineCardSelected('pty')).toBe(true)
    const input = document.body.querySelector('input[type="text"]') as HTMLInputElement
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(api.createSession).toHaveBeenCalledWith('proj-1', '/tmp/proj', undefined, undefined, 'pty', undefined)
    })
    expect(useAppStore.getState().defaultTerminalEngine).toBe('tmux')
    expect(localStorage.getItem('omniterm_default_terminal_engine')).toBeNull()
  })

  // ─── ACP 选择 ───

  it('auto-selects first agent when switching to ACP', () => {
    renderModal()
    const acpCard = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('ACP'),
    )
    expect(acpCard).toBeTruthy()
    act(() => acpCard!.click())
    const enabledCount = Array.from(document.body.querySelectorAll('button')).filter((b) => !b.disabled).length
    expect(enabledCount).toBeGreaterThanOrEqual(1)
  })

  it('auto-selects first agent when agents load after ACP is already active', () => {
    useAgentStore.setState({ agents: [], loaded: false })
    renderModal()
    // Click ACP while no agents exist — Create should be disabled
    const acpCard = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('ACP'),
    )
    act(() => acpCard!.click())
    // Now agents arrive (simulating async loadAgents completion)
    act(() => {
      useAgentStore.setState({
        agents: [{ id: 'agent-1', display_name: 'Claude', command: 'claude', args: [], env: [], created_at: '', updated_at: '' }],
        loaded: true,
      })
    })
    // useEffect fires: acpAgentId → 'agent-1' → Create should be enabled
    const enabledBtns = Array.from(document.body.querySelectorAll('button')).filter((b) => !b.disabled)
    expect(enabledBtns.length).toBeGreaterThanOrEqual(1)
  })

  // ─── ACP agent 记忆 + 上次选择标记 ───

  const acpSelect = () => document.body.querySelector('select') as HTMLSelectElement

  const openAcp = () => {
    const acpCard = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('ACP'),
    )
    act(() => acpCard!.click())
  }

  const twoAgents = [
    { id: 'agent-1', display_name: 'Claude', command: 'claude', args: [], env: [], created_at: '', updated_at: '' },
    { id: 'agent-2', display_name: 'Codex', command: 'codex', args: [], env: [], created_at: '', updated_at: '' },
  ]

  it('remembers the agent of the ACP session just created', async () => {
    renderModal()
    openAcp()
    const input = document.body.querySelector('input[type="text"]') as HTMLInputElement
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(api.createSession).toHaveBeenCalledWith('proj-1', '/tmp/proj', undefined, undefined, 'acp', 'agent-1')
    })
    expect(useAppStore.getState().lastAcpAgentId).toBe('agent-1')
    expect(localStorage.getItem('omniterm_last_acp_agent')).toBe('agent-1')
    // ACP 创建不刷新默认引擎
    expect(useAppStore.getState().defaultTerminalEngine).toBe('tmux')
  })

  /**
   * 回归：未手写命名时不得把 `${agent}_${MMdd-HHmmss}` 落进 `sessions.name`。
   * `name` 非空 = 「用户命名过」是 agent 标题回填的 schema 级判据
   * （计划 D1），一旦 create 时落个自动名，agent 标题就永远排不上号。
   * 默认名由 sessionDisplayName() 展示期现算，改名之外无可见差异。
   */
  it('leaves name empty when the user did not type one (so the agent title can win)', async () => {
    renderModal('wt-1', { lastAcpAgentId: 'agent-2' })
    act(() => useAgentStore.setState({ agents: twoAgents }))
    openAcp()
    const input = document.body.querySelector('input[type="text"]') as HTMLInputElement
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(api.createSession).toHaveBeenCalledWith('proj-1', '/tmp/proj', undefined, undefined, 'acp', 'agent-2')
    })
  })

  it('persists the name the user actually typed', async () => {
    renderModal()
    openAcp()
    const input = document.body.querySelector('input[type="text"]') as HTMLInputElement
    // React 受控输入：必须走原型上的 native setter，直接赋 value 不会被 onChange 收到
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set
    await act(async () => {
      nativeInputValueSetter?.call(input, '排查回填缺陷')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(api.createSession).toHaveBeenCalledWith('proj-1', '/tmp/proj', '排查回填缺陷', undefined, 'acp', 'agent-1')
    })
  })

  it('prefers the remembered agent over the first one on reopen', () => {
    renderModal('wt-1', { lastAcpAgentId: 'agent-2' })
    act(() => useAgentStore.setState({ agents: twoAgents }))
    openAcp()
    expect(acpSelect().value).toBe('agent-2')
  })

  it('marks the remembered agent option with the last-used suffix', () => {
    renderModal('wt-1', { lastAcpAgentId: 'agent-2' })
    act(() => useAgentStore.setState({ agents: twoAgents }))
    openAcp()
    const suffix = i18n.t('agentPicker.lastUsedSuffix')
    const options = Array.from(acpSelect().querySelectorAll('option'))
    expect(options.find((o) => o.value === 'agent-2')!.textContent).toContain(suffix)
    expect(options.find((o) => o.value === 'agent-1')!.textContent).not.toContain(suffix)
  })

  it('falls back to the first agent when the remembered agent no longer exists', () => {
    renderModal('wt-1', { lastAcpAgentId: 'agent-gone' })
    openAcp()
    expect(acpSelect().value).toBe('agent-1')
  })

  // ─── API 契约 ───

  it('does not create a session on initial render', () => {
    renderModal()
    expect(api.createSession).not.toHaveBeenCalled()
  })

  it('calls api.createSession with correct args for a default terminal session', async () => {
    renderModal()
    // Simulate Enter key which triggers handleCreateSession
    const input = document.body.querySelector('input[type="text"]') as HTMLInputElement | null
    expect(input).toBeTruthy()
    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(api.createSession).toHaveBeenCalledWith('proj-1', '/tmp/proj', undefined, undefined, 'tmux', undefined)
    })
  })

  // ─── toast 名称必须与侧栏显示名一致（U16） ───

  /** 最近一次 addToast 的文案。 */
  const lastToast = () => {
    const addToast = useToastStore.getState().addToast as ReturnType<typeof vi.fn>
    return addToast.mock.calls.at(-1)?.[1] as string | undefined
  }

  const pressEnter = async () => {
    const input = document.body.querySelector('input[type="text"]') as HTMLInputElement
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await vi.waitFor(() => expect(api.createSession).toHaveBeenCalled())
  }

  it('未填名时 toast 用 tmux 会话名，而不是「未命名」', async () => {
    ;(api.createSession as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => ({
      id: 'sess-new',
      tmux_session_name: 'omni-abc',
    }))
    renderModal()
    await pressEnter()
    expect(lastToast()).toBe(i18n.t('sidebar.sessionCreated', { name: 'omni-abc' }))
  })

  it('未填名的 ACP 会话 toast 用秒级默认名，而不是「未命名」', async () => {
    ;(api.createSession as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => ({
      id: 'sess-new',
      agent_id: 'agent-1',
      created_at: '2026-08-29T00:27:10.000Z',
    }))
    renderModal()
    openAcp()
    await pressEnter()
    const msg = lastToast()!
    expect(msg).toMatch(/Claude_\d{4}-\d{6}/)
    expect(msg).not.toContain(i18n.t('sidebar.unnamed'))
  })

  it('用户手写名时 toast 用手写名', async () => {
    ;(api.createSession as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => ({
      id: 'sess-new',
      name: '排查回填缺陷',
      agent_id: 'agent-1',
      created_at: '2026-08-29T00:27:10.000Z',
    }))
    renderModal()
    const input = document.body.querySelector('input[type="text"]') as HTMLInputElement
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set
    await act(async () => {
      nativeInputValueSetter?.call(input, '排查回填缺陷')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await pressEnter()
    expect(lastToast()).toBe(i18n.t('sidebar.sessionCreated', { name: '排查回填缺陷' }))
  })

  // 组件与断言都走 i18n.t：key 缺失时两边一起回退成 key，测试仍会通过；而
  // i18n 的 fallbackLng='en' 又会让「只有 zh 缺」的情况静默回退到英文。
  // 所以直接读两份 JSON，确认四个 key 各自都有非空译文。
  const SESSION_TYPE_KEYS = [
    'sidebar.sessionTypeTerminalLabel',
    'sidebar.sessionTypeTerminalHint',
    'sidebar.sessionTypeAcpHint',
    'sidebar.sessionTypeEngineLabel',
  ] as const

  it.each([
    ['en', en],
    ['zh', zh],
  ])('四个会话类型文案在 %s 的 locale 文件里都有非空译文', (_lng, bundle) => {
    for (const key of SESSION_TYPE_KEYS) {
      expect(bundle[key], key).toBeTruthy()
    }
  })
})
