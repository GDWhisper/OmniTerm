import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  postSyncPayload,
  splitSyncPayload,
  MAX_SYNC_REQUEST_BYTES,
  SYNC_BATCH_TARGET_BYTES,
  MAX_SYNC_EXCLUDE_IDS,
} from './syncMessages'
import type { SyncMessagePayload } from '../stores/chatStore'

const entry = (text: string, id?: string): SyncMessagePayload => ({
  ...(id ? { id } : null),
  role: 'user',
  text,
})

describe('syncMessages — bounded batching and failure visibility', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('sends a single small payload unchanged and reports success', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal('fetch', fetchMock)
    const payload = [entry('hello')]
    await expect(postSyncPayload('s1', payload)).resolves.toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({ messages: payload })
  })

  it('returns false on non-2xx instead of swallowing the failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 413 }),
    )
    await expect(postSyncPayload('s1', [entry('hello')])).resolves.toBe(false)
  })

  it('returns false on network failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    await expect(postSyncPayload('s1', [entry('hello')])).resolves.toBe(false)
  })

  it('rejects a single entry that exceeds the request hard limit without calling fetch', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal('fetch', fetchMock)
    const huge = entry('A'.repeat(MAX_SYNC_REQUEST_BYTES + 1))
    await expect(postSyncPayload('s1', [huge])).resolves.toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('splits over-budget payloads into sequential bounded batches with exclude_ids', async () => {
    // 每条约 700KB；两条一批（<2MiB），四条目 → 两批。
    const bigText = 'A'.repeat(700_000)
    const payload = [entry(bigText), entry(bigText), entry(bigText), entry(bigText)]
    const batches = splitSyncPayload(payload)
    expect(batches.length).toBeGreaterThanOrEqual(2)
    for (const batch of batches) {
      expect(batch.length).toBeGreaterThan(0)
      expect(batch).not.toBe(payload)
    }
    expect(entry(bigText).text.length).toBeGreaterThan(0)
    expect(SYNC_BATCH_TARGET_BYTES).toBeLessThan(MAX_SYNC_REQUEST_BYTES)

    let releaseFirst: (() => void) | null = null
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const fetchMock = vi.fn()
      .mockImplementationOnce(async () => {
        await firstGate
        return { ok: true, status: 200, json: async () => ({ consumed_ids: ['row-a'] }) }
      })
      .mockResolvedValueOnce({ ok: true, status: 200 })
    vi.stubGlobal('fetch', fetchMock)

    const promise = postSyncPayload('s1', payload)
    // 第一批发出后必须等它返回才发下一批（排除 id 依赖前批响应）。
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0][1].body))
    expect(firstBody).not.toHaveProperty('exclude_ids')
    expect(firstBody.messages.length).toBe(batches[0].length)

    releaseFirst!()
    await expect(promise).resolves.toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(batches.length)
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1][1].body))
    expect(secondBody.exclude_ids).toEqual(['row-a'])
    expect(secondBody.messages.length).toBe(batches[1].length)
  })

  it('fails instead of continuing when an intermediate batch response lacks consumed_ids', async () => {
    const bigText = 'A'.repeat(700_000)
    const payload = [entry(bigText), entry(bigText), entry(bigText), entry(bigText)]
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) })
    vi.stubGlobal('fetch', fetchMock)
    await expect(postSyncPayload('s1', payload)).resolves.toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('fails when an intermediate batch response body is not valid JSON', async () => {
    const bigText = 'A'.repeat(700_000)
    const payload = [entry(bigText), entry(bigText), entry(bigText), entry(bigText)]
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('unexpected end of JSON input')
      },
    })
    vi.stubGlobal('fetch', fetchMock)
    await expect(postSyncPayload('s1', payload)).resolves.toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('aborts when exclude_ids would exceed the explicit bound', async () => {
    const bigText = 'A'.repeat(700_000)
    const payload = [entry(bigText), entry(bigText), entry(bigText), entry(bigText)]
    const tooManyIds = Array.from(
      { length: MAX_SYNC_EXCLUDE_IDS + 1 },
      (_, i) => `row-${i}`,
    )
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ consumed_ids: tooManyIds }),
    })
    vi.stubGlobal('fetch', fetchMock)
    await expect(postSyncPayload('s1', payload)).resolves.toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
