import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { I18nextProvider } from 'react-i18next'
import i18n from '../../i18n'
import { useAppStore } from '../../stores/appStore'
import { FileManager } from './FileManager'

/**
 * 行内动作的两条入口（U14 修订：桌面悬浮 + 右键/长按菜单）：
 *
 * 1. 图标入口本身是 `<button>`——键盘可聚焦，`tr:focus-within` 才真的有意义。
 * 2. 右键（触屏长按走同一 `openRowMenu`）弹出与图标列同一组动作的菜单；
 *    目录与超限文件不出「编辑」项。
 * 3. 桌面（`hover: hover` + `pointer: fine`）表格带 `fm-actions-overlay`，
 *    操作列宽度为 0；触屏保持常驻列。
 *
 * 长按手势本身不在此测（jsdom 无 TouchEvent 构造器），已实机验证。
 */

vi.mock('../../hooks/useTerminalEngine', () => ({
  useTerminalEngine: () => 'pty',
}))

vi.mock('../../hooks/useFileWatcher', () => ({
  useFileWatcher: () => ({ lastEvent: null }),
}))

vi.mock('./useFileDrag', () => ({
  useFileDrag: () => ({
    preview: { visible: false, x: 0, y: 0, icon: 'file', names: [] },
    dropTarget: null,
    isDragging: false,
    suppressClick: { current: false },
    tableWrapRef: { current: null },
  }),
}))

vi.mock('../../api/client', () => ({
  api: {
    listFiles2: vi.fn().mockResolvedValue({
      files: [
        { path_type: 'File', name: 'a.ts', mtime: 1_700_000_000_000, size: 100 },
        { path_type: 'Dir', name: 'src', mtime: 1_700_000_000_000, size: null },
      ],
      cwd: '/repo',
      is_outside_workspace: false,
      workspace_root: '/repo',
    }),
  },
}))

const SESSION = 's1'
const PROJECT = 'p1'

const originalMatchMedia = window.matchMedia

function stubHoverCapable(capable: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: capable && /hover: hover/.test(query),
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia
}

async function mount(root: ReturnType<typeof createRoot>) {
  await act(async () => {
    root.render(
      <I18nextProvider i18n={i18n}>
        <FileManager />
      </I18nextProvider>,
    )
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 300))
  })
  const table = document.body.querySelector('.fm-table')
  if (!table) throw new Error('file table did not render')
  return table as HTMLElement
}

const rows = () => Array.from(document.body.querySelectorAll('.fm-table tbody tr'))
const menuItems = () =>
  Array.from(document.body.querySelectorAll('.context-menu-item')).map((i) => i.textContent)

async function rightClick(row: Element) {
  await act(async () => {
    row.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 140 }),
    )
  })
}

describe('FileManager 行内动作与菜单', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(async () => {
    await i18n.changeLanguage('en')
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    useAppStore.setState({
      activeSessionId: SESSION,
      activeProjectId: PROJECT,
      rightPanelTab: 'files',
      fmSessionStates: {},
    } as never)
  })

  afterEach(() => {
    root?.unmount()
    container?.remove()
    window.matchMedia = originalMatchMedia
    vi.clearAllMocks()
  })

  it('行内动作入口是 button（键盘可聚焦）', async () => {
    stubHoverCapable(false)
    await mount(root)
    const icons = rows()[0].querySelectorAll('.fm-act-icon')
    expect(icons.length).toBeGreaterThan(0)
    icons.forEach((icon) => expect(icon.tagName).toBe('BUTTON'))
  })

  it('触屏（无 hover）保持常驻操作列，桌面才切到悬浮模式', async () => {
    stubHoverCapable(false)
    let table = await mount(root)
    expect(table.classList.contains('fm-actions-overlay')).toBe(false)
    expect(table.querySelectorAll('colgroup col')[3].getAttribute('style')).toContain('132px')

    root.unmount()
    container.remove()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    stubHoverCapable(true)
    table = await mount(root)
    expect(table.classList.contains('fm-actions-overlay')).toBe(true)
    // 悬浮模式下操作列零宽：宽度全部让给名称列
    expect(table.querySelectorAll('colgroup col')[3].getAttribute('style')).toContain('0px')
  })

  it('右键文件行：复制 / 编辑 / 重命名 / 删除四项', async () => {
    stubHoverCapable(false)
    await mount(root)
    await rightClick(rows()[0])
    expect(menuItems()).toEqual([
      i18n.t('fm.copyPath'),
      i18n.t('fm.edit'),
      i18n.t('fm.rename'),
      i18n.t('fm.delete'),
    ])
  })

  it('右键目录行：没有「编辑」项', async () => {
    stubHoverCapable(false)
    await mount(root)
    await rightClick(rows()[1])
    expect(menuItems()).toEqual([i18n.t('fm.copyPath'), i18n.t('fm.rename'), i18n.t('fm.delete')])
  })

  it('菜单里的「重命名」进入行内编辑态，并带上当前文件名', async () => {
    stubHoverCapable(false)
    await mount(root)
    await rightClick(rows()[0])
    const rename = Array.from(document.body.querySelectorAll('.context-menu-item')).find((i) =>
      i.textContent?.includes(i18n.t('fm.rename')),
    ) as HTMLButtonElement
    act(() => rename.click())
    const input = document.body.querySelector('.fm-edit-input') as HTMLInputElement
    expect(input).toBeTruthy()
    expect(input.value).toBe('a.ts')
    // 菜单点完即关
    expect(menuItems()).toEqual([])
  })

  it('右键未选中的行先收敛选中（高亮与菜单作用对象一致）', async () => {
    stubHoverCapable(false)
    await mount(root)
    expect(rows()[1].classList.contains('fm-tr-selected')).toBe(false)
    await rightClick(rows()[1])
    expect(rows()[1].classList.contains('fm-tr-selected')).toBe(true)
    expect(rows()[0].classList.contains('fm-tr-selected')).toBe(false)
  })

  it('行内改名进行中时右键不弹菜单', async () => {
    stubHoverCapable(false)
    await mount(root)
    await rightClick(rows()[0])
    const rename = Array.from(document.body.querySelectorAll('.context-menu-item')).find((i) =>
      i.textContent?.includes(i18n.t('fm.rename')),
    ) as HTMLButtonElement
    act(() => rename.click())
    expect(document.body.querySelector('.fm-edit-input')).toBeTruthy()
    await rightClick(rows()[1])
    expect(menuItems()).toEqual([])
  })

  it('删除项带 danger 样式', async () => {
    stubHoverCapable(false)
    await mount(root)
    await rightClick(rows()[0])
    const del = Array.from(document.body.querySelectorAll('.context-menu-item')).at(-1)!
    expect(del.classList.contains('context-menu-item-danger')).toBe(true)
  })
})
