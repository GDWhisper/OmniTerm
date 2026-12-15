import { describe, it, expect, vi, beforeEach } from 'vitest'
import { revealReportedPath } from './reportedPath'
import { useAppStore, type AppState } from '../stores/appStore'

describe('revealReportedPath', () => {
  let revealPathInFileManagerMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    revealPathInFileManagerMock = vi.fn()
    useAppStore.setState({
      activeSessionId: 'sess-123',
      // setState 只接受 AppState 形状；这里只覆盖这一个 action，其余保持真实现
      revealPathInFileManager: revealPathInFileManagerMock as unknown as AppState['revealPathInFileManager'],
    })
  })

  it('routes directories to navigation and files to the drawer', () => {
    revealReportedPath('/repo/src')
    expect(revealPathInFileManagerMock).toHaveBeenCalledWith('sess-123', '/repo/src', true)

    revealReportedPath('/repo/src/main.rs')
    expect(revealPathInFileManagerMock).toHaveBeenCalledWith('sess-123', '/repo/src/main.rs', false)
  })

  it('strips a :line suffix before deciding file vs directory and revealing', () => {
    // agent 上报的 `main.rs:42` 是行号定位不是文件名；原样读盘会 ENOENT
    revealReportedPath('/repo/src/main.rs:42')
    expect(revealPathInFileManagerMock).toHaveBeenCalledWith('sess-123', '/repo/src/main.rs', false)

    revealReportedPath('/repo/src/a.rs:10:2')
    expect(revealPathInFileManagerMock).toHaveBeenLastCalledWith('sess-123', '/repo/src/a.rs', false)

    // 带行号的路径不能因末段含冒号被 looksLikeDirectory 误判成目录
    revealReportedPath('/repo/src/main.rs:42-50')
    expect(revealPathInFileManagerMock).toHaveBeenLastCalledWith('sess-123', '/repo/src/main.rs', false)
  })

  it('handles windows drive paths, relative paths and blank input', () => {
    revealReportedPath('C:\\repo\\a.ts:10')
    // 分隔符归一由 store 的 toAbsolutePath 负责，这里只验证行号已剥
    expect(revealPathInFileManagerMock).toHaveBeenLastCalledWith('sess-123', 'C:\\repo\\a.ts', false)
    revealReportedPath('src/main.rs:42')
    expect(revealPathInFileManagerMock).toHaveBeenLastCalledWith('sess-123', 'src/main.rs', false)
    revealPathInFileManagerMock.mockClear()
    revealReportedPath('   ')
    expect(revealPathInFileManagerMock).not.toHaveBeenCalled()
  })

  it('is a no-op when no session is active', () => {
    useAppStore.setState({ activeSessionId: null })
    revealReportedPath('/repo/src/main.rs')
    expect(revealPathInFileManagerMock).not.toHaveBeenCalled()
  })
})
