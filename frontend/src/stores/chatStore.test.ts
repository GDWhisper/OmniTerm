import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  useChatStore,
  readQueuedFromStorageForSession,
  messagesToSyncPayload,
  turnToSyncPayloadByIds,
  turnSyncMessageIds,
  storedRawRowToSyncPayload,
  buildReplayMessages,
  absorbSystemNotices,
  relocateOrphanSystemMessages,
  dropInlinedSystemMessages,
  MAX_PENDING_PERMISSIONS,
  MAX_PERSISTED_IMAGE_BYTES,
  MAX_PERSISTED_IMAGE_BYTES_PER_MESSAGE,
  MAX_ASSISTANT_IMAGE_FALLBACK_BYTES,
  MAX_AGENT_IMAGES_PER_MESSAGE,
  MAX_AGENT_IMAGE_BYTES_PER_MESSAGE,
  type ChatMessage,
  type ConfigOption,
  type ContentBlock,
  type SessionUpdateAction,
} from './chatStore'

const QUEUE_PREFIX = 'omniterm_chat_queue:'

describe('chatStore — queued follow-up actions', () => {
  beforeEach(() => {
    // 清掉所有 session 的 store 状态 + sessionStorage
    useChatStore.setState({ states: {} })
    sessionStorage.clear()
  })

  afterEach(() => {
    sessionStorage.clear()
  })

  describe('enqueueMessage', () => {
    it('stores trimmed text in queuedMessage slot', () => {
      useChatStore.getState().enqueueMessage('s1', '  hello world  ')
      expect(useChatStore.getState().states['s1'].queuedMessage).toBe('hello world')
    })

    it('mirrors to sessionStorage under omniterm_chat_queue:{sid}', () => {
      useChatStore.getState().enqueueMessage('s1', 'queued text')
      expect(sessionStorage.getItem(`${QUEUE_PREFIX}s1`)).toBe('queued text')
    })

    it('is a no-op for empty / whitespace-only text', () => {
      useChatStore.getState().enqueueMessage('s1', '')
      useChatStore.getState().enqueueMessage('s1', '   \n\t  ')
      expect(useChatStore.getState().states['s1']).toBeUndefined()
      expect(sessionStorage.getItem(`${QUEUE_PREFIX}s1`)).toBeNull()
    })

    it('replaces existing queued message (N=1 single slot)', () => {
      useChatStore.getState().enqueueMessage('s1', 'first')
      useChatStore.getState().enqueueMessage('s1', 'second')
      expect(useChatStore.getState().states['s1'].queuedMessage).toBe('second')
      expect(sessionStorage.getItem(`${QUEUE_PREFIX}s1`)).toBe('second')
    })

    it('isolates state per sessionId', () => {
      useChatStore.getState().enqueueMessage('s1', 'one')
      useChatStore.getState().enqueueMessage('s2', 'two')
      expect(useChatStore.getState().states['s1'].queuedMessage).toBe('one')
      expect(useChatStore.getState().states['s2'].queuedMessage).toBe('two')
    })

    it('swallows sessionStorage write errors (quota / private mode)', () => {
      const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('QuotaExceededError')
      })
      // 不应该抛错
      expect(() => useChatStore.getState().enqueueMessage('s1', 'queued')).not.toThrow()
      // 内存中仍应有值（store 写入与 storage 副作用解耦）
      expect(useChatStore.getState().states['s1'].queuedMessage).toBe('queued')
      setItemSpy.mockRestore()
    })
  })

  describe('clearQueuedMessage', () => {
    it('clears the slot and removes sessionStorage entry', () => {
      useChatStore.getState().enqueueMessage('s1', 'queued')
      useChatStore.getState().clearQueuedMessage('s1')
      expect(useChatStore.getState().states['s1'].queuedMessage).toBeNull()
      expect(sessionStorage.getItem(`${QUEUE_PREFIX}s1`)).toBeNull()
    })

    it('is a no-op when slot is already null', () => {
      // 先确保没有这个 session
      useChatStore.getState().clearQueuedMessage('s1')
      expect(useChatStore.getState().states['s1']).toBeUndefined()
    })

    it('does not touch other sessions queues', () => {
      useChatStore.getState().enqueueMessage('s1', 'keep')
      useChatStore.getState().enqueueMessage('s2', 'drop')
      useChatStore.getState().clearQueuedMessage('s2')
      expect(useChatStore.getState().states['s1'].queuedMessage).toBe('keep')
      expect(useChatStore.getState().states['s2'].queuedMessage).toBeNull()
    })
  })

  describe('hydrateQueuedMessage', () => {
    it('populates empty slot from sessionStorage cache', () => {
      sessionStorage.setItem(`${QUEUE_PREFIX}s1`, 'cached')
      useChatStore.getState().hydrateQueuedMessage('s1', 'cached')
      expect(useChatStore.getState().states['s1'].queuedMessage).toBe('cached')
    })

    it('does NOT overwrite a freshly-enqueued message (active wins over stale cache)', () => {
      // 模拟 F5 后场景：用户先 enqueue 了一条，hydrate 又读到同 session 的旧 cache
      useChatStore.getState().enqueueMessage('s1', 'fresh')
      useChatStore.getState().hydrateQueuedMessage('s1', 'stale-from-cache')
      expect(useChatStore.getState().states['s1'].queuedMessage).toBe('fresh')
    })

    it('trims whitespace', () => {
      useChatStore.getState().hydrateQueuedMessage('s1', '  cached  ')
      expect(useChatStore.getState().states['s1'].queuedMessage).toBe('cached')
    })

    it('is a no-op for empty / whitespace-only cache', () => {
      useChatStore.getState().hydrateQueuedMessage('s1', '   \n  ')
      expect(useChatStore.getState().states['s1']).toBeUndefined()
    })
  })

  describe('addUndeliveredMessage', () => {
    it('appends a user message with undelivered: true', () => {
      useChatStore.getState().addUndeliveredMessage('s1', 'lost text')
      const msg = useChatStore.getState().states['s1'].messages[0]
      expect(msg.role).toBe('user')
      expect(msg.text).toBe('lost text')
      expect(msg.undelivered).toBe(true)
    })

    it('does not affect queuedMessage slot', () => {
      useChatStore.getState().enqueueMessage('s1', 'in queue')
      useChatStore.getState().addUndeliveredMessage('s1', 'lost')
      expect(useChatStore.getState().states['s1'].queuedMessage).toBe('in queue')
      expect(useChatStore.getState().states['s1'].messages).toHaveLength(1)
    })
  })

  describe('reset', () => {
    it('removes session state AND its sessionStorage entry', () => {
      useChatStore.getState().enqueueMessage('s1', 'queued')
      useChatStore.getState().reset('s1')
      expect(useChatStore.getState().states['s1']).toBeUndefined()
      expect(sessionStorage.getItem(`${QUEUE_PREFIX}s1`)).toBeNull()
    })

    it('is a no-op for unknown sessionId', () => {
      expect(() => useChatStore.getState().reset('unknown')).not.toThrow()
    })
  })

  describe('commitReplay (双缓冲原子提交)', () => {
    it('replaces existing messages with staged replay result atomically', () => {
      useChatStore.getState().addUserMessage('s1', 'old message')
      useChatStore.getState().commitReplay('s1', [
        { kind: 'addUserMessage', text: 'replayed user' },
        { kind: 'appendText', text: 'replayed answer' },
      ])
      const msgs = useChatStore.getState().states['s1'].messages
      expect(msgs).toHaveLength(2)
      expect(msgs[0].text).toBe('replayed user')
      expect(msgs[1].text).toBe('replayed answer')
      // 重放消息视为已完成，不残留 streaming 光标态
      expect(msgs[1].streaming).toBe(false)
    })

    it('keeps existing messages when staged frames produce no messages', () => {
      useChatStore.getState().addUserMessage('s1', 'precious history')
      useChatStore.getState().commitReplay('s1', [
        { kind: 'setMode', mode: 'code' },
      ])
      const msgs = useChatStore.getState().states['s1'].messages
      expect(msgs).toHaveLength(1)
      expect(msgs[0].text).toBe('precious history')
    })

    it('merges top-level fields (mode/todos) from staged frames', () => {
      useChatStore.getState().commitReplay('s1', [
        { kind: 'appendText', text: 'hi' },
        { kind: 'setMode', mode: 'plan' },
      ])
      expect(useChatStore.getState().states['s1'].mode).toBe('plan')
    })

    it('preserves capability flags (not replayed by the agent)', () => {
      useChatStore.getState().setImageSupported('s1', true)
      useChatStore.getState().setEmbeddedContextSupported('s1', true)
      useChatStore.getState().commitReplay('s1', [
        { kind: 'addUserMessage', text: 'replayed user' },
      ])
      const state = useChatStore.getState().states['s1']
      expect(state.imageSupported).toBe(true)
      expect(state.embeddedContextSupported).toBe(true)
    })

    // usage 由 agent 按 turn 推送、不随重放下发：不保留就会在每次重放后消失
    // （用户观感「时有时无」），与 capability flags 同一处理。
    it('preserves usage across the rebuild (pushed per turn, not replayed)', () => {
      useChatStore.getState().setUsage('s1', { used: 1234, size: 200000 })
      useChatStore.getState().commitReplay('s1', [
        { kind: 'addUserMessage', text: 'replayed user' },
      ])
      expect(useChatStore.getState().states['s1'].usage).toEqual({ used: 1234, size: 200000 })
    })

    it('lets a replayed usage frame override the preserved value', () => {
      useChatStore.getState().setUsage('s1', { used: 1, size: 200000 })
      useChatStore.getState().commitReplay('s1', [
        { kind: 'addUserMessage', text: 'replayed user' },
        { kind: 'setUsage', usage: { used: 2, size: 200000 } },
      ])
      expect(useChatStore.getState().states['s1'].usage).toEqual({ used: 2, size: 200000 })
    })
  })

  describe('history pagination (上拉加载更早历史)', () => {
    const mk = (id: string): ChatMessage => ({
      id,
      role: 'assistant',
      text: id,
      blocks: [{ type: 'text', text: id }],
      createdAt: 0,
    })

    it('hydrate records the cursor for the first page', () => {
      useChatStore.getState().hydrate('s1', [mk('m9')], 'ts|m9')
      expect(useChatStore.getState().states['s1'].historyCursor).toBe('ts|m9')
    })

    it('prepends older messages before existing ones and advances the cursor', () => {
      useChatStore.getState().hydrate('s1', [mk('m3')], 'ts|m3')
      useChatStore.getState().beginLoadHistory('s1')
      expect(useChatStore.getState().states['s1'].loadingHistory).toBe(true)

      useChatStore.getState().prependMessages('s1', [mk('m1'), mk('m2')], 'ts|m1')
      const st = useChatStore.getState().states['s1']
      expect(st.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3'])
      expect(st.historyCursor).toBe('ts|m1')
      expect(st.loadingHistory).toBe(false)
    })

    it('drops ids already present (live frames / overlapping page)', () => {
      useChatStore.getState().hydrate('s1', [mk('m2'), mk('m3')], 'ts|m2')
      useChatStore.getState().prependMessages('s1', [mk('m1'), mk('m2')], null)
      expect(useChatStore.getState().states['s1'].messages.map((m) => m.id)).toEqual([
        'm1',
        'm2',
        'm3',
      ])
    })

    it('null cursor marks the start of history (stops further loading)', () => {
      useChatStore.getState().hydrate('s1', [mk('m2')], 'ts|m2')
      useChatStore.getState().prependMessages('s1', [mk('m1')], null)
      expect(useChatStore.getState().states['s1'].historyCursor).toBeNull()
    })

    it('empty page still clears the in-flight flag so 上拉 does not deadlock', () => {
      useChatStore.getState().hydrate('s1', [mk('m2')], 'ts|m2')
      useChatStore.getState().beginLoadHistory('s1')
      useChatStore.getState().prependMessages('s1', [], 'ts|m2')
      const st = useChatStore.getState().states['s1']
      expect(st.loadingHistory).toBe(false)
      expect(st.historyCursor).toBe('ts|m2')
      expect(st.messages.map((m) => m.id)).toEqual(['m2'])
    })

    it('commitReplay clears the cursor (replay is the full history)', () => {
      useChatStore.getState().hydrate('s1', [mk('m2')], 'ts|m2')
      useChatStore.getState().commitReplay('s1', [{ kind: 'appendText', text: 'replayed' }])
      expect(useChatStore.getState().states['s1'].historyCursor).toBeNull()
    })
  })

  describe('sessionStorage helper', () => {
    it('readQueuedFromStorageForSession returns the cached value', () => {
      sessionStorage.setItem(`${QUEUE_PREFIX}s1`, 'cached')
      expect(readQueuedFromStorageForSession('s1')).toBe('cached')
    })

    it('readQueuedFromStorageForSession returns null when absent', () => {
      expect(readQueuedFromStorageForSession('missing')).toBeNull()
    })
  })

  describe('image attachments (F03)', () => {
    it('addUserMessage stores image blocks after the text block', () => {
      useChatStore.getState().addUserMessage('s1', 'look at this', [
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        { type: 'image', mimeType: 'image/jpeg', data: 'BBBB' },
      ])
      const msg = useChatStore.getState().states['s1'].messages[0]
      expect(msg.blocks).toEqual([
        { type: 'text', text: 'look at this' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        { type: 'image', mimeType: 'image/jpeg', data: 'BBBB' },
      ])
    })

    it('addUserMessage without images keeps a single text block', () => {
      useChatStore.getState().addUserMessage('s1', 'plain')
      const msg = useChatStore.getState().states['s1'].messages[0]
      expect(msg.blocks).toEqual([{ type: 'text', text: 'plain' }])
    })

    it('setImageSupported flips the capability flag', () => {
      useChatStore.getState().addUserMessage('s1', 'x')
      expect(useChatStore.getState().states['s1'].imageSupported).toBeUndefined()
      useChatStore.getState().setImageSupported('s1', true)
      expect(useChatStore.getState().states['s1'].imageSupported).toBe(true)
      useChatStore.getState().setImageSupported('s1', false)
      expect(useChatStore.getState().states['s1'].imageSupported).toBe(false)
    })
  })

  describe('agent output images', () => {
    it('buildReplayMessages appends image blocks in arrival order', () => {
      const msgs = buildReplayMessages([
        { kind: 'appendThought', text: 'thinking' },
        { kind: 'appendImage', mimeType: 'image/png', data: 'IMG' },
        { kind: 'appendText', text: 'after' },
      ])
      expect(msgs).toHaveLength(1)
      expect(msgs[0].role).toBe('assistant')
      expect(msgs[0].blocks).toEqual([
        { type: 'thought', text: 'thinking' },
        { type: 'image', mimeType: 'image/png', data: 'IMG' },
        { type: 'text', text: 'after' },
      ])
    })

    it('an image-only turn creates an assistant message instead of a SYSTEM fallback', () => {
      const msgs = buildReplayMessages([
        { kind: 'appendImage', mimeType: 'image/png', data: 'IMG' },
      ])
      expect(msgs).toHaveLength(1)
      expect(msgs[0].role).toBe('assistant')
      expect(msgs[0].blocks).toEqual([{ type: 'image', mimeType: 'image/png', data: 'IMG' }])
    })

    it('attachImageThumb fills the matching block by imageId without reordering', () => {
      useChatStore.getState().applyReplayBatch('s1', [
        { kind: 'appendImage', mimeType: 'image/png', data: 'IMG', imageId: 'i1' },
        { kind: 'appendText', text: 'after' },
        { kind: 'attachImageThumb', imageId: 'i1', thumb: { mimeType: 'image/jpeg', data: 'T' } },
      ])
      const blocks = useChatStore.getState().states['s1'].messages[0].blocks
      expect(blocks).toEqual([
        {
          type: 'image',
          mimeType: 'image/png',
          data: 'IMG',
          imageId: 'i1',
          thumb: { mimeType: 'image/jpeg', data: 'T' },
        },
        { type: 'text', text: 'after' },
      ])
    })

    it('bounds retained images per assistant message (over-limit becomes an explicit placeholder)', () => {
      const actions: SessionUpdateAction[] = Array.from(
        { length: MAX_AGENT_IMAGES_PER_MESSAGE + 1 },
        () => ({ kind: 'appendImage', mimeType: 'image/png', data: 'A' }),
      )
      const blocks = buildReplayMessages(actions)[0].blocks
      expect(blocks).toHaveLength(MAX_AGENT_IMAGES_PER_MESSAGE + 1)
      expect(blocks[blocks.length - 1]).toEqual({
        type: 'image',
        mimeType: 'image/png',
        data: '',
        omitted: true,
        omittedReason: 'limit',
        omittedCount: 1,
      })
    })

    it('coalesces unbounded over-limit frames into one counted placeholder (P1)', () => {
      // 图片帧数由 agent 决定：超限后不能每帧追加一个占位块，否则块数量无界。
      const actions: SessionUpdateAction[] = [
        ...Array.from(
          { length: MAX_AGENT_IMAGES_PER_MESSAGE },
          (): SessionUpdateAction => ({ kind: 'appendImage', mimeType: 'image/png', data: 'A' }),
        ),
        ...Array.from(
          { length: 1_000 },
          (): SessionUpdateAction => ({ kind: 'appendImage', mimeType: 'image/png', data: 'B' }),
        ),
      ]
      const blocks = buildReplayMessages(actions)[0].blocks
      expect(blocks).toHaveLength(MAX_AGENT_IMAGES_PER_MESSAGE + 1)
      expect(blocks[blocks.length - 1]).toMatchObject({
        type: 'image',
        omitted: true,
        omittedReason: 'limit',
        omittedCount: 1_000,
      })
    })

    it('coalesces over-limit frames even when text/tool blocks are interleaved', () => {
      // agent 可以「超限图片 + 文本」交替输出：占位块必须按消息查找，不能只看尾部。
      const actions: SessionUpdateAction[] = []
      const pairs = 200
      for (let i = 0; i < pairs; i++) {
        actions.push({ kind: 'appendImage', mimeType: 'image/png', data: '', omittedReason: 'limit' })
        actions.push({ kind: 'appendText', text: `t${i}` })
      }
      const blocks = buildReplayMessages(actions)[0].blocks
      const limitBlocks = blocks.filter(
        (b) => b.type === 'image' && b.omitted && b.omittedReason === 'limit',
      )
      expect(limitBlocks).toHaveLength(1)
      expect(limitBlocks[0]).toMatchObject({ omittedCount: pairs })
      // 合并占位块跟到最新一次超限位置（最后一次 text 之前），不停在首次超限处。
      expect(blocks[blocks.length - 2]).toMatchObject({
        type: 'image',
        omittedReason: 'limit',
        omittedCount: pairs,
      })
      expect(blocks[blocks.length - 1]).toMatchObject({ type: 'text', text: `t${pairs - 1}` })
    })

    it('moves the merged placeholder to the latest over-limit position across interleaved text', () => {
      const blocks = buildReplayMessages([
        { kind: 'appendText', text: 'before' },
        { kind: 'appendImage', mimeType: 'image/png', data: '', omittedReason: 'limit' },
        { kind: 'appendText', text: 'middle' },
        { kind: 'appendImage', mimeType: 'image/png', data: '', omittedReason: 'limit' },
        { kind: 'appendText', text: 'after' },
      ])[0].blocks
      expect(blocks).toEqual([
        { type: 'text', text: 'before' },
        { type: 'text', text: 'middle' },
        { type: 'image', mimeType: 'image/png', data: '', omitted: true, omittedReason: 'limit', omittedCount: 2 },
        { type: 'text', text: 'after' },
      ])
    })

    it('keeps the omitted count when persisting the merged placeholder', () => {
      const payload = turnToSyncPayloadByIds(
        [
          {
            id: 'm1',
            role: 'assistant',
            text: '',
            blocks: [
              { type: 'image', mimeType: 'image/png', data: '', omitted: true, omittedReason: 'limit', omittedCount: 7 },
            ],
            createdAt: 1,
          },
        ],
        'row-1',
        new Set(['m1']),
      )
      expect(payload[0].blocks).toContain('"omittedCount":7')
    })

    it('attachImageThumb for an unknown id is a no-op', () => {
      useChatStore.getState().applyReplayBatch('s1', [
        { kind: 'appendImage', mimeType: 'image/png', data: 'IMG', imageId: 'i1' },
        { kind: 'attachImageThumb', imageId: 'missing', thumb: { mimeType: 'image/jpeg', data: 'T' } },
      ])
      expect(useChatStore.getState().states['s1'].messages[0].blocks).toEqual([
        { type: 'image', mimeType: 'image/png', data: 'IMG', imageId: 'i1' },
      ])
    })
  })

  describe('replay user message chunks', () => {
    it('merges text and image chunks sharing a messageId into one user message', () => {
      const msgs = buildReplayMessages([
        { kind: 'addUserMessage', text: 'look', messageId: 'u1' },
        {
          kind: 'addUserMessage',
          text: '',
          messageId: 'u1',
          image: { mimeType: 'image/jpeg', data: 'IMG', imageId: 'i1' },
        },
      ])
      expect(msgs).toHaveLength(1)
      expect(msgs[0]).toMatchObject({ role: 'user', text: 'look' })
      expect(msgs[0].blocks).toEqual([
        { type: 'text', text: 'look' },
        { type: 'image', mimeType: 'image/jpeg', data: 'IMG', imageId: 'i1' },
      ])
    })

    it('keeps an image-only user chunk without an empty text block', () => {
      const msgs = buildReplayMessages([
        {
          kind: 'addUserMessage',
          text: '',
          messageId: 'u2',
          image: { mimeType: 'image/png', data: 'ONLY' },
        },
      ])
      expect(msgs).toHaveLength(1)
      expect(msgs[0].role).toBe('user')
      expect(msgs[0].text).toBe('')
      expect(msgs[0].blocks).toEqual([{ type: 'image', mimeType: 'image/png', data: 'ONLY' }])
    })

    it('treats empty messageId as absent instead of merging unrelated user messages', () => {
      const msgs = buildReplayMessages([
        { kind: 'addUserMessage', text: 'first', messageId: '' },
        { kind: 'addUserMessage', text: 'second', messageId: '' },
      ])
      expect(msgs).toHaveLength(2)
      expect(msgs.map((m) => m.text)).toEqual(['first', 'second'])
    })

    it('appends repeated identical text chunks instead of dropping duplicates', () => {
      const msgs = buildReplayMessages([
        { kind: 'addUserMessage', text: 'ha', messageId: 'u-dup' },
        { kind: 'addUserMessage', text: 'ha', messageId: 'u-dup' },
      ])
      expect(msgs).toHaveLength(1)
      expect(msgs[0].text).toBe('haha')
      expect(msgs[0].blocks).toEqual([{ type: 'text', text: 'haha' }])
    })

    it('does not leave an empty text block when text arrives after an empty/image chunk', () => {
      const emptyFirst = buildReplayMessages([
        { kind: 'addUserMessage', text: '', messageId: 'u-empty' },
        { kind: 'addUserMessage', text: 'hello', messageId: 'u-empty' },
      ])
      expect(emptyFirst[0].text).toBe('hello')
      expect(emptyFirst[0].blocks).toEqual([{ type: 'text', text: 'hello' }])

      const imageFirst = buildReplayMessages([
        {
          kind: 'addUserMessage',
          text: '',
          messageId: 'u-img',
          image: { mimeType: 'image/png', data: 'IMG' },
        },
        { kind: 'addUserMessage', text: 'hello', messageId: 'u-img' },
      ])
      expect(imageFirst[0].text).toBe('hello')
      expect(imageFirst[0].blocks).toEqual([
        { type: 'text', text: 'hello' },
        { type: 'image', mimeType: 'image/png', data: 'IMG' },
      ])
    })

    it('bounds per-message user replay images and coalesces overflow into one placeholder', () => {
      const img = (data = 'A'): SessionUpdateAction => ({
        kind: 'addUserMessage',
        text: '',
        messageId: 'u-many',
        image: { mimeType: 'image/png', data },
      })
      const retained = Array.from({ length: MAX_AGENT_IMAGES_PER_MESSAGE }, () => img())
      const overflow = Array.from({ length: 1_000 }, () => img('B'))
      const msgs = buildReplayMessages([...retained, ...overflow])
      expect(msgs).toHaveLength(1)
      expect(msgs[0].blocks).toHaveLength(MAX_AGENT_IMAGES_PER_MESSAGE + 1)
      expect(msgs[0].blocks[msgs[0].blocks.length - 1]).toEqual({
        type: 'image',
        mimeType: 'image/png',
        data: '',
        omitted: true,
        omittedReason: 'limit',
        omittedCount: 1_000,
      })
    })

    it('bounds per-message user replay image bytes with an explicit placeholder', () => {
      const msgs = buildReplayMessages([
        {
          kind: 'addUserMessage',
          text: 'big',
          messageId: 'u-big',
          image: {
            mimeType: 'image/png',
            data: 'A'.repeat(MAX_AGENT_IMAGE_BYTES_PER_MESSAGE + 1),
          },
        },
      ])
      expect(msgs[0].text).toBe('big')
      expect(msgs[0].blocks).toEqual([
        { type: 'text', text: 'big' },
        {
          type: 'image',
          mimeType: 'image/png',
          data: '',
          omitted: true,
          omittedReason: 'limit',
          omittedCount: 1,
        },
      ])
    })

    it('attachImageThumb fills a user replay image block (not assistant-only)', () => {
      useChatStore.getState().applyReplayBatch('s1', [
        { kind: 'addUserMessage', text: 'look', messageId: 'u1' },
        {
          kind: 'addUserMessage',
          text: '',
          messageId: 'u1',
          image: { mimeType: 'image/jpeg', data: 'IMG', imageId: 'i1' },
        },
        { kind: 'attachImageThumb', imageId: 'i1', thumb: { mimeType: 'image/jpeg', data: 'T' } },
      ])
      const msg = useChatStore.getState().states['s1'].messages[0]
      expect(msg.blocks[1]).toEqual({
        type: 'image',
        mimeType: 'image/jpeg',
        data: 'IMG',
        imageId: 'i1',
        thumb: { mimeType: 'image/jpeg', data: 'T' },
      })
    })
  })

  describe('file attachments', () => {
    it('addUserMessage stores file blocks after image blocks', () => {
      useChatStore.getState().addUserMessage(
        's1',
        'see these',
        [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }],
        [{ type: 'file', name: 'a.pdf', mimeType: 'application/pdf', size: 12 }],
      )
      const msg = useChatStore.getState().states['s1'].messages[0]
      expect(msg.blocks).toEqual([
        { type: 'text', text: 'see these' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        { type: 'file', name: 'a.pdf', mimeType: 'application/pdf', size: 12 },
      ])
    })

    it('addUserMessage with only files keeps no empty text block', () => {
      useChatStore.getState().addUserMessage('s1', '', undefined, [
        { type: 'file', name: 'a.bin', mimeType: 'application/octet-stream', size: 0 },
      ])
      const msg = useChatStore.getState().states['s1'].messages[0]
      expect(msg.blocks).toEqual([
        { type: 'file', name: 'a.bin', mimeType: 'application/octet-stream', size: 0 },
      ])
    })

    it('setEmbeddedContextSupported flips the capability flag', () => {
      useChatStore.getState().addUserMessage('s1', 'x')
      expect(useChatStore.getState().states['s1'].embeddedContextSupported).toBeUndefined()
      useChatStore.getState().setEmbeddedContextSupported('s1', true)
      expect(useChatStore.getState().states['s1'].embeddedContextSupported).toBe(true)
      useChatStore.getState().setEmbeddedContextSupported('s1', false)
      expect(useChatStore.getState().states['s1'].embeddedContextSupported).toBe(false)
    })
  })

  describe('pending permission queue lifecycle', () => {
    const perm = (id: string) => ({
      id,
      options: [{ option_id: 'allow', name: 'Allow', kind: 'allow_once' }],
    })

    it('markDone preserves the queue (turn end ≠ approval invalidated)', () => {
      // 回归：会话 A 的 turn 挂在未决审批上时，另一 turn 结束（或重连时缓冲的
      // turn_state{active:false} 落定）触发 markDone，不得清掉仍在等待的审批
      // banner——后端 PermissionManager 才是未决审批的权威，合法清除路径只有
      // permission_resolved 广播 / permissions_synced 对账与 markError。
      useChatStore.getState().setPermission('s1', perm('perm-1'))
      useChatStore.getState().beginPrompt('s1')
      useChatStore.getState().markDone('s1')
      const st = useChatStore.getState().states['s1']
      expect(st.sending).toBe(false)
      expect(st.pendingPermissions.map((p) => p.id)).toEqual(['perm-1'])
    })

    it('markError clears the queue (turn error invalidates the requests)', () => {
      useChatStore.getState().setPermission('s1', perm('perm-1'))
      useChatStore.getState().markError('s1', 'boom')
      expect(useChatStore.getState().states['s1'].pendingPermissions).toEqual([])
    })

    it('markError records the backend row id on finalized assistant messages', () => {
      useChatStore.getState().addUserMessage('s1', 'q')
      useChatStore.getState().beginPrompt('s1')
      useChatStore.getState().applyReplayBatch('s1', [
        { kind: 'appendText', text: 'partial' },
      ])
      useChatStore.getState().markError('s1', 'boom', 'row-err')
      const assistant = useChatStore.getState().states['s1'].messages.find((m) => m.role === 'assistant')
      expect(assistant?.streaming).toBe(false)
      expect(assistant?.dbId).toBe('row-err')
    })

    it('concurrent approvals queue in arrival order (no overwrite)', () => {
      // 回归：后端支持并发多个 request_permission，单槽会互相覆盖导致被覆盖项
      // 无 UI 入口、会话卡死——必须按到达序排队。
      const s = useChatStore.getState()
      s.setPermission('s1', perm('a'))
      s.setPermission('s1', perm('b'))
      s.setPermission('s1', perm('c'))
      expect(useChatStore.getState().states['s1'].pendingPermissions.map((p) => p.id))
        .toEqual(['a', 'b', 'c'])
    })

    it('setPermission with existing id replaces in place (replay does not duplicate)', () => {
      const s = useChatStore.getState()
      s.setPermission('s1', perm('a'))
      s.setPermission('s1', perm('b'))
      s.setPermission('s1', { ...perm('a'), toolName: 'updated' })
      const q = useChatStore.getState().states['s1'].pendingPermissions
      expect(q.map((p) => p.id)).toEqual(['a', 'b'])
      expect(q[0].toolName).toBe('updated')
    })

    it('removePermission dequeues by id, others advance', () => {
      const s = useChatStore.getState()
      s.setPermission('s1', perm('a'))
      s.setPermission('s1', perm('b'))
      s.removePermission('s1', 'a')
      const q = useChatStore.getState().states['s1'].pendingPermissions
      expect(q.map((p) => p.id)).toEqual(['b'])
      // 未知 id 是 no-op
      s.removePermission('s1', 'nope')
      expect(useChatStore.getState().states['s1'].pendingPermissions.map((p) => p.id)).toEqual(['b'])
    })

    it('reconcilePermissions keeps only ids in the authoritative set', () => {
      // permissions_synced 对账：断连窗口错过 permission_resolved 广播的陈旧项被清除
      const s = useChatStore.getState()
      s.setPermission('s1', perm('stale'))
      s.setPermission('s1', perm('alive'))
      s.reconcilePermissions('s1', new Set(['alive']))
      expect(useChatStore.getState().states['s1'].pendingPermissions.map((p) => p.id)).toEqual(['alive'])
      // 空集合 = 后端无未决审批，全部清除
      s.reconcilePermissions('s1', new Set())
      expect(useChatStore.getState().states['s1'].pendingPermissions).toEqual([])
    })

    it('queue is capped: overflow drops the newcomer with a warning', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const s = useChatStore.getState()
      for (let i = 0; i < MAX_PENDING_PERMISSIONS + 3; i++) {
        s.setPermission('s1', perm(`p${i}`))
      }
      const q = useChatStore.getState().states['s1'].pendingPermissions
      expect(q).toHaveLength(MAX_PENDING_PERMISSIONS)
      expect(q[0].id).toBe('p0')
      expect(q[MAX_PENDING_PERMISSIONS - 1].id).toBe(`p${MAX_PENDING_PERMISSIONS - 1}`)
      expect(warn).toHaveBeenCalled()
      warn.mockRestore()
    })
  })
})

