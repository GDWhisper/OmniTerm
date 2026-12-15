import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { OverlayScroll } from '../Common/OverlayScroll'
import { formatHoverTime } from '../../utils/formatTime'
import { renderScale } from '../../utils/floatAnchor'
import { MAX_PROMPT_NAV_ITEMS, type PromptNavItem } from './usePromptNav'

/** 桌面右侧书签栏宽度（消息列 content 的右侧预留槽同值，见 ChatView）。 */
export const CHAT_PROMPT_RAIL_WIDTH_PX = 44

/** 预览浮层距离栏体上下缘的最小留白。 */
const PREVIEW_EDGE_PX = 8

interface ChatPromptRailProps {
  items: PromptNavItem[]
  activeId: string | null
  /** 被 50 条上限挡在书签之外的更早用户消息数（>0 时栏头显示 +N）。 */
  hiddenCount: number
  onJump: (messageId: string) => void
  /** 滚动条槽宽：书签栏要让开原生滚动条，不能压住它。 */
  rightOffset: number
}

interface PreviewState {
  item: PromptNavItem
  /** 相对书签栏顶部的偏移（px）。 */
  top: number
}

/**
 * 桌面端右侧提问书签栏。
 *
 * 形态：消息列右侧预留 44px，栏体本身绝对定位在预留带内；每条已加载的
 * 已送达用户消息一枚编号书签。默认只显示编号，hover / 键盘聚焦才在左侧
 * 展开预览（编号、时间、两行正文、跳转提示），避免常驻文字遮住正文。
 *
 * 书签超过 50 条时栏内滚动（OverlayScroll），active 书签自动滚入可视区；
 * 更早的提问由栏头 `+N` 明示「未列入书签」，不静默截断。
 */
