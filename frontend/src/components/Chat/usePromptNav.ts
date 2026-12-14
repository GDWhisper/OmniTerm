import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import type { ChatMessage } from '../../stores/chatStore'

/**
 * 提问导航的共用数据层：从当前已加载窗口派生「已送达用户消息」书签，并在
 * 滚动时维护「当前阅读位置」对应的 active id。
 *
 * 桌面右侧书签栏与移动端侧边把手/展开列表共用本 hook——两套形态只在渲染层
 * 分叉，过滤、预览、上限、active 判定与滚动监听都只有这一份。
 */

/**
 * 书签上限：只列**最近 50 条**已加载的用户消息。
 *
 * 上限针对「渲染出来的按钮数」而不是消息窗口本身：消息窗口由分页控制，
 * 但用户持续上拉仍可把已加载量推到很大；书签栏若按消息数无界渲染，
 * 每次滚动都要测量一遍全部书签（§P1 无界累积红线）。超出时由调用方在
 * 栏头 / 列表底部显式标注「更早的提问请用搜索」，不静默截断。
 */
export const MAX_PROMPT_NAV_ITEMS = 50

/** 预览最多保留的可读字符数（含省略号）；超长正文不整段带进 aria-label / DOM。 */
export const MAX_PROMPT_PREVIEW_CHARS = 200

/**
 * 压平空白前只扫头部：2 行预览不需要全文，也避免流式期间对 1MiB 级正文
 * 反复跑正则（每帧 messages 变化都会重算 derived）。
 */
const PREVIEW_SCAN_CHARS = 512

/** 判定「当前提问」的视线位置：消息区顶部往下 35% 处。 */
const ACTIVE_LINE_RATIO = 0.35

/** 按 UTF-16 code unit 截断，但不把代理对（emoji / 扩展 B）切成孤立半字符。 */
function sliceCodeUnits(text: string, max: number): string {
  if (text.length <= max) return text
  const code = text.charCodeAt(max - 1)
  const splitsPair = code >= 0xd800 && code <= 0xdbff
  return text.slice(0, splitsPair ? max - 1 : max)
}

/** 正文压平成单行预览，并按 code point 做字符上限（末尾 `…` 明示被截断）。 */
function promptPreview(message: ChatMessage, attachmentLabel: string): string {
  const flat = sliceCodeUnits(message.text, PREVIEW_SCAN_CHARS)
    .replace(/\s+/g, ' ')
    .trim()
  if (!flat) return attachmentLabel
  const chars = Array.from(flat)
  if (chars.length <= MAX_PROMPT_PREVIEW_CHARS) return flat
  return `${chars.slice(0, MAX_PROMPT_PREVIEW_CHARS - 1).join('').trimEnd()}…`
}

export interface PromptNavItem {
  id: string
  /** 当前书签列表内的序号（1 起）。超过上限时只覆盖最近 50 条。 */
  index: number
  /** 单行化后的正文预览；纯附件消息为 `[附件]`（由调用方传 i18n 文案）。 */
  preview: string
  createdAt: number
}

interface UsePromptNavOptions {
  messages: ChatMessage[]
  scrollRef: RefObject<HTMLDivElement | null>
  enabled: boolean
  attachmentLabel: string
}

interface UsePromptNavResult {
  items: PromptNavItem[]
  activeId: string | null
  /** 被 50 条上限挡在书签之外的更早用户消息数。 */
  hiddenCount: number
  /** 立即重算 active（跳转后调用；滚动事件异步到达前的即时回执）。 */
  measure: () => void
}

export function usePromptNav({
  messages,
  scrollRef,
  enabled,
  attachmentLabel,
}: UsePromptNavOptions): UsePromptNavResult {
  const derived = useMemo(() => {
    // card / off 形态不需要书签：跳过过滤与预览压平（流式期间 messages 每帧变化）。
    if (!enabled) return { items: [] as PromptNavItem[], hiddenCount: 0 }
    const delivered = messages.filter((m) => m.role === 'user' && !m.undelivered)
    const start = Math.max(0, delivered.length - MAX_PROMPT_NAV_ITEMS)
    const shown = delivered.slice(start)
    return {
      items: shown.map((message, i) => ({
        id: message.id,
        index: i + 1,
        preview: promptPreview(message, attachmentLabel),
        createdAt: message.createdAt,
      })),
      hiddenCount: start,
    }
  }, [enabled, messages, attachmentLabel])

  const [activeId, setActiveId] = useState<string | null>(null)
  const itemsRef = useRef<PromptNavItem[]>(derived.items)
  const rafRef = useRef<number | null>(null)

  useLayoutEffect(() => {
    itemsRef.current = derived.items
  }, [derived.items])

  const measure = useCallback(() => {
    const el = scrollRef.current
    const items = itemsRef.current
    if (!el || !enabled || items.length === 0) {
      setActiveId((prev) => (prev === null ? prev : null))
      return
    }

    // 一律用物理坐标比较（CSS zoom 下 clientHeight 是布局值、rect 是物理值，
    // 混用会让视线在非 100% 缩放下偏移）。子节点的 rect.top 也是物理坐标。
    const containerRect = el.getBoundingClientRect()
    // 视线略低于顶缘：用户正在读某条回复时，上方的提问才算「当前」。
    const line = containerRect.top + containerRect.height * ACTIVE_LINE_RATIO
    let next: string | null = null
    for (const item of items) {
      const row = el.querySelector<HTMLElement>(`[data-chat-msg-id="${item.id}"]`)
      if (!row) continue
      if (row.getBoundingClientRect().top <= line) next = item.id
      else break // 消息按时间顺序渲染，后续用户消息只会更靠下
    }
    // 还没滚到第一条提问（或视口内没有可测量的行）时，指向第一条，
    // 避免列表里一个高亮都没有。
    if (next === null) next = items[0].id
    setActiveId((prev) => (prev === next ? prev : next))
  }, [enabled, scrollRef])

  const scheduleMeasure = useCallback(() => {
    if (rafRef.current !== null) return
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null
      measure()
    })
  }, [measure])

  // 首次启用（或切回书签栏）时在绘制前落定 active，避免第一帧没有高亮。
  useLayoutEffect(() => {
    if (!enabled) {
      setActiveId(null)
      return
    }
    measure()
  }, [enabled, measure])

  // 消息变化（流式 / 分页）与滚动都走 rAF 节流：流式帧每帧都会换 messages
  // 数组，逐帧同步测量 50 个气泡没有必要。
  useEffect(() => {
    if (enabled) scheduleMeasure()
  }, [enabled, derived.items, scheduleMeasure])

  useEffect(() => {
    const el = scrollRef.current
    if (!el || !enabled) return
    el.addEventListener('scroll', scheduleMeasure, { passive: true })
    const ro = new ResizeObserver(scheduleMeasure)
    ro.observe(el)
    return () => {
      el.removeEventListener('scroll', scheduleMeasure)
      ro.disconnect()
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    }
  }, [enabled, scrollRef, scheduleMeasure])

  return {
    items: derived.items,
    activeId,
    hiddenCount: derived.hiddenCount,
    measure,
  }
}