describe('messagesToSyncPayload', () => {
  function mkMsg(overrides: Partial<ChatMessage> & { role: ChatMessage['role'] }): ChatMessage {
    return {
      id: overrides.id ?? `m-${Math.random()}`,
      dbId: overrides.dbId,
      text: overrides.text ?? '',
      blocks: overrides.blocks ?? [{ type: 'text', text: overrides.text ?? '' }],
      createdAt: overrides.createdAt ?? 0,
      streaming: overrides.streaming,
      undelivered: overrides.undelivered,
      role: overrides.role,
    }
  }

  it('forwards dbId as the payload id so the backend updates that exact row', () => {
    const msg = mkMsg({ role: 'assistant', text: 'hi', id: 'local-1', dbId: 'row-1' })
    expect(messagesToSyncPayload([msg])[0].id).toBe('row-1')
  })

  it('omits id for locally minted messages (a local id matches no DB row)', () => {
    const msg = mkMsg({ role: 'assistant', text: 'hi', id: 'local-1' })
    const entry = messagesToSyncPayload([msg])[0]
    expect(entry).not.toHaveProperty('id')
  })

  it('returns empty array for empty input', () => {
    expect(messagesToSyncPayload([])).toEqual([])
  })

  it('keeps user and assistant messages in order', () => {
    const msgs = [
      mkMsg({ role: 'user', text: 'hi' }),
      mkMsg({ role: 'assistant', text: 'hello' }),
    ]
    const payload = messagesToSyncPayload(msgs)
    expect(payload).toEqual([
      { role: 'user', text: 'hi', blocks: JSON.stringify([{ type: 'text', text: 'hi' }]) },
      { role: 'assistant', text: 'hello', blocks: JSON.stringify([{ type: 'text', text: 'hello' }]) },
    ])
  })

  it('drops system messages (backend writes them; frontend never syncs them back)', () => {
    const msgs = [
      mkMsg({ role: 'user', text: 'hi' }),
      mkMsg({ role: 'system', text: '[ToolCall]' }),
      mkMsg({ role: 'assistant', text: 'hello' }),
    ]
    const payload = messagesToSyncPayload(msgs)
    expect(payload).toHaveLength(2)
    expect(payload.map((p) => p.role)).toEqual(['user', 'assistant'])
  })

  it('drops undelivered messages (lives only in memory, not DB)', () => {
    const msgs = [
      mkMsg({ role: 'user', text: 'normal' }),
      mkMsg({ role: 'user', text: 'lost on disconnect', undelivered: true }),
      mkMsg({ role: 'assistant', text: 'reply' }),
    ]
    const payload = messagesToSyncPayload(msgs)
    expect(payload).toHaveLength(2)
    expect(payload.map((p) => p.text)).toEqual(['normal', 'reply'])
  })

  it('drops undelivered even when it is the only message', () => {
    const msgs = [mkMsg({ role: 'user', text: 'lost', undelivered: true })]
    expect(messagesToSyncPayload(msgs)).toEqual([])
  })

  it('omits blocks key when blocks array is empty', () => {
    const msg = mkMsg({ role: 'user', text: 'hi', blocks: [] })
    const payload = messagesToSyncPayload([msg])
    expect(payload[0]).toEqual({ role: 'user', text: 'hi' })
    expect(payload[0]).not.toHaveProperty('blocks')
  })

  it('stringifies blocks when non-empty', () => {
    const blocks: ContentBlock[] = [
      { type: 'text', text: 'a' },
      { type: 'thought', text: 'b' },
    ]
    const msg = mkMsg({ role: 'assistant', text: 'a', blocks })
    const payload = messagesToSyncPayload([msg])
    expect(payload[0].blocks).toBe(JSON.stringify(blocks))
  })

  it('persists the image thumbnail instead of the original and drops live-only fields', () => {
    const msg = mkMsg({
      role: 'assistant',
      blocks: [{
        type: 'image',
        mimeType: 'image/png',
        data: 'ORIGINAL',
        imageId: 'live-1',
        thumb: { mimeType: 'image/jpeg', data: 'THUMB' },
      }],
    })
    expect(JSON.parse(messagesToSyncPayload([msg])[0].blocks!)).toEqual([
      { type: 'image', mimeType: 'image/jpeg', data: 'THUMB' },
    ])
  })

  it('writes an explicit placeholder for an image over the per-image budget', () => {
    const msg = mkMsg({
      role: 'assistant',
      blocks: [{
        type: 'image',
        mimeType: 'image/png',
        data: 'A'.repeat(MAX_PERSISTED_IMAGE_BYTES + 1),
      }],
    })
    expect(JSON.parse(messagesToSyncPayload([msg])[0].blocks!)).toEqual([
      { type: 'image', mimeType: 'image/png', data: '', omitted: true, omittedReason: 'size' },
    ])
  })

  it('keeps a small no-thumbnail assistant image within the RAW-frame fallback cap', () => {
    const data = 'A'.repeat(MAX_ASSISTANT_IMAGE_FALLBACK_BYTES)
    const msg = mkMsg({ role: 'assistant', blocks: [{ type: 'image', mimeType: 'image/png', data }] })
    expect(JSON.parse(messagesToSyncPayload([msg])[0].blocks!)).toEqual([
      { type: 'image', mimeType: 'image/png', data },
    ])
  })

  it('caps total persisted image bytes per message (later images become placeholders)', () => {
    const each = Math.floor(MAX_PERSISTED_IMAGE_BYTES * 0.75)
    const blocks: ContentBlock[] = [0, 1, 2].map(() => ({
      type: 'image' as const,
      mimeType: 'image/png',
      data: 'ORIGINAL',
      thumb: { data: 'A'.repeat(each), mimeType: 'image/jpeg' },
    }))
    const persisted = JSON.parse(
      messagesToSyncPayload([mkMsg({ role: 'assistant', blocks })])[0].blocks!,
    ) as ContentBlock[]
    expect(persisted.map((b) => (b.type === 'image' && b.omitted ? 'omitted' : 'kept'))).toEqual([
      'kept',
      'kept',
      'omitted',
    ])
    expect(each * 2).toBeLessThanOrEqual(MAX_PERSISTED_IMAGE_BYTES_PER_MESSAGE)
  })

  it('keeps the live user-image fallback contract (no thumbnail → original, no budget cap)', () => {
    const big = 'A'.repeat(MAX_PERSISTED_IMAGE_BYTES + 1)
    const msg = mkMsg({ role: 'user', blocks: [{ type: 'image', mimeType: 'image/png', data: big }] })
    expect(JSON.parse(messagesToSyncPayload([msg])[0].blocks!)).toEqual([
      { type: 'image', mimeType: 'image/png', data: big },
    ])
  })

  it('bounds replayed user images on persistence (thumbnail preferred, large fallback omitted)', () => {
    const withThumb = mkMsg({
      role: 'user',
      blocks: [{
        type: 'image',
        mimeType: 'image/png',
        data: 'A'.repeat(MAX_PERSISTED_IMAGE_BYTES + 1),
        thumb: { mimeType: 'image/jpeg', data: 'THUMB' },
      }],
    })
    expect(
      JSON.parse(messagesToSyncPayload([withThumb], { replay: true })[0].blocks!),
    ).toEqual([{ type: 'image', mimeType: 'image/jpeg', data: 'THUMB' }])

    const noThumbBig = mkMsg({
      role: 'user',
      blocks: [{
        type: 'image',
        mimeType: 'image/png',
        data: 'A'.repeat(MAX_ASSISTANT_IMAGE_FALLBACK_BYTES + 1),
      }],
    })
    expect(
      JSON.parse(messagesToSyncPayload([noThumbBig], { replay: true })[0].blocks!),
    ).toEqual([{ type: 'image', mimeType: 'image/png', data: '', omitted: true, omittedReason: 'size' }])

    const noThumbSmall = mkMsg({
      role: 'user',
      blocks: [{
        type: 'image',
        mimeType: 'image/png',
        data: 'A'.repeat(MAX_ASSISTANT_IMAGE_FALLBACK_BYTES),
      }],
    })
    expect(
      JSON.parse(messagesToSyncPayload([noThumbSmall], { replay: true })[0].blocks!),
    ).toEqual([{ type: 'image', mimeType: 'image/png', data: 'A'.repeat(MAX_ASSISTANT_IMAGE_FALLBACK_BYTES) }])
  })

  it('enforces the per-message persisted image budget for replayed user images', () => {
    const each = Math.floor(MAX_PERSISTED_IMAGE_BYTES * 0.75)
    const blocks: ContentBlock[] = [0, 1, 2].map(() => ({
      type: 'image' as const,
      mimeType: 'image/png',
      data: 'ORIGINAL',
      thumb: { mimeType: 'image/jpeg', data: 'T'.repeat(each) },
    }))
    const persisted = JSON.parse(
      messagesToSyncPayload([mkMsg({ role: 'user', blocks })], { replay: true })[0].blocks!,
    ) as ContentBlock[]
    expect(persisted.map((b) => (b.type === 'image' && b.omitted ? 'omitted' : 'kept'))).toEqual([
      'kept',
      'kept',
      'omitted',
    ])
  })

  it('handles mixed real / undelivered / system messages', () => {
    const msgs = [
      mkMsg({ role: 'user', text: '1' }),
      mkMsg({ role: 'assistant', text: '2' }),
      mkMsg({ role: 'user', text: '3-lost', undelivered: true }),
      mkMsg({ role: 'system', text: '[Event]' }),
      mkMsg({ role: 'assistant', text: '4' }),
    ]
    const payload = messagesToSyncPayload(msgs)
    expect(payload.map((p) => p.text)).toEqual(['1', '2', '4'])
  })
})

