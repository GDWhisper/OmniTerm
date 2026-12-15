import { describe, it, expect, vi, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { I18nextProvider } from 'react-i18next'
import i18n from '../../i18n'
import { api, ApiError } from '../../api/client'
import { FileDrawer } from './FileDrawer'

/**
 * 读取失败的错误态文案：后端对不存在的文件返回 404（code=not_found），
 * 抽屉必须映射成 i18n 文案，而不是把 `No such file or directory (os error 2)` 漏到界面。
 */
vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>()
  return {
    ...actual,
    api: {
      readFile2: vi.fn().mockResolvedValue({ content: '', is_text: true }),
      writeFile2: vi.fn().mockResolvedValue({}),
    },
  }
})

const noop = () => {}

let mounted: { root: Root; container: HTMLElement }[] = []

afterEach(() => {
  act(() => {
    for (const m of mounted) m.root.unmount()
  })
  for (const m of mounted) m.container.remove()
  mounted = []
})

function renderDrawer(filePath: string) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  mounted.push({ root, container })
  act(() => {
    root.render(
      <I18nextProvider i18n={i18n}>
        <FileDrawer
          filePath={filePath}
          sessionId="s1"
          projectId="p1"
          workspaceRoot="/repo"
          onClose={noop}
          height={300}
          onHeightChange={noop}
          fileChangeEvent={null}
          initialMode="view"
        />
      </I18nextProvider>,
    )
  })
  return container
}

describe('FileDrawer 读取失败错误态', () => {
  it('404 → 显示本地化的「文件不存在」文案，不泄露 os error 原文', async () => {
    vi.mocked(api.readFile2).mockRejectedValueOnce(
      new ApiError(404, { error: 'not_found', code: 'not_found' }, 'not_found'),
    )
    const container = renderDrawer('/repo/missing.json')
    await vi.waitFor(() => {
      expect(container.textContent).toContain(i18n.t('drawer.fileNotFound'))
    })
    expect(container.textContent).not.toContain('not_found')
    // 抽屉自己渲染错误态，请求层不重复弹全局 toast
    expect(vi.mocked(api.readFile2)).toHaveBeenCalledWith(expect.objectContaining({ silent: true }))
  })

  it('非 404 错误仍显示后端 message', async () => {
    vi.mocked(api.readFile2).mockRejectedValueOnce(
      new ApiError(500, { error: 'permission denied' }, 'permission denied'),
    )
    const container = renderDrawer('/repo/secret.json')
    await vi.waitFor(() => {
      expect(container.textContent).toContain('permission denied')
    })
    expect(container.textContent).not.toContain(i18n.t('drawer.fileNotFound'))
  })
})