export function ChatPromptRail({
  items,
  activeId,
  hiddenCount,
  onJump,
  rightOffset,
}: ChatPromptRailProps) {
  const { t } = useTranslation()
  const railRef = useRef<HTMLDivElement | null>(null)
  const railScrollRef = useRef<HTMLDivElement | null>(null)
  const previewRef = useRef<HTMLDivElement | null>(null)
  const tabRefs = useRef(new Map<string, HTMLButtonElement>())
  const [preview, setPreview] = useState<PreviewState | null>(null)
  // 内容派生的稳定 key：流式期间 items 每次都是新数组，但 id 列表通常不变。
  // active 自动滚入必须只在书签集合变化时重跑，否则每个 chunk 都会把用户
  // 手动滚开的栏体拽回 active tab。
  const itemIdsKey = items.map((item) => item.id).join('|')

  const openPreview = (item: PromptNavItem, tab: HTMLElement) => {
    const railRect = railRef.current?.getBoundingClientRect()
    if (!railRect) return
    // rect 是物理坐标，写回 absolute 的 top 前要除回 CSS zoom 的缩放因子。
    const scale = renderScale(tab)
    setPreview({ item, top: (tab.getBoundingClientRect().top - railRect.top) / scale })
  }

  // 预览高度随预览正文变化：量出实际高度后再夹到栏体可视区内，避免最后
  // 几个书签的预览探出消息区底缘被面板裁掉。
  useLayoutEffect(() => {
    const el = previewRef.current
    const rail = railRef.current
    if (!el || !rail || !preview) return
    const maxTop = rail.clientHeight - el.offsetHeight - PREVIEW_EDGE_PX
    const clamped = Math.max(PREVIEW_EDGE_PX, Math.min(preview.top, maxTop))
    if (clamped !== preview.top) {
      setPreview((prev) => (prev ? { ...prev, top: clamped } : prev))
    }
  }, [preview])

  // active 书签滚入栏内可视区。滚动量必须按 renderScale 换回布局单位
  // （CSS zoom 下 getBoundingClientRect 是物理 px，scrollTop 是布局 px）。
  // 依赖 id 列表：上拉分页 / 50 条窗口滑动会在 active 上方增删书签，位置随之
  // 整体移动，即使 activeId 没变也要重新夹取；流式更新不改变 id 列表，
  // 不重跑（用户可自由浏览栏内其它书签）。
  useLayoutEffect(() => {
    if (!activeId || itemIdsKey === '') return
    const tab = tabRefs.current.get(activeId)
    const scroller = railScrollRef.current
    if (!tab || !scroller) return
    const scale = renderScale(scroller)
    const tabRect = tab.getBoundingClientRect()
    const scrollerRect = scroller.getBoundingClientRect()
    const pad = 4 * scale
    if (tabRect.top < scrollerRect.top + pad) {
      scroller.scrollTop -= (scrollerRect.top + pad - tabRect.top) / scale
    } else if (tabRect.bottom > scrollerRect.bottom - pad) {
      scroller.scrollTop += (tabRect.bottom - (scrollerRect.bottom - pad)) / scale
    }
  }, [activeId, itemIdsKey])

  // 列表变化（切换会话 / 分页 / 窗口滑动）后，若预览指向的条目已不在列表里，
  // 立即收起——鼠标停在旧 tab 上时 onMouseLeave 未必触发，浮层会残留旧内容。
  useEffect(() => {
    setPreview((prev) => {
      if (!prev) return prev
      return items.some((item) => item.id === prev.item.id) ? prev : null
    })
  }, [items])

  return (
    <div
      ref={railRef}
      className="chat-prompt-rail"
      style={{ right: rightOffset, width: CHAT_PROMPT_RAIL_WIDTH_PX }}
      role="navigation"
      aria-label={t('chat.promptNav.ariaLabel')}
    >
      <div
        className="chat-prompt-rail-head"
        title={
          hiddenCount > 0
            ? t('chat.promptNav.truncated', { count: MAX_PROMPT_NAV_ITEMS })
            : undefined
        }
      >
        <span>{t('chat.promptNav.railLabel')}</span>
        {hiddenCount > 0 && <span className="chat-prompt-rail-hidden">+{hiddenCount}</span>}
      </div>

      <OverlayScroll
        ref={railScrollRef}
        style={{ flex: 1, minHeight: 0, width: '100%' }}
        contentStyle={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 9,
          padding: '10px 0',
        }}
        onScroll={() => setPreview(null)}
      >
        {items.map((item) => {
          const active = item.id === activeId
          return (
            <button
              key={item.id}
              type="button"
              ref={(el) => {
                if (el) tabRefs.current.set(item.id, el)
                else tabRefs.current.delete(item.id)
              }}
              className={`chat-prompt-tab${active ? ' active' : ''}`}
              aria-current={active ? 'location' : undefined}
              aria-label={t('chat.promptNav.item', {
                index: item.index,
                preview: item.preview,
              })}
              onClick={() => {
                // 点击后收起预览：鼠标仍停在书签上，onFocus 不会再触发；
                // 不收起会正好盖住刚滚到顶部的目标气泡。
                setPreview(null)
                onJump(item.id)
              }}
              onMouseEnter={(e) => openPreview(item, e.currentTarget)}
              onFocus={(e) => openPreview(item, e.currentTarget)}
              onMouseLeave={() => setPreview(null)}
              onBlur={() => setPreview(null)}
            >
              <span className="chat-prompt-tab-tick" aria-hidden />
              {String(item.index).padStart(2, '0')}
            </button>
          )
        })}
      </OverlayScroll>

      {preview && (
        <div
          ref={previewRef}
          className="chat-prompt-preview pixel-float"
          style={{ top: preview.top }}
          role="tooltip"
        >
          <div className="chat-prompt-preview-head">
            <span>
              <b>{String(preview.item.index).padStart(2, '0')}</b> / {items.length} ·{' '}
              {formatHoverTime(preview.item.createdAt)}
            </span>
            <span>{t('chat.promptNav.railLabel')}</span>
          </div>
          <div className="chat-prompt-preview-text">{preview.item.preview}</div>
          <div className="chat-prompt-preview-foot">{t('chat.promptNav.jump')}</div>
        </div>
      )}
    </div>
  )
}