describe('turnToSyncPayloadByIds', () => {
  const turnPayload = (messages: readonly ChatMessage[], rowId: string) =>
    turnToSyncPayloadByIds(messages, rowId, new Set(turnSyncMessageIds(messages)))

  function mk(overrides: Partial<ChatMessage> & { role: ChatMessage['role'] }): ChatMessage {
    return {
      id: overrides.id ?? `m-${Math.random()}`,
      dbId: overrides.dbId,
      text: overrides.text ?? '',
      blocks: overrides.blocks ?? [{ type: 'text', text: overrides.text ?? '' }],
      createdAt: overrides.createdAt ?? 0,
      streaming: overrides.streaming,
      role: overrides.role,
    }
  }

  it('targets the backend row id and carries the cooked blocks', () => {
    const msgs = [
      mk({ role: 'user', text: 'q' }),
      mk({ role: 'assistant', text: 'a', streaming: true }),
    ]
    expect(turnPayload(msgs, 'row-1')).toEqual([
      {
        id: 'row-1',
        role: 'assistant',
        text: 'a',
        blocks: JSON.stringify([{ type: 'text', text: 'a' }]),
      },
    ])
  })

  it('ignores finished messages from earlier turns', () => {
    const msgs = [
      mk({ role: 'assistant', text: 'old turn' }),
      mk({ role: 'user', text: 'q' }),
      mk({ role: 'assistant', text: 'this turn', streaming: true }),
    ]
    const payload = turnPayload(msgs, 'row-1')
    expect(payload[0].text).toBe('this turn')
    expect(payload[0].blocks).toBe(JSON.stringify([{ type: 'text', text: 'this turn' }]))
  })

  it('collapses a multi-message turn into one row (DB keeps one row per turn)', () => {
    const msgs = [
      mk({ role: 'assistant', text: 'part1', streaming: true }),
      mk({ role: 'assistant', text: 'part2', streaming: true }),
    ]
    const payload = turnPayload(msgs, 'row-1')
    expect(payload).toHaveLength(1)
    expect(payload[0].text).toBe('part1part2')
    expect(payload[0].blocks).toBe(
      JSON.stringify([
        { type: 'text', text: 'part1' },
        { type: 'text', text: 'part2' },
      ]),
    )
  })

  it('keeps tool-only turns (empty text, fat blocks) \u2014 those are the big rows', () => {
    const blocks: ContentBlock[] = [
      { type: 'tool_call', toolCallId: 't1', title: 'read', status: 'completed' },
    ]
    const payload = turnPayload([mk({ role: 'assistant', blocks, streaming: true })], 'row-1')
    expect(payload).toHaveLength(1)
    expect(payload[0].text).toBe('')
    expect(payload[0].blocks).toBe(JSON.stringify(blocks))
  })

  it('persists the assistant image thumbnail (not the original) on turn write-back', () => {
    const blocks: ContentBlock[] = [{
      type: 'image',
      mimeType: 'image/png',
      data: 'ORIGINAL',
      imageId: 'live-1',
      thumb: { mimeType: 'image/jpeg', data: 'THUMB' },
    }]
    const payload = turnPayload(
      [mk({ role: 'assistant', blocks, streaming: true })],
      'row-1',
    )
    expect(JSON.parse(payload[0].blocks!)).toEqual([
      { type: 'image', mimeType: 'image/jpeg', data: 'THUMB' },
    ])
  })

  it('writes a bounded placeholder when an assistant image has no thumbnail and exceeds the RAW fallback cap', () => {
    const data = 'A'.repeat(MAX_ASSISTANT_IMAGE_FALLBACK_BYTES + 1)
    const payload = turnPayload(
      [mk({ role: 'assistant', blocks: [{ type: 'image', mimeType: 'image/png', data }], streaming: true })],
      'row-1',
    )
    expect(JSON.parse(payload[0].blocks!)).toEqual([
      { type: 'image', mimeType: 'image/png', data: '', omitted: true, omittedReason: 'size' },
    ])
  })

  it('writes a bounded placeholder for an oversized assistant image on turn write-back', () => {
    const blocks: ContentBlock[] = [{
      type: 'image',
      mimeType: 'image/png',
      data: 'A'.repeat(MAX_PERSISTED_IMAGE_BYTES + 1),
    }]
    const payload = turnPayload(
      [mk({ role: 'assistant', blocks, streaming: true })],
      'row-1',
    )
    expect(JSON.parse(payload[0].blocks!)).toEqual([
      { type: 'image', mimeType: 'image/png', data: '', omitted: true, omittedReason: 'size' },
    ])
  })

  it('returns nothing when the turn has no blocks (do not blank out the backend row)', () => {
    expect(turnPayload([mk({ role: 'assistant', blocks: [], streaming: true })], 'row-1')).toEqual([])
    expect(turnPayload([mk({ role: 'assistant', text: 'done' })], 'row-1')).toEqual([])
    expect(turnPayload([], 'row-1')).toEqual([])
  })

  it('keeps mid-turn inline SYSTEM notices in store order', () => {
    // live 时告知是独立 system 消息，但后端把它内联进 assistant 行的有序帧窗口；
    // cooked 回写必须按同一顺序带上它，否则 prompt_done 会把刚写入的告知覆盖掉。
    const msgs = [
      mk({ role: 'user', text: 'q' }),
      mk({ role: 'assistant', text: 'part1', streaming: true }),
      mk({
        role: 'system',
        text: '[system.permTimeout.auto]',
        blocks: [{ type: 'system', label: 'system.permTimeout.auto', noticeId: 'n1' }],
      }),
      mk({ role: 'assistant', text: 'part2', streaming: true }),
    ]
    expect(turnPayload(msgs, 'row-1')).toEqual([
      {
        id: 'row-1',
        role: 'assistant',
        text: 'part1part2',
        blocks: JSON.stringify([
          { type: 'text', text: 'part1' },
          { type: 'system', label: 'system.permTimeout.auto', noticeId: 'n1' },
          { type: 'text', text: 'part2' },
        ]),
      },
    ])
  })

  it('rebuilds after markDone (streaming cleared) from the id snapshot, keeping multi-message order', () => {
    const before = [
      mk({ role: 'user', text: 'q' }),
      mk({ role: 'assistant', text: 'part1', streaming: true }),
      mk({
        role: 'system',
        text: '[system.permTimeout.auto]',
        blocks: [{ type: 'system', label: 'system.permTimeout.auto', noticeId: 'n1' }],
      }),
      mk({ role: 'assistant', text: 'part2', streaming: true }),
    ]
    const ids = new Set(turnSyncMessageIds(before))
    // markDone 清掉 streaming 后，旧选择器会得到空集；id 快照必须仍能重建整行。
    const after = before.map((m) =>
      m.role === 'assistant' ? { ...m, streaming: false } : m,
    )
    const payload = turnToSyncPayloadByIds(after, 'row-1', ids)
    expect(payload).toHaveLength(1)
    expect(payload[0].text).toBe('part1part2')
    expect(JSON.parse(payload[0].blocks!)).toEqual([
      { type: 'text', text: 'part1' },
      { type: 'system', label: 'system.permTimeout.auto', noticeId: 'n1' },
      { type: 'text', text: 'part2' },
    ])
  })

  it('does not absorb standalone SYSTEM rows without a noticeId', () => {
    // turn 失败等独立 system 行不属于 assistant 行的 blocks；它们有自己的 DB 行。
    const msgs = [
      mk({ role: 'user', text: 'q' }),
      mk({ role: 'assistant', text: 'a', streaming: true }),
      mk({
        role: 'system',
        text: '[system.turnFailed.refusal]',
        blocks: [{ type: 'system', label: 'system.turnFailed.refusal' }],
      }),
    ]
    expect(turnPayload(msgs, 'row-1')[0].blocks).toBe(
      JSON.stringify([{ type: 'text', text: 'a' }]),
    )
  })
})

