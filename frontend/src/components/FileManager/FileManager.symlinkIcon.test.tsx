import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { I18nextProvider } from 'react-i18next'
import i18n from '../../i18n'
import { useAppStore } from '../../stores/appStore'
import { FileManager } from './FileManager'

/**
 * 软链接标识（回归防线）：
 *
 * - 目录软链接此前与普通目录渲染成完全相同的文件夹图标，无法分辨；
 * - 文件软链接此前整体替换成链环，丢失了「代码 / 普通文件」类型。
 *
 * 现在两者共用「基线类型图标 + 右下角链环角标」：角标必须只在软链接行出现，
 * 且基线图标仍表达真实类型。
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
        { path_type: 'Dir', name: 'src', mtime: 1_700_000_000_000, size: null },
        { path_type: 'SymlinkDir', name: 'link-dir', mtime: 1_700_000_000_000, size: null },
        { path_type: 'File', name: 'a.ts', mtime: 1_700_000_000_000, size: 100 },
        { path_type: 'SymlinkFile', name: 'link-code.ts', mtime: 1_700_000_000_000, size: 100 },
        { path_type: 'SymlinkFile', name: 'link-note.txt', mtime: 1_700_000_000_000, size: 50 },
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
  if (!document.body.querySelector('.fm-table')) {
    throw new Error('file table did not render')
  }
}

function rowByName(name: string): HTMLElement {
  const row = Array.from(document.body.querySelectorAll('.fm-table tbody tr')).find(
    (tr) => tr.querySelector('.fm-name-text')?.textContent === name,
  )
  if (!row) throw new Error(`row not found: ${name}`)
  return row as HTMLElement
}

describe('FileManager 软链接图标', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(async () => {
    await i18n.changeLanguage('en')
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    stubHoverCapable(false)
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

  it('只有软链接行出现链环角标', async () => {
    await mount(root)
    for (const name of ['link-dir', 'link-code.ts', 'link-note.txt']) {
      const badge = rowByName(name).querySelector('.fm-symlink-badge')
      expect(badge, name).toBeTruthy()
      expect(badge!.getAttribute('role')).toBe('img')
      expect(badge!.getAttribute('aria-label')).toBe(i18n.t('fm.symlink'))
      expect(badge!.closest('.fm-symlink-icon')?.getAttribute('title')).toBe(i18n.t('fm.symlink'))
    }
    for (const name of ['src', 'a.ts']) {
      expect(rowByName(name).querySelector('.fm-symlink-badge'), name).toBeNull()
      expect(rowByName(name).querySelector('.fm-symlink-icon'), name).toBeNull()
    }
  })

  it('软链接保留基线类型图标，普通条目图标不变', async () => {
    await mount(root)
    expect(rowByName('link-dir').querySelector('.fm-symlink-icon > svg[aria-label="folder icon"]')).toBeTruthy()
    expect(rowByName('link-code.ts').querySelector('.fm-symlink-icon > svg[aria-label="code file icon"]')).toBeTruthy()
    expect(rowByName('link-note.txt').querySelector('.fm-symlink-icon > svg[aria-label="file icon"]')).toBeTruthy()
    expect(rowByName('src').querySelector('svg[aria-label="folder icon"]')).toBeTruthy()
    expect(rowByName('a.ts').querySelector('svg[aria-label="code file icon"]')).toBeTruthy()
  })

  it('中文 locale 下角标文案同步', async () => {
    await i18n.changeLanguage('zh')
    await mount(root)
    for (const name of ['link-dir', 'link-code.ts']) {
      const badge = rowByName(name).querySelector('.fm-symlink-badge')
      expect(badge?.getAttribute('aria-label'), name).toBe('软链接')
    }
  })
})
