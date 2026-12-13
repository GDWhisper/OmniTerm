import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { SessionRow, type SessionRowProps } from './SessionRow'
import type { Session } from '../../api/client'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { value?: number }) =>
      typeof options?.value === 'number' ? `${key}:${options.value}` : key,
  }),
}))

/** jsdom 把内联 hex 归一化成 rgb()，这里写序列化后的值。 */
const ALIVE_COLOR = 'rgb(126, 231, 135)'
const RELEASED_COLOR = 'rgb(184, 166, 138)'
const TERMINAL_COLOR = 'rgb(201, 184, 138)'

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 's1',
    project_id: 'p1',
    workspace_path: '/repo/main',
    name: 'session-1',
    tmux_session_name: 'omni-s1',
    hook_enabled: false,
    created_at: '2026-01-01T00:00:00Z',
    runtime_kind: 'acp',
    ...overrides,
  }
}

function baseProps(overrides: Partial<SessionRowProps> = {}): SessionRowProps {
  return {
    session: makeSession(),
    isActive: false,
    attnReason: undefined,
    activity: undefined,
    selectionMode: false,
    isSelected: false,
    isMobile: true,
    onActivate: vi.fn(),
    onToggleSelect: vi.fn(),
    onContextMenu: vi.fn(),
    onReleaseRequest: vi.fn(),
    onArchiveRequest: vi.fn(),
    onDeleteRequest: vi.fn(),
    ...overrides,
  }
}

