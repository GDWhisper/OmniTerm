import { describe, expect, it } from 'vitest'
import { defaultSessionName, sessionDisplayName, titleBarSessionName } from './sessionDisplayName'

const agents = [
  { id: 'a-codebuddy', display_name: 'CodeBuddy' },
  { id: 'a-opencode', display_name: 'OpenCode' },
]

/** 固定为本地时区解析（与生产口径一致：默认名用浏览器本地时间）。 */
const CREATED_AT = '2026-10-14T11:45:32.000Z'

describe('sessionDisplayName', () => {
  it('用户手写名优先级最高——agent 有标题也不覆盖', () => {
    expect(
      sessionDisplayName(
        { name: '我自己的名字', agent_title: 'agent 自动标题', agent_id: 'a-codebuddy', created_at: CREATED_AT },
        agents,
        '未命名',
      ),
    ).toBe('我自己的名字')
  })

  it('用户没命名时用 agent 侧标题', () => {
    expect(
      sessionDisplayName(
        { name: null, agent_title: '检查待提交改动', agent_id: 'a-codebuddy', created_at: CREATED_AT },
        agents,
        '未命名',
      ),
    ).toBe('检查待提交改动')
  })

  it('空串 name 不算用户命名（trim 后为空）', () => {
    expect(
      sessionDisplayName(
        { name: '   ', agent_title: 'agent 标题', agent_id: 'a-codebuddy', created_at: CREATED_AT },
        agents,
        '未命名',
      ),
    ).toBe('agent 标题')
  })

  it('agent 也没有标题时回落到宿主默认名', () => {
    expect(
      sessionDisplayName(
        { name: undefined, agent_title: null, agent_id: 'a-codebuddy', created_at: CREATED_AT },
        agents,
        '未命名',
      ),
    ).toBe(defaultSessionName(agents[0], CREATED_AT))
  })

  it('tmux/pty 会话（无 agent_id）回落到引擎会话名', () => {
    expect(
      sessionDisplayName(
        { name: undefined, tmux_session_name: 'lt_abc123', created_at: CREATED_AT },
        agents,
        '未命名',
      ),
    ).toBe('lt_abc123')
  })

  it('全空时给「未命名」', () => {
    expect(sessionDisplayName({ created_at: CREATED_AT }, agents, '未命名')).toBe('未命名')
  })

  it('agent_id 指向已删除的 agent 时不崩，回落到未命名', () => {
    expect(
      sessionDisplayName({ agent_id: 'gone', created_at: CREATED_AT }, agents, '未命名'),
    ).toBe('未命名')
  })

  it('created_at 非法时不渲染 Invalid Date', () => {
    expect(
      sessionDisplayName({ agent_id: 'a-codebuddy', created_at: 'not-a-date' }, agents, '未命名'),
    ).toBe('未命名')
  })
})

describe('defaultSessionName', () => {
  it('形态是 ${agent}_${MMdd-HHmmss}（本地时间，秒级避免同分钟重名）', () => {
    // 2026-10-14T11:45:32Z：具体数值随时区而变，这里只断言形态与自洽性。
    const d = new Date(CREATED_AT)
    const expected = `${agents[0].display_name}_${String(d.getMonth() + 1).padStart(2, '0')}${String(
      d.getDate(),
    ).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(
      d.getSeconds(),
    ).padStart(2, '0')}`
    expect(defaultSessionName(agents[0], CREATED_AT)).toBe(expected)
    expect(defaultSessionName(agents[0], CREATED_AT)).toMatch(/^CodeBuddy_\d{4}-\d{6}$/)
  })

  it('已知边界：同一秒内创建的两个会话仍会重名（未做唯一性保证）', () => {
    // 加秒只把重名概率降到「同一秒批量创建」，不是唯一性约束。
    const a = defaultSessionName(agents[0], '2026-08-29T00:27:10.000Z')
    const b = defaultSessionName(agents[0], '2026-08-29T00:27:10.900Z')
    expect(a).toBe(b)
  })

  it('distinguishes two sessions created in the same minute', () => {
    const a = defaultSessionName(agents[0], '2026-08-29T00:27:10.000Z')
    const b = defaultSessionName(agents[0], '2026-08-29T00:27:50.000Z')
    expect(a).not.toBe(b)
  })

  it('缺 agent 或 created_at 时返回空串（让调用方走下一级兜底）', () => {
    expect(defaultSessionName(undefined, CREATED_AT)).toBe('')
    expect(defaultSessionName(agents[0], undefined)).toBe('')
  })
})


describe('titleBarSessionName（终端标题栏接线）', () => {
  const named = { name: 'my-session' }
  const titled = { agent_title: 'Agent Title' }
  const bare = {}

  it('prefers the external tmux session name', () => {
    expect(titleBarSessionName('ext-1', named as never, agents, '未命名')).toBe('ext-1')
  })

  it('returns null without an active session', () => {
    expect(titleBarSessionName(null, null, agents, '未命名')).toBeNull()
    expect(titleBarSessionName(null, undefined, agents, '未命名')).toBeNull()
  })

  it('uses the user-written name', () => {
    expect(titleBarSessionName(null, named as never, agents, '未命名')).toBe('my-session')
  })

  it('falls back to agent_title for unnamed sessions', () => {
    expect(titleBarSessionName(null, titled as never, agents, '未命名')).toBe('Agent Title')
  })

  it('falls back to the unnamed label instead of returning an empty string', () => {
    expect(titleBarSessionName(null, bare as never, agents, '未命名')).toBe('未命名')
  })
})
