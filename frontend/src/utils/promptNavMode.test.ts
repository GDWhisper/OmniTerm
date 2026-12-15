import { describe, it, expect } from 'vitest'
import {
  DEFAULT_PROMPT_NAV_MODE,
  LEGACY_LAST_PROMPT_CARD_STORAGE_KEY,
  PROMPT_NAV_STORAGE_KEY,
  loadPromptNavMode,
  parsePromptNavMode,
  persistPromptNavMode,
  type PromptNavStorage,
} from './promptNavMode'

function memoryStorage(init: Record<string, string> = {}): PromptNavStorage & {
  snapshot: () => Record<string, string>
} {
  const map = new Map(Object.entries(init))
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
    snapshot: () => Object.fromEntries(map),
  }
}

describe('promptNavMode', () => {
  it('parses only the three known modes', () => {
    expect(parsePromptNavMode('rail')).toBe('rail')
    expect(parsePromptNavMode('card')).toBe('card')
    expect(parsePromptNavMode('off')).toBe('off')
    expect(parsePromptNavMode('')).toBeNull()
    expect(parsePromptNavMode('true')).toBeNull()
    expect(parsePromptNavMode(null)).toBeNull()
  })

  it('defaults to the rail when nothing is stored and persists the default', () => {
    const storage = memoryStorage()
    expect(loadPromptNavMode(storage)).toBe(DEFAULT_PROMPT_NAV_MODE)
    expect(storage.snapshot()).toEqual({ [PROMPT_NAV_STORAGE_KEY]: 'rail' })
  })

  it('migrates the old "on" preference to the rail', () => {
    const storage = memoryStorage({ [LEGACY_LAST_PROMPT_CARD_STORAGE_KEY]: 'true' })
    expect(loadPromptNavMode(storage)).toBe('rail')
    expect(storage.snapshot()).toEqual({ [PROMPT_NAV_STORAGE_KEY]: 'rail' })
  })

  it('migrates the old "off" preference to off', () => {
    const storage = memoryStorage({ [LEGACY_LAST_PROMPT_CARD_STORAGE_KEY]: 'false' })
    expect(loadPromptNavMode(storage)).toBe('off')
    expect(storage.snapshot()).toEqual({ [PROMPT_NAV_STORAGE_KEY]: 'off' })
  })

  it('prefers the new key over the legacy key', () => {
    const storage = memoryStorage({
      [PROMPT_NAV_STORAGE_KEY]: 'card',
      [LEGACY_LAST_PROMPT_CARD_STORAGE_KEY]: 'false',
    })
    expect(loadPromptNavMode(storage)).toBe('card')
    // 新键有效时不做迁移，保留旧键（persist 时才清理）。
    expect(storage.snapshot()).toEqual({
      [PROMPT_NAV_STORAGE_KEY]: 'card',
      [LEGACY_LAST_PROMPT_CARD_STORAGE_KEY]: 'false',
    })
  })

  it('self-heals an invalid new value to the default', () => {
    const storage = memoryStorage({ [PROMPT_NAV_STORAGE_KEY]: 'bogus' })
    expect(loadPromptNavMode(storage)).toBe('rail')
    expect(storage.snapshot()).toEqual({ [PROMPT_NAV_STORAGE_KEY]: 'rail' })
  })

  it('persists the selected mode and removes the legacy key', () => {
    const storage = memoryStorage({ [LEGACY_LAST_PROMPT_CARD_STORAGE_KEY]: 'true' })
    persistPromptNavMode('off', storage)
    expect(storage.snapshot()).toEqual({ [PROMPT_NAV_STORAGE_KEY]: 'off' })
  })

  it('falls back to the default when storage reads throw', () => {
    const storage: PromptNavStorage = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
      removeItem: () => {},
    }
    expect(loadPromptNavMode(storage)).toBe(DEFAULT_PROMPT_NAV_MODE)
  })

  it('still returns the migrated mode when storage writes throw', () => {
    const storage: PromptNavStorage = {
      getItem: (key) => (key === LEGACY_LAST_PROMPT_CARD_STORAGE_KEY ? 'false' : null),
      setItem: () => {
        throw new Error('quota exceeded')
      },
      removeItem: () => {},
    }
    expect(loadPromptNavMode(storage)).toBe('off')
  })

  it('does not throw when persisting is rejected', () => {
    const storage: PromptNavStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('denied')
      },
      removeItem: () => {
        throw new Error('denied')
      },
    }
    expect(() => persistPromptNavMode('card', storage)).not.toThrow()
  })
})
