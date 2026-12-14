/**
 * ACP 聊天「提问导航」形态的单一真源。
 *
 * 三种形态互斥（设置 → 会话 → 提问导航）：
 * - `rail`：右侧提问书签栏（桌面）/ 18px 侧边把手 + 展开列表（移动端）——当前默认；
 * - `card`：旧的「上次输入」顶部悬浮卡片，只服务最近一次已送达的用户输入；
 * - `off`：两者都不渲染。
 *
 * 旧版本只有布尔开关 `omniterm_last_prompt_card`。迁移口径：
 * - 已有新键 → 以新键为准；
 * - 旧键 `'false'` → `off`（尊重用户显式关闭）；
 * - 旧键 `'true'` / 无存档 → `rail`（新默认，用户仍可在设置里切回 `card`）。
 *
 * 消费方：`stores/appStore.ts`（状态与持久化）、`components/Settings/Settings.tsx`
 * （三按钮选择行）、`components/Chat/ChatView.tsx`（按模式分支渲染）。
 * 新增形态 = 本文件联合类型 + `PROMPT_NAV_MODES` + 两份 translation.json；
 * 不要在组件里各写一份字符串白名单。
 */

export type PromptNavMode = 'rail' | 'card' | 'off'

export interface PromptNavOption {
  id: PromptNavMode
  labelKey: string
}

/** 选项数组，顺序即设置面板展示顺序（默认书签栏排最前）。 */
export const PROMPT_NAV_MODES: readonly PromptNavOption[] = [
  { id: 'rail', labelKey: 'settings.promptNavRail' },
  { id: 'card', labelKey: 'settings.promptNavCard' },
  { id: 'off', labelKey: 'settings.promptNavOff' },
]

/** 新默认形态：书签栏（2026-12-14 起）。 */
export const DEFAULT_PROMPT_NAV_MODE: PromptNavMode = 'rail'

export const PROMPT_NAV_STORAGE_KEY = 'omniterm_prompt_nav_mode'
export const LEGACY_LAST_PROMPT_CARD_STORAGE_KEY = 'omniterm_last_prompt_card'

/** 严格白名单：存档值损坏时回落 null，绝不把脏值当形态提交。 */
export function parsePromptNavMode(raw: string | null): PromptNavMode | null {
  return raw === 'rail' || raw === 'card' || raw === 'off' ? raw : null
}

/** 只依赖最小 Web Storage 表面，测试可传内存实现。 */
export interface PromptNavStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** localStorage 在隐私模式 / 配额耗尽时可能直接抛异常；读取失败当作无记录。 */
function readItem(storage: PromptNavStorage, key: string): string | null {
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

/**
 * 读取形态并完成旧键迁移。缺省 / 损坏值回落默认（书签栏）。
 * 迁移会把结果写回新键并删除旧键，避免下一次读取继续走旧分支；写入失败
 * （隐私模式 / 配额）只放弃迁移，不阻止应用启动，下次读取会重试。
 */
export function loadPromptNavMode(storage: PromptNavStorage = localStorage): PromptNavMode {
  const current = parsePromptNavMode(readItem(storage, PROMPT_NAV_STORAGE_KEY))
  if (current) return current

  const legacy = readItem(storage, LEGACY_LAST_PROMPT_CARD_STORAGE_KEY)
  const mode: PromptNavMode = legacy === 'false' ? 'off' : DEFAULT_PROMPT_NAV_MODE
  try {
    storage.setItem(PROMPT_NAV_STORAGE_KEY, mode)
    if (legacy !== null) storage.removeItem(LEGACY_LAST_PROMPT_CARD_STORAGE_KEY)
  } catch {
    // 迁移失败不影响本次返回；下次启动会重新尝试。
  }
  return mode
}

/** 写入形态；旧键一并清理（新键存在后旧键已无读取方）。
 *  写入失败静默忽略：本次会话内 zustand 状态已生效，只是不持久化。 */
export function persistPromptNavMode(
  mode: PromptNavMode,
  storage: PromptNavStorage = localStorage,
): void {
  try {
    storage.setItem(PROMPT_NAV_STORAGE_KEY, mode)
    storage.removeItem(LEGACY_LAST_PROMPT_CARD_STORAGE_KEY)
  } catch {
    // 隐私模式 / 配额拒绝：不把存储异常抛给设置面板的点击处理。
  }
}
