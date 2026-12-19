import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  useAcpChat,
  decodeStoredBlocks,
  consumeTurnImageBudget,
  thumbnailQueueHasRoom,
  MAX_BLOCKS_FRAMES,
  MAX_QUEUED_THUMBS,
  MAX_QUEUED_THUMB_BYTES,
} from './useAcpChat'
import { AttentionContext } from '../hooks/useAttention'
import type { AttentionContextValue } from '../components/Attention/AttentionProvider'
import {
  useChatStore,
  MAX_AGENT_IMAGES_PER_MESSAGE,
  MAX_AGENT_IMAGE_BYTES_PER_MESSAGE,
} from '../stores/chatStore'
import { MAX_THUMBNAIL_SOURCE_BYTES } from '../utils/imageAttachment'

// 缩略图生成的可控桩：默认返回 null（不影响既有解码用例），race 用例里延迟
// resolve 一个 thumb，用来验证 prompt_done 会等它再落库。
const thumbState = vi.hoisted(() => ({ delayMs: 0, data: null as string | null }))
vi.mock('../utils/imageAttachment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/imageAttachment')>()
  return {
    ...actual,
    makeThumbnailFromBase64: vi.fn(async () => {
      if (!thumbState.data) return null
      if (thumbState.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, thumbState.delayMs))
      }
      return { data: thumbState.data, mimeType: 'image/jpeg' }
    }),
  }
})

// ACP agent 侧图片输出（`AgentMessageChunk` 的 image content block）：
// 必须落成 assistant 的 image 块，而不是一路落到 pushSystem 变成
// `[AgentMessageChunk]` 或直接被丢掉。live 与 RAW 帧解码（hydrate/重连）两条路径
// 共用同一个分类器，两条都要覆盖。

class MockWebSocket {
  static OPEN = 1
  static instances: MockWebSocket[] = []
  readyState = MockWebSocket.OPEN
  sent: string[] = []
  url: string
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null

  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }

  close() {
    this.readyState = 3
  }
}

const fakeAttention: AttentionContextValue = {
  alerts: new Map(),
  fire: vi.fn(),
  clearAlert: vi.fn(),
  setActive: vi.fn(),
  reasonFor: () => undefined,
}

function Harness({ sessionId }: { sessionId: string }) {
  useAcpChat({ sessionId })
  return null
}

const imageFrame = (data = 'AAAA') => ({
  AgentMessageChunk: {
    content: { type: 'image', mimeType: 'image/png', data },
  },
})