describe('relocateOrphanSystemMessages / absorbSystemNotices（2026-10-26 归块）', () => {
  const mk = (overrides: Partial<ChatMessage> & { role: ChatMessage['role'] }): ChatMessage => ({
    id: overrides.id ?? `m-${Math.random()}`,
    dbId: overrides.dbId,
    turnRowId: overrides.turnRowId,
    text: overrides.text ?? '',
    blocks: overrides.blocks ?? [{ type: 'text', text: overrides.text ?? '' }],
    createdAt: overrides.createdAt ?? 0,
    finishedAt: overrides.finishedAt,
    streaming: overrides.streaming,
    role: overrides.role,
  })
  const turn = (extra: Partial<ChatMessage> = {}): ChatMessage =>
    mk({
      role: 'assistant',
      dbId: 'row-1',
      createdAt: 1000,
      finishedAt: new Date(5000).toISOString(),
      blocks: [
        { type: 'tool_call', toolCallId: 't1', title: 'run', status: 'completed' },
        { type: 'text', text: '最终输出' },
      ],
      ...extra,
    })
  const notice = (extra: Partial<ChatMessage> = {}): ChatMessage =>
    mk({
      role: 'system',
      createdAt: 2500,
      blocks: [{ type: 'system', label: 'system.permTimeout.auto', noticeId: 'n1' }],
      ...extra,
    })

  it('① turnRowId 归块：独立行进 turn 过程区（最终 text 之前）并从列表移除', () => {
    const later = notice({
      turnRowId: 'row-1',
      createdAt: 2600,
      blocks: [{ type: 'system', label: 'system.permTimeout.auto', noticeId: 'n2' }],
    })
    const out = relocateOrphanSystemMessages([turn(), notice({ turnRowId: 'row-1' }), later])
    expect(out).toHaveLength(1)
    expect(out[0].blocks).toEqual([
      { type: 'tool_call', toolCallId: 't1', title: 'run', status: 'completed' },
      // 两条告知按 createdAt 升序、整批插在最终 text 之前
      { type: 'system', label: 'system.permTimeout.auto', noticeId: 'n1' },
      { type: 'system', label: 'system.permTimeout.auto', noticeId: 'n2' },
      { type: 'text', text: '最终输出' },
    ])
  })

  it('② 历史行启发式：无 turnRowId 的 permTimeout 落在 turn 时间区间内归块', () => {
    const out = relocateOrphanSystemMessages([turn(), notice({ turnRowId: null })])
    expect(out).toHaveLength(1)
    expect(out[0].blocks[1]).toEqual({
      type: 'system',
      label: 'system.permTimeout.auto',
      noticeId: 'n1',
    })
  })

  it('③ system.turnFailed.* 不归块（终态告知必须留在消息流可见位）', () => {
    const failed = notice({
      turnRowId: 'row-1',
      blocks: [{ type: 'system', label: 'system.turnFailed.refusal' }],
    })
    const out = relocateOrphanSystemMessages([turn(), failed])
    expect(out).toHaveLength(2)
    expect(out[1]).toBe(failed)
  })

  it('④ finishedAt 缺失的 turn 不做启发式归块（保守保留独立行）', () => {
    const out = relocateOrphanSystemMessages([turn({ finishedAt: null }), notice({ turnRowId: null })])
    expect(out).toHaveLength(2)
  })

  it('⑤ 同 noticeId 已内联：只移除独立行、不重复插块（幂等）', () => {
    const target = turn({
      blocks: [
        { type: 'system', label: 'system.permTimeout.auto', noticeId: 'n1' },
        { type: 'text', text: '最终输出' },
      ],
    })
    const out = relocateOrphanSystemMessages([target, notice({ turnRowId: 'row-1' })])
    expect(out).toHaveLength(1)
    expect(out[0].blocks).toEqual(target.blocks)
  })

  it('⑥ absorbSystemNotices = 归块 + noticeId 去重一步到位', () => {
    // 内联帧还在（去重可命中）但独立行也有归属：两条路都指向「只出现一次」。
    const target = turn({
      blocks: [
        { type: 'system', label: 'system.permTimeout.auto', noticeId: 'n1' },
        { type: 'text', text: '最终输出' },
      ],
    })
    const out = absorbSystemNotices([target, notice({ turnRowId: 'row-1' })])
    expect(out).toHaveLength(1)
    expect(out[0].blocks).toEqual(target.blocks)
    // 纯去重路径（无归属、无启发式命中）行为不变
    const old = [turn(), notice({ turnRowId: null, createdAt: 99999 })]
    expect(absorbSystemNotices(old)).toHaveLength(2)
    expect(dropInlinedSystemMessages(old)).toHaveLength(2)
  })
})