describe('SessionRow 交互', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    document.body.removeChild(container)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function renderRow(props: SessionRowProps): HTMLElement {
    act(() => {
      root.render(<SessionRow {...props} />)
    })
    const row = container.querySelector('.sidebar-session-item') as HTMLElement
    expect(row).toBeTruthy()
    return row
  }

  // jsdom has no TouchEvent constructor; shape the event close enough for
  // useLongPress（与 useLongPress.test.ts 同一手法）。
  function fireTouch(el: Element, type: string, x: number, y: number) {
    const ev = new Event(type, { bubbles: true })
    Object.defineProperty(ev, 'touches', { value: [{ clientX: x, clientY: y }] })
    act(() => {
      el.dispatchEvent(ev)
    })
  }

  it('点击激活会话（非选择模式）', () => {
    const onActivate = vi.fn()
    const row = renderRow(baseProps({ onActivate }))

    act(() => {
      row.click()
    })
    expect(onActivate).toHaveBeenCalledWith('s1')
  })

  it('右键阻止默认菜单并上报锚点坐标', () => {
    const onContextMenu = vi.fn()
    const row = renderRow(baseProps({ onContextMenu }))

    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 60 })
    act(() => {
      row.dispatchEvent(ev)
    })

    expect(ev.defaultPrevented).toBe(true)
    expect(onContextMenu).toHaveBeenCalledTimes(1)
    const [session, point] = onContextMenu.mock.calls[0]
    expect(session.id).toBe('s1')
    expect(point).toEqual({ x: 40, y: 60 })
  })

  it('长按 500ms 触发菜单；抬手补发的 click 不激活会话', () => {
    vi.useFakeTimers()
    const onContextMenu = vi.fn()
    const onActivate = vi.fn()
    const row = renderRow(baseProps({ onContextMenu, onActivate }))

    fireTouch(row, 'touchstart', 12, 34)
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(onContextMenu).toHaveBeenCalledTimes(1)
    expect(onContextMenu.mock.calls[0][1]).toEqual({ x: 12, y: 34 })

    // 浏览器在 touchend 后向 touchstart 目标补发一次 click——
    // 没有抑制的话这里会激活会话（长按弹菜单时同时切换视图）。
    fireTouch(row, 'touchend', 12, 34)
    act(() => {
      row.click()
    })
    expect(onActivate).not.toHaveBeenCalled()
  })

  it('位移超过阈值取消长按（滚动保护）', () => {
    vi.useFakeTimers()
    const onContextMenu = vi.fn()
    const row = renderRow(baseProps({ onContextMenu }))

    fireTouch(row, 'touchstart', 0, 0)
    fireTouch(row, 'touchmove', 40, 40)
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(onContextMenu).not.toHaveBeenCalled()
  })

  it('非移动端不启用长按', () => {
    vi.useFakeTimers()
    const onContextMenu = vi.fn()
    const row = renderRow(baseProps({ onContextMenu, isMobile: false }))

    fireTouch(row, 'touchstart', 0, 0)
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(onContextMenu).not.toHaveBeenCalled()
  })

  it('选择模式：点击行切换选中而非激活，勾选框反映选中态', () => {
    const onActivate = vi.fn()
    const onToggleSelect = vi.fn()
    const row = renderRow(
      baseProps({ selectionMode: true, isSelected: true, onActivate, onToggleSelect }),
    )

    const checkbox = row.querySelector('input.fm-checkbox') as HTMLInputElement
    expect(checkbox).toBeTruthy()
    expect(checkbox.checked).toBe(true)

    act(() => {
      row.click()
    })
    expect(onToggleSelect).toHaveBeenCalledWith('s1')
    expect(onActivate).not.toHaveBeenCalled()
  })

  it('选择模式：勾选框点击只切换一次（不冒泡到行）', () => {
    const onToggleSelect = vi.fn()
    const row = renderRow(baseProps({ selectionMode: true, onToggleSelect }))
    const checkbox = row.querySelector('input.fm-checkbox') as HTMLInputElement

    act(() => {
      checkbox.click()
    })
    expect(onToggleSelect).toHaveBeenCalledTimes(1)
  })

  it('选择模式：右键不弹菜单，且不渲染行内操作按钮', () => {
    const onContextMenu = vi.fn()
    const row = renderRow(baseProps({ selectionMode: true, onContextMenu }))

    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    act(() => {
      row.dispatchEvent(ev)
    })
    expect(onContextMenu).not.toHaveBeenCalled()
    expect(row.querySelector('.row-action')).toBeNull()
    expect(row.querySelector('.session-actions')).toBeNull()
    expect(row.classList.contains('has-actions')).toBe(false)
    // 选择模式没有动作要让位，时间槽保持可见
    expect(row.querySelector('time.session-age')).toBeTruthy()
  })

  it('常规模式：行内不再有重命名按钮，删除按钮保留', () => {
    renderRow(baseProps())
    expect(container.querySelector('button[title="sidebar.rename"]')).toBeNull()
    expect(container.querySelector('button[title="sidebar.delete"]')).toBeTruthy()
  })

  it('删除按钮把锚定矩形随删除目标一起上报', () => {
    const onDeleteRequest = vi.fn()
    renderRow(baseProps({ onDeleteRequest }))
    const btn = container.querySelector('button[title="sidebar.delete"]') as HTMLButtonElement
    vi.spyOn(btn, 'getBoundingClientRect').mockReturnValue({
      left: 180,
      top: 240,
      right: 200,
      bottom: 260,
      width: 20,
      height: 20,
      x: 180,
      y: 240,
      toJSON: () => ({}),
    })

    act(() => btn.click())

    expect(onDeleteRequest).toHaveBeenCalledTimes(1)
    expect(onDeleteRequest.mock.calls[0][0]).toMatchObject({
      type: 'session',
      id: 's1',
      anchor: { rect: { left: 180, top: 240, right: 200, bottom: 260 } },
    })
  })

  it('时间优先取最近一次 turn 定稿时刻', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-24T12:00:00Z'))
    const lastTurnAt = '2026-10-24T10:00:00Z'
    const row = renderRow(
      baseProps({
        session: makeSession({
          created_at: '2026-09-01T00:00:00Z',
          last_turn_at: lastTurnAt,
        }),
      }),
    )

    const time = row.querySelector('time.session-age') as HTMLTimeElement
    expect(time.getAttribute('datetime')).toBe(lastTurnAt)
    expect(time.textContent).toBe('sidebar.ageHour:2')
  })

  it('没有 turn 记录时时间回退到创建时刻', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-24T12:00:00Z'))
    const createdAt = '2026-10-24T09:00:00Z'
    const row = renderRow(baseProps({ session: makeSession({ created_at: createdAt }) }))

    const time = row.querySelector('time.session-age') as HTMLTimeElement
    expect(time.getAttribute('datetime')).toBe(createdAt)
    expect(time.textContent).toBe('sidebar.ageHour:3')
  })

  it('一分钟内显示「刚刚」', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-24T12:00:00Z'))
    const row = renderRow(
      baseProps({ session: makeSession({ created_at: '2026-10-24T11:59:30Z' }) }),
    )

    expect(row.querySelector('time.session-age')?.textContent).toBe('sidebar.ageNow')
  })

  it('标题溢出时挂渐隐 class 并写入 marquee 距离', () => {
    let resizeCallback: ResizeObserverCallback | undefined
    class SpyResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', SpyResizeObserver as unknown as typeof ResizeObserver)

    const row = renderRow(baseProps())
    const title = row.querySelector('.session-name') as HTMLElement
    const titleText = row.querySelector('.session-name-text') as HTMLElement
    // 溢出判据 = 内容宽 - 视口宽（共用 useOverflowDistance）
    Object.defineProperty(titleText, 'offsetWidth', { configurable: true, value: 220 })
    Object.defineProperty(title, 'clientWidth', { configurable: true, value: 100 })

    act(() => {
      resizeCallback?.([], null as unknown as ResizeObserver)
    })

    expect(title.classList.contains('is-overflowing')).toBe(true)
    expect(title.style.getPropertyValue('--session-marquee-distance')).toBe('120px')
    expect(title.style.getPropertyValue('--session-marquee-duration')).toBe('6s')
  })

  it('ACP 在线会话的时间槽按 3 个行内动作展开', () => {
    const row = renderRow(
      baseProps({ session: makeSession({ acp_process_alive: true }) }),
    )

    expect(row.classList.contains('has-actions')).toBe(true)
    expect(row.style.getPropertyValue('--session-action-count')).toBe('3')
    expect(row.querySelectorAll('.session-actions .row-action')).toHaveLength(3)
    expect(row.querySelector('time.session-age')).toBeTruthy()
  })

  it('终端会话只预留删除按钮的时间槽', () => {
    const row = renderRow(
      baseProps({ session: makeSession({ runtime_kind: 'tmux', tmux_session_name: 'omni-s1' }) }),
    )

    expect(row.style.getPropertyValue('--session-action-count')).toBe('1')
    expect(row.querySelectorAll('.session-actions .row-action')).toHaveLength(1)
  })

  it('ACP 会话徽标是 A，终端会话是 >_（U17）', () => {
    const acp = renderRow(baseProps({ session: makeSession({ runtime_kind: 'acp' }) }))
    expect(acp.querySelector('.status-badge-3d')?.textContent).toBe('A')

    const tmux = renderRow(baseProps({ session: makeSession({ runtime_kind: 'tmux' }) }))
    expect(tmux.querySelector('.status-badge-3d')?.textContent).toBe('>_')

    const pty = renderRow(baseProps({ session: makeSession({ runtime_kind: 'pty' }) }))
    expect(pty.querySelector('.status-badge-3d')?.textContent).toBe('>_')
  })

  // 同一 root 连续 render 会复用 DOM 节点，属性必须在下一次 render 前读出来。
  const badgeOf = (props: SessionRowProps) => {
    const badge = renderRow(props).querySelector<HTMLElement>('.status-badge-3d')!
    return { color: badge.style.color, title: badge.getAttribute('title') }
  }

  it('ACP 徽标保留「绿=进程驻留 / 灰=已释放」的颜色语义', () => {
    // 回归保护：U17 重构曾把颜色收敛成常量，导致 A 恒为灰（审核 major）。
    expect(
      badgeOf(baseProps({ session: makeSession({ runtime_kind: 'acp', acp_process_alive: true }) })),
    ).toEqual({ color: ALIVE_COLOR, title: 'sidebar.acpRunning' })
    expect(
      badgeOf(
        baseProps({ session: makeSession({ runtime_kind: 'acp', acp_process_alive: false }) }),
      ),
    ).toEqual({ color: RELEASED_COLOR, title: 'sidebar.acpReleased' })
  })

  it('终端徽标用中性色，且未知 runtime_kind 不误标成 tmux', () => {
    expect(badgeOf(baseProps({ session: makeSession({ runtime_kind: 'tmux' }) }))).toEqual({
      color: TERMINAL_COLOR,
      title: 'sidebar.sessionTypeTmuxLabel',
    })
    expect(badgeOf(baseProps({ session: makeSession({ runtime_kind: 'pty' }) }))).toEqual({
      color: TERMINAL_COLOR,
      title: 'sidebar.sessionTypePtyLabel',
    })
    expect(
      badgeOf(baseProps({ session: makeSession({ runtime_kind: 'future-kind' as never }) })),
    ).toEqual({ color: TERMINAL_COLOR, title: 'sidebar.sessionTypeLabel' })
  })

  it('静止会话不画灰色状态点（只留占位，避免像未勾选的 checkbox）', () => {
    const row = renderRow(baseProps({ activity: undefined, attnReason: undefined }))
    const dot = Array.from(row.children).find(
      (c): c is HTMLDivElement => c instanceof HTMLDivElement && c.style.width === '6px',
    )
    expect(dot).toBeTruthy()
    expect(dot!.style.visibility).toBe('hidden')

    const running = renderRow(baseProps({ activity: 'running' }))
    const runningDot = Array.from(running.children).find(
      (c): c is HTMLDivElement => c instanceof HTMLDivElement && c.style.width === '6px',
    )
    expect(runningDot!.style.visibility).toBe('visible')
  })
})