describe('ACP agent image output', () => {
  let root: Root | null = null
  let rafQueue: FrameRequestCallback[] = []

  beforeEach(() => {
    MockWebSocket.instances = []
    rafQueue = []
    thumbState.delayMs = 0
    thumbState.data = null
    useChatStore.setState({ states: {} })
    // 缩略图生成走 fetch(data:)；测试环境不需要它，直接拒绝让 async 路径安静结束。
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no fetch in test')))
    vi.stubGlobal('WebSocket', MockWebSocket)
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.stubGlobal('cancelAnimationFrame', () => {})
  })

  afterEach(() => {
    act(() => {
      root?.unmount()
    })
    root = null
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const mount = () => {
    const el = document.createElement('div')
    document.body.appendChild(el)
    root = createRoot(el)
    act(() => {
      root!.render(
        <AttentionContext.Provider value={fakeAttention}>
          <Harness sessionId="s1" />
        </AttentionContext.Provider>,
      )
    })
    const ws = MockWebSocket.instances[0]
    act(() => {
      ws.onopen?.()
      useChatStore.getState().setHydrated('s1', true)
    })
    return ws
  }

  const flushRaf = () => {
    act(() => {
      for (const cb of rafQueue.splice(0)) cb(0)
    })
  }

  it('decodes an image frame from a stored RAW wrapper into an assistant image block', () => {
    const wrapper = JSON.stringify({
      v: 1,
      frames: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'image/png', data: 'RAW' } }],
    })
    expect(decodeStoredBlocks(wrapper)).toEqual([
      { type: 'image', mimeType: 'image/png', data: 'RAW' },
    ])
  })

  it('renders a live image chunk as an assistant image block (not a SYSTEM fallback)', () => {
    const ws = mount()
    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'session_update',
          data: { update: { sessionUpdate: 'agent_message_chunk', ...imageFrame().AgentMessageChunk } },
        }),
      })
    })
    flushRaf()

    const msgs = useChatStore.getState().states['s1'].messages
    expect(msgs).toHaveLength(1)
    expect(msgs[0].role).toBe('assistant')
    expect(msgs[0].blocks).toEqual([
      expect.objectContaining({ type: 'image', mimeType: 'image/png', data: 'AAAA' }),
    ])
    expect(msgs.some((m) => m.role === 'system')).toBe(false)
  })

  it('writes back immediately on prompt_done, then re-syncs when the thumbnail completes', async () => {
    thumbState.data = 'THUMB'
    thumbState.delayMs = 60
    const posts: Array<{ url: string; body: { messages: Array<{ blocks?: string }> } }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        posts.push({
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        })
        return { ok: true } as Response
      }),
    )
    const ws = mount()
    act(() => {
      useChatStore.getState().beginPrompt('s1')
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'image', mimeType: 'image/png', data: 'ORIGINAL_IMAGE' },
            },
          },
        }),
      })
    })
    flushRaf()
    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'prompt_done', row_id: 'row-1' }) })
    })
    // 定稿 UI 不被缩略图阻塞（markDone 立即执行）。
    expect(useChatStore.getState().states['s1'].messages[0].streaming).toBe(false)

    // 首次写回立即发生（不等待缩略图）：小图无缩略图时按 64KB 原图兜底。
    const firstSyncs = posts.filter((p) => p.url.includes('/messages/sync'))
    expect(firstSyncs.length).toBeGreaterThan(0)
    expect(firstSyncs[0].body.messages[0].blocks).toContain('ORIGINAL_IMAGE')

    // 缩略图 60ms 完成后触发 250ms 去抖补写：最终行是缩略图，不是原图。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800))
    })
    const syncs = posts.filter((p) => p.url.includes('/messages/sync'))
    expect(syncs.length).toBeGreaterThanOrEqual(2)
    const blocksJson = syncs[syncs.length - 1].body.messages[0].blocks!
    const blocks = JSON.parse(blocksJson) as Array<Record<string, unknown>>
    expect(blocksJson).not.toContain('ORIGINAL_IMAGE')
    expect(blocks[0]).toMatchObject({ type: 'image', data: 'THUMB', mimeType: 'image/jpeg' })
  })

  it('re-syncs the turn row when a thumbnail arrives after the write wait expires', async () => {
    thumbState.data = 'LATE_THUMB'
    thumbState.delayMs = 1_700
    const original = 'A'.repeat(70 * 1024) // >64KB RAW fallback → first write is a placeholder
    const posts: Array<{ url: string; body: { messages: Array<{ blocks?: string }> } }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        posts.push({
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        })
        return { ok: true } as Response
      }),
    )
    const ws = mount()
    act(() => {
      useChatStore.getState().beginPrompt('s1')
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'image', mimeType: 'image/png', data: original },
            },
          },
        }),
      })
    })
    flushRaf()
    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'prompt_done', row_id: 'row-1' }) })
    })

    // 首次写回在 prompt_done 当场完成：此时尚无缩略图且原图 >64KB → 占位块。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_600))
    })
    const first = posts.filter((p) => p.url.includes('/messages/sync'))[0]
    expect(first.body.messages[0].blocks).toContain('"omitted":true')

    // 1.7s 时缩略图完成 → 250ms 去抖后补写同一行，变成 thumb。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    })
    const syncs = posts.filter((p) => p.url.includes('/messages/sync'))
    expect(syncs.length).toBeGreaterThanOrEqual(2)
    const lastBlocks = syncs.at(-1)!.body.messages[0].blocks!
    expect(lastBlocks).toContain('LATE_THUMB')
    expect(lastBlocks.length).toBeLessThan(original.length)
  })

  it('generates thumbnails for replayed images and re-syncs after they settle', async () => {
    thumbState.data = 'REPLAY_THUMB'
    thumbState.delayMs = 60
    const posts: Array<{ url: string; body: { messages: Array<{ blocks?: string }> } }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        posts.push({
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        })
        return { ok: true } as Response
      }),
    )
    const ws = mount()
    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'replay_start' }) })
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'image', mimeType: 'image/png', data: 'REPLAY_ORIGINAL' },
            },
          },
        }),
      })
      ws.onmessage?.({ data: JSON.stringify({ type: 'replay_end' }) })
    })

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800))
    })
    const syncs = posts.filter((p) => p.url.includes('/messages/sync'))
    expect(syncs.length).toBeGreaterThanOrEqual(2)
    const blocksJson = syncs[syncs.length - 1].body.messages[0].blocks!
    expect(blocksJson).not.toContain('REPLAY_ORIGINAL')
    expect(blocksJson).toContain('REPLAY_THUMB')
  })

  it('generates a thumbnail for replayed user image chunks and re-syncs the user message', async () => {
    thumbState.data = 'USER_REPLAY_THUMB'
    thumbState.delayMs = 60
    const posts: Array<{ url: string; body: { messages: Array<{ blocks?: string }> } }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        posts.push({
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        })
        return { ok: true } as Response
      }),
    )
    const ws = mount()
    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'replay_start' }) })
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'user_message_chunk',
              messageId: 'u1',
              content: { type: 'text', text: 'see this' },
            },
          },
        }),
      })
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'user_message_chunk',
              messageId: 'u1',
              content: { type: 'image', mimeType: 'image/png', data: 'USER_ORIGINAL' },
            },
          },
        }),
      })
      ws.onmessage?.({ data: JSON.stringify({ type: 'replay_end' }) })
    })
    const msgs = useChatStore.getState().states['s1'].messages
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({ role: 'user', text: 'see this' })
    expect(msgs[0].blocks.some((b) => b.type === 'image')).toBe(true)

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800))
    })
    const syncs = posts.filter((p) => p.url.includes('/messages/sync'))
    expect(syncs.length).toBeGreaterThanOrEqual(2)
    const blocksJson = syncs[syncs.length - 1].body.messages[0].blocks!
    expect(blocksJson).not.toContain('USER_ORIGINAL')
    expect(blocksJson).toContain('USER_REPLAY_THUMB')
  })

  it('bounds a >2MiB replayed user image when no thumbnail is available (no oversized sync)', async () => {
    const posts: Array<{ url: string; body: { messages: Array<{ blocks?: string }> } }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        posts.push({
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        })
        return { ok: true } as Response
      }),
    )
    const big = 'Q'.repeat(3 * 1024 * 1024)
    const ws = mount()
    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'replay_start' }) })
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'user_message_chunk',
              messageId: 'u-big',
              content: { type: 'image', mimeType: 'image/png', data: big },
            },
          },
        }),
      })
      ws.onmessage?.({ data: JSON.stringify({ type: 'replay_end' }) })
    })
    const syncs = posts.filter((p) => p.url.includes('/messages/sync'))
    expect(syncs.length).toBeGreaterThanOrEqual(1)
    const blocksJson = syncs[0].body.messages[0].blocks!
    expect(blocksJson).not.toContain('QQQQQQQQ')
    expect(blocksJson.length).toBeLessThan(64 * 1024)
    expect(JSON.parse(blocksJson)).toEqual([
      { type: 'image', mimeType: 'image/png', data: '', omitted: true, omittedReason: 'size' },
    ])
  })

  it('re-syncs a replay row when its thumbnail arrives after the write wait expires', async () => {
    thumbState.data = 'REPLAY_LATE_THUMB'
    thumbState.delayMs = 1_700
    const original = 'B'.repeat(70 * 1024)
    const posts: Array<{ url: string; body: { messages: Array<{ blocks?: string }> } }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        posts.push({
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        })
        return { ok: true } as Response
      }),
    )
    const ws = mount()
    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'replay_start' }) })
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'image', mimeType: 'image/png', data: original },
            },
          },
        }),
      })
      ws.onmessage?.({ data: JSON.stringify({ type: 'replay_end' }) })
    })

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_600))
    })
    const first = posts.filter((p) => p.url.includes('/messages/sync'))[0]
    expect(first.body.messages[0].blocks).toContain('"omitted":true')

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    })
    const syncs = posts.filter((p) => p.url.includes('/messages/sync'))
    expect(syncs.length).toBeGreaterThanOrEqual(2)
    const lastBlocks = syncs.at(-1)!.body.messages[0].blocks!
    expect(lastBlocks).toContain('REPLAY_LATE_THUMB')
    expect(lastBlocks.length).toBeLessThan(original.length)
  })

  it('writes back cooked blocks on prompt_error when row_id is present and re-syncs thumbnails', async () => {
    thumbState.data = 'ERR_THUMB'
    thumbState.delayMs = 60
    const posts: Array<{ url: string; body: { messages: Array<{ id?: string; blocks?: string }> } }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        posts.push({
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        })
        return { ok: true } as Response
      }),
    )
    const ws = mount()
    act(() => {
      useChatStore.getState().beginPrompt('s1')
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'image', mimeType: 'image/png', data: 'ERR_ORIGINAL' },
            },
          },
        }),
      })
    })
    flushRaf()
    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'prompt_error', message: 'boom', row_id: 'row-err' }) })
    })
    const msg = useChatStore.getState().states['s1'].messages[0]
    expect(msg.streaming).toBe(false)
    expect(msg.dbId).toBe('row-err')
    expect(useChatStore.getState().states['s1'].error).toBe('boom')
    const firstSyncs = posts.filter((p) => p.url.includes('/messages/sync'))
    expect(firstSyncs.length).toBeGreaterThan(0)
    expect(firstSyncs[0].body.messages[0].id).toBe('row-err')

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800))
    })
    const syncs = posts.filter((p) => p.url.includes('/messages/sync'))
    expect(syncs.length).toBeGreaterThanOrEqual(2)
    const lastBlocks = syncs[syncs.length - 1].body.messages[0].blocks!
    expect(lastBlocks).toContain('ERR_THUMB')
    expect(lastBlocks).not.toContain('ERR_ORIGINAL')
  })

  it('backfills the cooked row when a duplicate prompt_error later carries row_id', async () => {
    const posts: Array<{ url: string; body: { messages: Array<{ id?: string; blocks?: string }> } }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        posts.push({
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        })
        return { ok: true } as Response
      }),
    )
    const ws = mount()
    act(() => {
      useChatStore.getState().beginPrompt('s1')
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'image', mimeType: 'image/png', data: 'RACE_ORIGINAL' },
            },
          },
        }),
      })
    })
    flushRaf()
    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({ type: 'prompt_error', message: 'crash (losing terminator)' }),
      })
      ws.onmessage?.({
        data: JSON.stringify({ type: 'prompt_error', message: 'crash', row_id: 'row-race' }),
      })
    })
    const syncs = posts.filter((p) => p.url.includes('/messages/sync'))
    expect(syncs.length).toBeGreaterThanOrEqual(1)
    expect(syncs[syncs.length - 1].body.messages[0].id).toBe('row-race')
    expect(syncs[syncs.length - 1].body.messages[0].blocks).toContain('RACE_ORIGINAL')
    expect(useChatStore.getState().states['s1'].messages[0].dbId).toBe('row-race')
  })

  it('prompt_error without row_id does not write back', () => {
    const posts: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        posts.push(String(input))
        return { ok: true } as Response
      }),
    )
    const ws = mount()
    act(() => {
      useChatStore.getState().beginPrompt('s1')
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'image', mimeType: 'image/png', data: 'NO_ROW' },
            },
          },
        }),
      })
    })
    flushRaf()
    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'prompt_error', message: 'boom' }) })
    })
    expect(posts.filter((u) => u.includes('/messages/sync'))).toHaveLength(0)
  })

  it('prepares snapshot images with ids/thumbnails and writes back when the snapshot is complete', async () => {
    thumbState.data = 'SNAP_THUMB'
    thumbState.delayMs = 60
    const posts: Array<{ url: string; body: { messages: Array<{ id?: string; blocks?: string }> } }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        posts.push({
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        })
        return { ok: true } as Response
      }),
    )
    const ws = mount()
    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'turn_snapshot',
          row_id: 'row-snap',
          text: '',
          blocks: JSON.stringify({
            v: 1,
            frames: [
              {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'image', mimeType: 'image/png', data: 'SNAP_ORIGINAL' },
              },
            ],
          }),
          seq: 5,
          complete: true,
        }),
      })
    })
    const snapMsg = useChatStore.getState().states['s1'].messages[0]
    expect(snapMsg.id).toBe('row-snap')
    expect(snapMsg.blocks[0]).toMatchObject({ type: 'image', data: 'SNAP_ORIGINAL' })
    expect((snapMsg.blocks[0] as { imageId?: string }).imageId).toBeTruthy()

    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'prompt_done', row_id: 'row-snap' }) })
    })
    // complete=true 的快照覆盖整轮结构 → 照常立即回写（不再因中途加入被跳过）。
    const firstSyncs = posts.filter((p) => p.url.includes('/messages/sync'))
    expect(firstSyncs.length).toBeGreaterThan(0)
    expect(firstSyncs[0].body.messages[0].id).toBe('row-snap')

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800))
    })
    const syncs = posts.filter((p) => p.url.includes('/messages/sync'))
    expect(syncs.length).toBeGreaterThanOrEqual(2)
    expect(syncs[syncs.length - 1].body.messages[0].blocks).toContain('SNAP_THUMB')
  })

  it('keeps an in-flight thumbnail for the old session after switching sessions', async () => {
    thumbState.data = 'OLD_SESSION_THUMB'
    thumbState.delayMs = 80
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true }) as Response))
    const el = document.createElement('div')
    document.body.appendChild(el)
    root = createRoot(el)
    const renderWith = (sid: string) => {
      act(() => {
        root!.render(
          <AttentionContext.Provider value={fakeAttention}>
            <Harness sessionId={sid} />
          </AttentionContext.Provider>,
        )
      })
    }
    renderWith('s1')
    const ws = MockWebSocket.instances[0]
    act(() => {
      ws.onopen?.()
      useChatStore.getState().setHydrated('s1', true)
    })
    act(() => {
      useChatStore.getState().beginPrompt('s1')
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'image', mimeType: 'image/png', data: 'OLD_ORIGINAL' },
            },
          },
        }),
      })
    })
    flushRaf()
    renderWith('s2')

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500))
    })
    const thumb = useChatStore.getState().states['s1'].messages[0].blocks[0]
    expect(thumb).toMatchObject({
      type: 'image',
      thumb: { data: 'OLD_SESSION_THUMB', mimeType: 'image/jpeg' },
    })
  })

  it('resyncs the old turn row on late thumbnail without flushing the new session buffer into it', async () => {
    thumbState.data = 'SWITCH_THUMB'
    thumbState.delayMs = 80
    const posts: Array<{ url: string; body: { messages: Array<{ id?: string; blocks?: string }> } }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        posts.push({
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        })
        return { ok: true } as Response
      }),
    )
    const el = document.createElement('div')
    document.body.appendChild(el)
    root = createRoot(el)
    const renderWith = (sid: string) => {
      act(() => {
        root!.render(
          <AttentionContext.Provider value={fakeAttention}>
            <Harness sessionId={sid} />
          </AttentionContext.Provider>,
        )
      })
    }
    renderWith('s1')
    const ws1 = MockWebSocket.instances[0]
    act(() => {
      ws1.onopen?.()
      useChatStore.getState().setHydrated('s1', true)
      useChatStore.getState().beginPrompt('s1')
      ws1.onmessage?.({
        data: JSON.stringify({
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'image', mimeType: 'image/png', data: 'S1_ORIGINAL' },
            },
          },
        }),
      })
    })
    flushRaf()
    act(() => {
      ws1.onmessage?.({ data: JSON.stringify({ type: 'prompt_done', row_id: 'row-s1' }) })
    })

    renderWith('s2')
    act(() => {
      useChatStore.getState().setHydrated('s2', true)
      MockWebSocket.instances[1]?.onopen?.()
      MockWebSocket.instances[1]?.onmessage?.({
        data: JSON.stringify({
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'S2_PENDING' },
            },
          },
        }),
      })
    })
    // s2 动作仍在 rAF 缓冲里（未 flush），旧会话定时器不能把它错投进 s1。
    expect(useChatStore.getState().states['s2'].messages).toHaveLength(0)

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600))
    })
    const rowSyncs = posts.filter(
      (p) => p.url.includes('/messages/sync') && p.body.messages[0]?.id === 'row-s1',
    )
    expect(rowSyncs.length).toBeGreaterThanOrEqual(1)
    expect(rowSyncs[rowSyncs.length - 1].body.messages[0].blocks).toContain('SWITCH_THUMB')
    expect(useChatStore.getState().states['s1'].messages.some((m) => m.text.includes('S2_PENDING'))).toBe(false)

    flushRaf()
    expect(
      useChatStore.getState().states['s2'].messages.some((m) => m.text.includes('S2_PENDING')),
    ).toBe(true)
  })

  it('decodes snapshots up to the backend total frame bound (window + pinned + sidecar images)', () => {
    const frames = [
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'image', mimeType: 'image/png', data: 'EARLY_SIDECAR' },
      },
      ...Array.from({ length: MAX_BLOCKS_FRAMES - 1 }, () => ({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
      })),
    ]
    const blocks = decodeStoredBlocks(JSON.stringify({ v: 1, frames })) ?? []
    expect(blocks.some((b) => b.type === 'image' && b.data === 'EARLY_SIDECAR')).toBe(true)
  })

  it('restores backend-omitted image count as a merged limit placeholder', () => {
    const ws = mount()
    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'turn_snapshot',
          row_id: 'row-omitted',
          text: '',
          blocks: JSON.stringify({
            v: 1,
            frames: [
              {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'image', mimeType: 'image/png', data: 'KEPT' },
              },
            ],
          }),
          seq: 3,
          complete: true,
          omitted_images: 3,
        }),
      })
    })
    const blocks = useChatStore.getState().states['s1'].messages[0].blocks
    expect(blocks).toHaveLength(2)
    expect(blocks[1]).toMatchObject({
      type: 'image',
      omitted: true,
      omittedReason: 'limit',
      omittedCount: 3,
    })

    // 后端预算已耗尽 → 本连接新图同样落进同一个合并占位块。
    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'session_update',
          seq: 4,
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'image', mimeType: 'image/png', data: 'LATE' },
            },
          },
        }),
      })
    })
    flushRaf()
    const after = useChatStore.getState().states['s1'].messages[0].blocks
    const limitBlocks = after.filter(
      (b) => b.type === 'image' && b.omitted && b.omittedReason === 'limit',
    )
    expect(limitBlocks).toHaveLength(1)
    expect(limitBlocks[0]).toMatchObject({ omittedCount: 4 })
  })

  it('accepts the SDK value form ({Image:{...}}) and snake_case mime_type', () => {
    const wrapper = JSON.stringify({
      v: 1,
      frames: [{ AgentMessageChunk: { content: { Image: { data: 'SDK', mime_type: 'image/jpeg' } } } }],
    })
    expect(decodeStoredBlocks(wrapper)).toEqual([
      { type: 'image', mimeType: 'image/jpeg', data: 'SDK' },
    ])
  })

  it('normalizes a data-URI-wrapped payload and MIME parameters from other implementations', () => {
    const wrapper = JSON.stringify({
      v: 1,
      frames: [{
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'image',
          mimeType: 'IMAGE/PNG; charset=binary',
          data: 'data:image/png;base64,WRAPPED',
        },
      }],
    })
    expect(decodeStoredBlocks(wrapper)).toEqual([
      { type: 'image', mimeType: 'IMAGE/PNG', data: 'WRAPPED' },
    ])
  })

  it('falls back to the data URI MIME when the mimeType field is missing', () => {
    const wrapper = JSON.stringify({
      v: 1,
      frames: [{
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'image', data: 'data:image/webp;base64,FALLBACK' },
      }],
    })
    expect(decodeStoredBlocks(wrapper)).toEqual([
      { type: 'image', mimeType: 'image/webp', data: 'FALLBACK' },
    ])
  })

  it('ignores non-image MIME values (no URI injection into the data: source)', () => {
    const wrapper = JSON.stringify({
      v: 1,
      frames: [
        { sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'text/html;base64', data: 'X' } },
      ],
    })
    // 不识别的 AgentMessageChunk 内容块仍走原兜底（SYSTEM 标记），不得进 img src。
    const blocks = decodeStoredBlocks(wrapper) ?? []
    expect(blocks.some((b) => b.type === 'image')).toBe(false)
  })
})

describe('agent image budgets (P1/P4)', () => {
  it('turn budget rejects after the per-turn count/byte cap is spent', () => {
    const budget = { count: 0, bytes: 0 }
    for (let i = 0; i < MAX_AGENT_IMAGES_PER_MESSAGE; i++) {
      expect(consumeTurnImageBudget(budget, 1)).toBe(true)
    }
    expect(consumeTurnImageBudget(budget, 1)).toBe(false)

    const byteBudget = { count: 0, bytes: MAX_AGENT_IMAGE_BYTES_PER_MESSAGE - 1 }
    expect(consumeTurnImageBudget(byteBudget, 2)).toBe(false)
  })

  it('thumbnail queue enforces count, byte and single-source bounds before decoding', () => {
    expect(thumbnailQueueHasRoom(0, 0, 16)).toBe(true)
    expect(thumbnailQueueHasRoom(MAX_QUEUED_THUMBS, 0, 16)).toBe(false)
    expect(thumbnailQueueHasRoom(0, MAX_QUEUED_THUMB_BYTES, 1)).toBe(false)
    expect(thumbnailQueueHasRoom(0, 0, MAX_THUMBNAIL_SOURCE_BYTES + 1)).toBe(false)
  })
})