describe('applyTurnSnapshot 内联 SYSTEM 去重', () => {
  it('drops the live standalone SYSTEM message whose noticeId is in the snapshot blocks', () => {
    useChatStore.setState({ states: {} })
    const s = useChatStore.getState()
    s.hydrate('s1', [
      { id: 'u1', role: 'user', text: 'q', blocks: [{ type: 'text', text: 'q' }], createdAt: 1 },
      {
        id: 'sys-live',
        role: 'system',
        text: '[notice]',
        blocks: [{ type: 'system', label: 'system.permTimeout.auto', noticeId: 'n1' }],
        createdAt: 2,
      },
      {
        id: 'a-live',
        role: 'assistant',
        text: 'part',
        blocks: [{ type: 'text', text: 'part' }],
        createdAt: 3,
        streaming: true,
      },
    ], null)

    s.applyTurnSnapshot('s1', {
      rowId: 'row-1',
      text: 'part',
      blocks: [
        { type: 'text', text: 'part' },
        { type: 'system', label: 'system.permTimeout.auto', noticeId: 'n1' },
      ],
    })

    const msgs = useChatStore.getState().states['s1'].messages
    expect(msgs.map((m) => m.id)).toEqual(['u1', 'row-1'])
    expect(msgs[1].blocks).toEqual([
      { type: 'text', text: 'part' },
      { type: 'system', label: 'system.permTimeout.auto', noticeId: 'n1' },
    ])
  })
})

describe('applyTurnSnapshot 收编被 SYSTEM 行切开的 streaming 分身', () => {
  beforeEach(() => {
    useChatStore.setState({ states: {} })
  })

  it('收编本轮所有 streaming assistant，快照落尾且保留中间的 SYSTEM 行', () => {
    const s = useChatStore.getState()
    s.hydrate('s1', [
      { id: 'u1', role: 'user', text: 'q', blocks: [{ type: 'text', text: 'q' }], createdAt: 1 },
      {
        id: 'a-before',
        role: 'assistant',
        text: 'before',
        blocks: [{ type: 'text', text: 'before' }],
        createdAt: 2,
        streaming: true,
      },
      {
        id: 'sys-mid',
        role: 'system',
        text: '[CurrentModeUpdate]',
        blocks: [{ type: 'system', label: 'CurrentModeUpdate' }],
        createdAt: 3,
      },
      {
        id: 'a-after',
        role: 'assistant',
        text: 'after',
        blocks: [{ type: 'text', text: 'after' }],
        createdAt: 4,
        streaming: true,
      },
    ], null)

    s.applyTurnSnapshot('s1', {
      rowId: 'row-1',
      text: 'beforeafter',
      blocks: [{ type: 'text', text: 'beforeafter' }],
    })

    const msgs = useChatStore.getState().states['s1'].messages
    // 两个 streaming 分身都被快照收编，SYSTEM 行原位保留；快照在末尾，
    // 后续 live 帧才能继续挂到它上面。
    expect(msgs.map((m) => m.id)).toEqual(['u1', 'sys-mid', 'row-1'])
    expect(msgs[2]).toMatchObject({
      id: 'row-1',
      dbId: 'row-1',
      role: 'assistant',
      streaming: true,
      createdAt: 4,
    })
    expect(msgs.filter((m) => m.role === 'assistant')).toHaveLength(1)
  })

  it('已在库里的快照行也移到尾部，避免尾部 SYSTEM 行再次把后续帧拆成新消息', () => {
    const s = useChatStore.getState()
    s.hydrate('s1', [
      {
        id: 'row-1',
        dbId: 'row-1',
        role: 'assistant',
        text: 'early',
        blocks: [{ type: 'text', text: 'early' }],
        createdAt: 2,
        streaming: true,
      },
      {
        id: 'sys-mid',
        role: 'system',
        text: '[notice]',
        blocks: [{ type: 'system', label: 'notice' }],
        createdAt: 3,
      },
    ], null)

    s.applyTurnSnapshot('s1', {
      rowId: 'row-1',
      text: 'early',
      blocks: [{ type: 'text', text: 'early' }],
    })

    const msgs = useChatStore.getState().states['s1'].messages
    expect(msgs.map((m) => m.id)).toEqual(['sys-mid', 'row-1'])
    expect(msgs[1].streaming).toBe(true)
  })
})

describe('storedRawRowToSyncPayload (方案 B：hydrate 后收敛 RAW 残留行)', () => {
  function mk(overrides: Partial<ChatMessage> & { role: ChatMessage['role'] }): ChatMessage {
    return {
      id: overrides.id ?? `m-${Math.random()}`,
      dbId: overrides.dbId,
      text: overrides.text ?? '',
      blocks: overrides.blocks ?? [{ type: 'text', text: overrides.text ?? '' }],
      createdAt: overrides.createdAt ?? 0,
      streaming: overrides.streaming,
      rawStored: overrides.rawStored,
      role: overrides.role,
    }
  }

  it('targets the real dbId and carries the cooked blocks (UPDATE, never INSERT)', () => {
    const m = mk({
      role: 'assistant',
      text: 'partial',
      dbId: 'row-1',
      rawStored: true,
      blocks: [
        { type: 'text', text: 'partial' },
        { type: 'tool_call', toolCallId: 'tc-1', title: 'read', status: 'completed' },
      ],
    })
    expect(storedRawRowToSyncPayload(m)).toEqual({
      id: 'row-1',
      role: 'assistant',
      text: 'partial',
      blocks: JSON.stringify(m.blocks),
    })
  })

  it('returns null for rows not marked rawStored (already cooked)', () => {
    const m = mk({ role: 'assistant', text: 'cooked', dbId: 'row-1' })
    expect(storedRawRowToSyncPayload(m)).toBeNull()
  })

  it('returns null without a dbId (locally minted id matches no DB row)', () => {
    const m = mk({ role: 'assistant', text: 'x', rawStored: true })
    expect(storedRawRowToSyncPayload(m)).toBeNull()
  })

  it('skips streaming rows — the in-progress turn is still owned by the accumulator', () => {
    const m = mk({ role: 'assistant', text: 'in flight', dbId: 'row-2', rawStored: true, streaming: true })
    expect(storedRawRowToSyncPayload(m)).toBeNull()
  })

  it('skips empty cooked blocks — a blank write would destroy the raw frames', () => {
    const m = mk({ role: 'assistant', text: 'unparsed', dbId: 'row-3', rawStored: true, blocks: [] })
    expect(storedRawRowToSyncPayload(m)).toBeNull()
  })
})

describe('pushSystemEvent (后端系统通知：权限超时回收告知)', () => {
  beforeEach(() => {
    useChatStore.setState({ states: {} })
  })

  it('appends a system message with the given label', () => {
    useChatStore.getState().hydrate('s1', [], null)
    useChatStore.getState().pushSystemEvent('s1', '权限请求超时')
    const msgs = useChatStore.getState().states['s1'].messages
    expect(msgs).toHaveLength(1)
    expect(msgs[0].role).toBe('system')
    expect(msgs[0].blocks).toEqual([{ type: 'system', label: '权限请求超时' }])
    expect(msgs[0].text).toBe('[权限请求超时]')
  })

  it('is excluded from sync payloads (backend rows are authoritative for system rows)', () => {
    useChatStore.getState().hydrate('s1', [], null)
    useChatStore.getState().pushSystemEvent('s1', '权限请求超时')
    const msgs = useChatStore.getState().states['s1'].messages
    expect(messagesToSyncPayload(msgs)).toEqual([])
  })

  it('carries structured detail when present (permission-timeout "what you missed")', () => {
    useChatStore.getState().hydrate('s1', [], null)
    useChatStore.getState().pushSystemEvent('s1', 'system.permTimeout.abort', {
      minutes: 30,
      tool: 'Bash',
      kind: 'execute',
      content: 'git push origin main',
      content_omitted: 12,
      options: ['允许一次', '总是允许', '拒绝'],
    })
    const msgs = useChatStore.getState().states['s1'].messages
    expect(msgs[0].blocks).toEqual([
      {
        type: 'system',
        label: 'system.permTimeout.abort',
        detail: {
          minutes: 30,
          tool: 'Bash',
          kind: 'execute',
          content: 'git push origin main',
          content_omitted: 12,
          options: ['允许一次', '总是允许', '拒绝'],
        },
      },
    ])
  })
})

// 定稿读数的落定：`prompt_done` 载荷（后端结算的工作 / 等审批 / 工具 / 速率）经
// markDone 写进被定稿消息；缺省值不得覆盖消息已有字段、更不得造 0。
// 计时与估算算法本身已在后端（2026-10-15 迁后端，见 work-time 计划 E23——本地
// turnClock 已删除），这里守住的是「读数字段随消息走」这条前端职责；
// 口径回归见 `src/acp/turn_accumulator.rs` 的「速率与工具记账」测试区。
describe('markDone 落定读数（后端结算载荷）', () => {
  const streamingMsg = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
    id: 'a',
    role: 'assistant',
    text: '',
    blocks: [],
    createdAt: 0,
    streaming: true,
    ...overrides,
  })

  beforeEach(() => {
    useChatStore.setState({ states: {} })
  })

  it('timing 五项读数写入定稿消息并落下 dbId', () => {
    useChatStore.getState().hydrate('s1', [streamingMsg()], null)
    useChatStore
      .getState()
      .markDone(
        's1',
        { workMs: 5_000, waitMs: 800, toolMs: 1_500, tps: 42.5, ttftMs: 850, finishedAt: '2026-10-16T08:00:00+00:00' },
        'row-1',
      )
    const m = useChatStore.getState().states['s1'].messages[0]
    expect(m.streaming).toBe(false)
    expect(m.durationMs).toBe(5_000)
    expect(m.waitMs).toBe(800)
    expect(m.toolMs).toBe(1_500)
    expect(m.tps).toBe(42.5)
    expect(m.ttftMs).toBe(850)
    expect(m.finishedAt).toBe('2026-10-16T08:00:00+00:00')
    expect(m.dbId).toBe('row-1')
  })

  it('同一 turn 的多条 streaming 消息：读数只落到最后一条', () => {
    // 一个 turn 会被 system 通知 / 工具卡切成多条 streaming 消息，它们共同对应
    // 后端同一行（turn 回写也按 turn 合并）。结算读数逐条写入会让
    // 「结束于 … · 工具 … · … tok/s」在多条气泡底部重复（2026-10-18 用户报告）。
    useChatStore.getState().hydrate('s1', [
      streamingMsg({ id: 'a1', text: 'first' }),
      streamingMsg({ id: 'a2', text: 'second' }),
    ], null)
    useChatStore
      .getState()
      .markDone(
        's1',
        { workMs: 5_000, waitMs: 800, toolMs: 1_500, tps: 42.5, finishedAt: '2026-10-16T08:00:00+00:00' },
        'row-1',
      )
    const [first, last] = useChatStore.getState().states['s1'].messages
    expect(first.streaming).toBe(false)
    expect(last.streaming).toBe(false)
    expect(first.durationMs).toBeUndefined()
    expect(first.waitMs).toBeUndefined()
    expect(first.toolMs).toBeUndefined()
    expect(first.tps).toBeUndefined()
    expect(first.finishedAt).toBeUndefined()
    expect(last.durationMs).toBe(5_000)
    expect(last.waitMs).toBe(800)
    expect(last.toolMs).toBe(1_500)
    expect(last.tps).toBe(42.5)
    expect(last.finishedAt).toBe('2026-10-16T08:00:00+00:00')
  })

  it('timing 缺省（turn_state(false) 兜底路径）不覆盖消息已有读数', () => {
    useChatStore
      .getState()
      .hydrate(
        's1',
        [streamingMsg({ durationMs: 3_000, toolMs: 900, tps: 55.5, finishedAt: '2026-10-16T08:00:00+00:00' })],
        null,
      )
    useChatStore.getState().markDone('s1')
    const m = useChatStore.getState().states['s1'].messages[0]
    expect(m.durationMs).toBe(3_000)
    expect(m.toolMs).toBe(900)
    expect(m.tps).toBe(55.5)
    expect(m.finishedAt).toBe('2026-10-16T08:00:00+00:00')
  })

  it('toolMs/tps 缺失（跟踪失效 / 无可测窗口）不覆盖、也不造 0', () => {
    useChatStore.getState().hydrate('s1', [streamingMsg()], null)
    useChatStore.getState().markDone('s1', { workMs: 1_000, waitMs: 0 })
    const m = useChatStore.getState().states['s1'].messages[0]
    expect(m.durationMs).toBe(1_000)
    expect(m.toolMs).toBeUndefined()
    expect(m.tps).toBeUndefined()
    expect(m.finishedAt).toBeUndefined()
  })

  it('有定稿载荷但 ttftMs 为 null/缺省（本轮无非空文本输出）清为 null；无 timing 保留原值', () => {
    useChatStore.getState().hydrate('s1', [streamingMsg({ ttftMs: 640 })], null)
    useChatStore.getState().markDone('s1', { workMs: 1_000, waitMs: 0, ttftMs: null })
    expect(useChatStore.getState().states['s1'].messages[0].ttftMs).toBeNull()

    useChatStore.getState().hydrate('s2', [streamingMsg({ ttftMs: 640 })], null)
    useChatStore.getState().markDone('s2')
    expect(useChatStore.getState().states['s2'].messages[0].ttftMs).toBe(640)
  })

  it('finishedAt 为 null（旧后端不下发 / 帧字段缺省）不覆盖、也不造空串', () => {
    useChatStore.getState().hydrate('s1', [streamingMsg()], null)
    useChatStore
      .getState()
      .markDone('s1', { workMs: 1_000, waitMs: 0, finishedAt: null })
    const m = useChatStore.getState().states['s1'].messages[0]
    expect(m.finishedAt).toBeUndefined()
  })
})

// 流式 prose 合并策略：修复「同一次 agent 思考被切成多个 ◆ thinking 折叠块」。
//
// 实测 codebuddy（ACP 实现之一）把同一 turn 的 reasoning（agent_thought_chunk）与
// message（agent_message_chunk）两条逻辑流按 token 粒度交错下发，且两条流共用同一
// messageId。旧策略「只与紧邻块合并」会把一段连续思考切成成百上千个 thinking 块
// （tps 越高交错越密，故用户观察「高输出速度时更明显」）。
//
// 新策略：同一 prose 区域（连续 text/thought 块）内按类型累积；tool_call/plan 等
// 结构化块终止区域，工具前后的推理各自成块（保留「想→做→想」的转录顺序）。
describe('流式 prose 块合并（thought 分段修复）', () => {
  const T = (text: string): SessionUpdateAction => ({ kind: 'appendThought', text })
  const M = (text: string): SessionUpdateAction => ({ kind: 'appendText', text })
  const TOOL = (id: string): SessionUpdateAction => ({ kind: 'upsertTool', toolCallId: id })

  const asTypes = (blocks: ContentBlock[]) => blocks.map((b) => b.type)
  const textAt = (blocks: ContentBlock[], i: number) => (blocks[i] as { text: string }).text

  const replayBlocks = (actions: SessionUpdateAction[]): ContentBlock[] =>
    buildReplayMessages(actions).flatMap((m) => m.blocks)

  const liveState = (actions: SessionUpdateAction[]) => {
    useChatStore.setState({ states: {} })
    useChatStore.getState().applyReplayBatch('s1', actions)
    return useChatStore.getState().states['s1']
  }

  beforeEach(() => {
    useChatStore.setState({ states: {} })
  })

  it('thought,thought → 单块累积', () => {
    const blocks = replayBlocks([T('思考'), T('续写')])
    expect(asTypes(blocks)).toEqual(['thought'])
    expect(textAt(blocks, 0)).toBe('思考续写')
  })

  it('thought,空 text,thought → 空块不落地，仍是单块（假设 A/D）', () => {
    const blocks = replayBlocks([T('思考'), M(''), T('续写')])
    expect(asTypes(blocks)).toEqual(['thought'])
    expect(textAt(blocks, 0)).toBe('思考续写')
  })

  it('thought,纯空白 text,thought → 空白块被丢弃，不切断思考', () => {
    const blocks = replayBlocks([T('思考'), M(' '), M('\n'), T('续写')])
    expect(asTypes(blocks)).toEqual(['thought'])
    expect(textAt(blocks, 0)).toBe('思考续写')
  })

  it('thought,text,thought（无工具分隔）→ 合并为 1 思考 + 1 正文，而非 2 个思考块', () => {
    const blocks = replayBlocks([T('思考一'), M('中间正文'), T('思考二')])
    expect(asTypes(blocks)).toEqual(['thought', 'text'])
    expect(textAt(blocks, 0)).toBe('思考一思考二')
    expect(textAt(blocks, 1)).toBe('中间正文')
  })

  it('回归：token 粒度交错的 reasoning/正文流只产出一个 thinking 块', () => {
    // 复刻实测帧序列：thought 与 message 片段逐词交替（同一 prose 区域，无工具）
    const actions: SessionUpdateAction[] = [
      T('I now have '), M('现在读取'), T('all the info'), M('关键区域的'),
      T(' needed. Let me'), M('实现细节：'), T(' also check the'), M(' Sidebar 的'),
      T(' precedent'), M(' releaseSessionNow'),
    ]
    const blocks = replayBlocks(actions)
    expect(asTypes(blocks)).toEqual(['thought', 'text'])
    expect(textAt(blocks, 0)).toBe('I now have all the info needed. Let me also check the precedent')
    expect(textAt(blocks, 1)).toBe('现在读取关键区域的实现细节： Sidebar 的 releaseSessionNow')
  })

  it('thought,tool,thought → 工具分隔的两个推理段各自成块（区域不跨工具合并）', () => {
    const blocks = replayBlocks([T('想一'), TOOL('t1'), T('想二')])
    expect(asTypes(blocks)).toEqual(['thought', 'tool_call', 'thought'])
    expect(textAt(blocks, 0)).toBe('想一')
    expect(textAt(blocks, 2)).toBe('想二')
  })

  it('工具前后各成一段：顺序与块数都稳定', () => {
    const blocks = replayBlocks([
      T('a'), M('x'), TOOL('t1'),
      T('b'), M('y'), TOOL('t2'),
    ])
    expect(asTypes(blocks)).toEqual([
      'thought', 'text', 'tool_call',
      'thought', 'text', 'tool_call',
    ])
    expect(textAt(blocks, 0)).toBe('a')
    expect(textAt(blocks, 3)).toBe('b')
  })

  it('live 分帧提交与一次性 replay 结果一致（rAF 批边界不影响合并）', () => {
    const actions = [T('一'), M('x'), T('二'), M('y'), T('三')]
    const expected = replayBlocks(actions)
    useChatStore.setState({ states: {} })
    // 模拟每 rAF 一批，分批提交
    useChatStore.getState().applyReplayBatch('s1', actions.slice(0, 2))
    useChatStore.getState().applyReplayBatch('s1', actions.slice(2, 3))
    useChatStore.getState().applyReplayBatch('s1', actions.slice(3))
    const live = useChatStore.getState().states['s1'].messages.flatMap((m) => m.blocks)
    expect(live).toEqual(expected)
    expect(asTypes(live)).toEqual(['thought', 'text'])
  })

  it('appendChunk / appendThought 单块 action 走同一合并策略', () => {
    useChatStore.getState().appendThought('s1', 'a')
    useChatStore.getState().appendChunk('s1', 'x')
    useChatStore.getState().appendThought('s1', 'b')
    const msg = useChatStore.getState().states['s1'].messages[0]
    expect(msg.blocks.map((b) => b.type)).toEqual(['thought', 'text'])
    // 思考不进正文累加器，只累积思考块
    expect(msg.text).toBe('x')
    expect((msg.blocks[0] as { text: string }).text).toBe('ab')
  })

  it('空 / 纯空白 chunk 不新建消息、不产空块', () => {
    const s = useChatStore.getState()
    s.appendChunk('s1', '')
    s.appendChunk('s1', '   \n')
    s.appendThought('s1', '')
    expect(useChatStore.getState().states['s1']).toBeUndefined()
  })

  it('正文累加器 message.text 仍只累积 text chunk', () => {
    const st = liveState([T('t1'), M('a'), T('t2'), M('b')])
    const msg = st.messages[0]
    expect(msg.text).toBe('ab')
    expect(msg.blocks.map((b) => b.type)).toEqual(['thought', 'text'])
    expect((msg.blocks[0] as { text: string }).text).toBe('t1t2')
    expect((msg.blocks[1] as { text: string }).text).toBe('ab')
  })

  it('mid-turn SYSTEM 告知内联到尾部 assistant，顺序插在 prose 之间', () => {
    const blocks = replayBlocks([
      M('before'),
      { kind: 'appendSystemBlock', label: 'test.notice', noticeId: 'n1' },
      M('after'),
    ])
    expect(asTypes(blocks)).toEqual(['text', 'system', 'text'])
    expect(textAt(blocks, 0)).toBe('before')
    expect((blocks[1] as { noticeId?: string }).noticeId).toBe('n1')
    expect(textAt(blocks, 2)).toBe('after')
  })

  it('mid-turn SYSTEM 告知无 assistant 尾部时新建 assistant（不落独立 system 消息）', () => {
    const msgs = buildReplayMessages([
      { kind: 'appendSystemBlock', label: 'test.notice', noticeId: 'n1' },
    ])
    expect(msgs).toHaveLength(1)
    expect(msgs[0].role).toBe('assistant')
    expect(msgs[0].blocks).toEqual([
      { type: 'system', label: 'test.notice', noticeId: 'n1' },
    ])
  })

  it('同一 noticeId 的重复告知帧不重复插块', () => {
    const blocks = replayBlocks([
      M('a'),
      { kind: 'appendSystemBlock', label: 'test.notice', noticeId: 'n1' },
      { kind: 'appendSystemBlock', label: 'test.notice', noticeId: 'n1' },
    ])
    expect(asTypes(blocks)).toEqual(['text', 'system'])
  })
})

// 迟到帧收敛（settled 模式）：终态帧（prompt_done/prompt_error）之后到达的
// session_update 不得铸出 streaming 气泡。后端「内容帧」与「turn 终态帧」走两条
// 无顺序保证的广播链路，乱序是结构性的——oh-my-pi /compact 只推一帧正文，终态帧
// 先到即触发该缺陷：气泡永久停留在「工作中」实时计时，且再无任何后续帧能收尾。
describe('迟到帧收敛（settled 模式）', () => {
  const M = (text: string): SessionUpdateAction => ({ kind: 'appendText', text })
  const TOOL = (id: string, status?: string): SessionUpdateAction => ({
    kind: 'upsertTool',
    toolCallId: id,
    status,
  })

  beforeEach(() => {
    useChatStore.setState({ states: {} })
  })

  it('无活跃 turn + 尾部是 user 消息：迟到 chunk 落为新消息但 streaming=false', () => {
    const s = useChatStore.getState()
    s.addUserMessage('s1', '/compact')
    // sending=false（终态已到，未再 beginPrompt）：迟到正文按已定稿落地
    s.applyReplayBatch('s1', [M('Compaction complete.')])
    const msgs = useChatStore.getState().states['s1'].messages
    expect(msgs).toHaveLength(2)
    expect(msgs[1].role).toBe('assistant')
    expect(msgs[1].streaming).toBe(false)
    expect(msgs[1].text).toBe('Compaction complete.')
  })

  it('无活跃 turn + 尾部是已定稿 assistant：迟到 chunk 合并进该消息而非新气泡', () => {
    const s = useChatStore.getState()
    s.beginPrompt('s1')
    s.addUserMessage('s1', 'hi')
    s.applyReplayBatch('s1', [M('正文一')])
    s.markDone('s1')
    expect(useChatStore.getState().states['s1'].messages.at(-1)?.streaming).toBe(false)
    s.applyReplayBatch('s1', [M('正文二')])
    const msgs = useChatStore.getState().states['s1'].messages
    expect(msgs).toHaveLength(2)
    expect(msgs[1].text).toBe('正文一正文二')
    expect(msgs[1].streaming).toBe(false)
  })

  it('sending=true（活跃 turn）维持流式语义：新消息 streaming=true', () => {
    const s = useChatStore.getState()
    s.addUserMessage('s1', 'hi')
    s.beginPrompt('s1')
    s.applyReplayBatch('s1', [M('流式中')])
    expect(useChatStore.getState().states['s1'].messages.at(-1)?.streaming).toBe(true)
  })

  it('迟到 tool 帧同样不铸 streaming 气泡；完成态更新合并回同一消息', () => {
    const s = useChatStore.getState()
    s.addUserMessage('s1', 'go')
    s.applyReplayBatch('s1', [TOOL('t1', 'in_progress')])
    const first = useChatStore.getState().states['s1'].messages.at(-1)
    expect(first?.streaming).toBe(false)
    expect(first?.blocks.map((b) => b.type)).toEqual(['tool_call'])
    s.applyReplayBatch('s1', [TOOL('t1', 'completed')])
    const msgs = useChatStore.getState().states['s1'].messages
    expect(msgs).toHaveLength(2)
    expect(msgs[1].streaming).toBe(false)
    expect((msgs[1].blocks[0] as { status?: string }).status).toBe('completed')
  })
})

// 已结束会话的配置快照：hydrate 注入最后已知 configOptions 并置灰只读；
// 任一 live/replay 配置帧（applyReplayBatch → applyTopLevelActions）解除只读。
describe('config snapshot (ended-session readonly toolbar)', () => {
  const MODEL_OPTION: ConfigOption = {
    id: 'model',
    name: 'Model',
    category: 'model',
    currentValue: 'm1',
    options: [
      { value: 'm1', name: 'm1' },
      { value: 'm2', name: 'm2' },
    ],
  }

  beforeEach(() => {
    useChatStore.setState({ states: {} })
  })

  it('setConfigSnapshot(true) stores options and marks readonly', () => {
    useChatStore.getState().setConfigSnapshot('s1', [MODEL_OPTION], true)
    const st = useChatStore.getState().states['s1']
    expect(st.configOptions).toEqual([MODEL_OPTION])
    expect(st.configReadOnly).toBe(true)
  })

  it('setConfigSnapshot(false) injects values without readonly (live-session refresh)', () => {
    useChatStore.getState().setConfigSnapshot('s1', [MODEL_OPTION], false)
    const st = useChatStore.getState().states['s1']
    expect(st.configOptions).toEqual([MODEL_OPTION])
    expect(st.configReadOnly).toBe(false)
  })

  it('live config frame via applyReplayBatch overwrites snapshot and clears readonly', () => {
    useChatStore.getState().setConfigSnapshot('s1', [MODEL_OPTION], true)
    const updated: ConfigOption = { ...MODEL_OPTION, currentValue: 'm2' }
    useChatStore
      .getState()
      .applyReplayBatch('s1', [{ kind: 'setConfigOptions', options: [updated] }])
    const st = useChatStore.getState().states['s1']
    expect(st.configOptions).toEqual([updated])
    expect(st.configReadOnly).toBe(false)
  })
})
