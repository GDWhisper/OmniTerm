import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { OverlayScroll } from '../Common/OverlayScroll'
import { formatHoverTime } from '../../utils/formatTime'
import { MAX_PROMPT_NAV_ITEMS, type PromptNavItem } from './usePromptNav'

interface ChatPromptHandleProps {
  items: PromptNavItem[]
  activeId: string | null
  /** 被 50 条上限挡在列表之外的更早用户消息数。 */
  hiddenCount: number
  onJump: (messageId: string) => void
}

/**
 * 移动端提问导航：18×54px 的侧边短把手（S2）+ 点按展开的提问列表。
 *
 * 不预留消息列宽度，把手绝对定位在消息区右缘（会轻微压住气泡右缘，换取
 * 几乎为零的常驻占用）；点按后展开 248px 的浮层列表，行高约 44px，点行
 * 跳转并收起。列表的触控目标远大于把手本身，因此 18px 的窄把手不会成为
 * 操作瓶颈——`::before` 再把命中区向左侧扩 10px。
 *
 * 关闭路径：点遮罩 / 关闭按钮 / Esc / 选中某条提问。打开时焦点落到当前
 * 提问（没有 active 时落到关闭按钮），关闭时归还把手。
 */
export function ChatPromptHandle({
  items,
  activeId,
  hiddenCount,
  onJump,
}: ChatPromptHandleProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const handleRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const backdropRef = useRef<HTMLDivElement | null>(null)
  const closeRef = useRef<HTMLButtonElement | null>(null)

  const close = useCallback(() => {
    setOpen(false)
    handleRef.current?.focus()
  }, [])

  // Esc 关闭（输入法组合态不拦截——与聊天内其它浮层同口径）。
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return
      e.preventDefault()
      close()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, close])

  // 打开时把焦点交给当前提问；列表里没有 active 时退到第一行，
  // 空列表再退到关闭按钮（都直接从已提交的 DOM 取，避免 ref 指向已卸载行）。
  useEffect(() => {
    if (!open) return
    const menu = menuRef.current
    const target =
      menu?.querySelector<HTMLButtonElement>('.chat-prompt-row.active') ??
      menu?.querySelector<HTMLButtonElement>('.chat-prompt-row') ??
      closeRef.current
    target?.focus()
  }, [open])

  // 点消息区以外的任意位置（输入区、面板边缘……）也关闭：遮罩只覆盖消息区，
  // 单靠它挡不住输入区。mousedown 捕获阶段判断，避免与菜单内点击抢。
  // 遮罩本身排除在外，交给它的 onClick——mousedown 就卸载遮罩会让随后的
  // click 序列失去原始命中目标。
  useEffect(() => {
    if (!open) return
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        backdropRef.current?.contains(target) ||
        menuRef.current?.contains(target) ||
        handleRef.current?.contains(target)
      ) {
        return
      }
      close()
    }
    document.addEventListener('mousedown', onMouseDown, true)
    return () => document.removeEventListener('mousedown', onMouseDown, true)
  }, [open, close])

  return (
    <>
      <button
        ref={handleRef}
        type="button"
        className={`chat-prompt-handle${open ? ' active' : ''}`}
        aria-expanded={open}
        aria-controls={open ? 'chat-prompt-menu' : undefined}
        aria-label={open ? t('chat.promptNav.close') : t('chat.promptNav.open')}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="chat-prompt-handle-dots" aria-hidden>
          <i />
          <i />
          <i />
        </span>
        <span className="chat-prompt-handle-count">{items.length}</span>
      </button>

      {open && (
        <>
          {/* 遮罩只覆盖消息区：点空白处关闭，同时阻止下层消息被误触/滚动。
              只在 click 时关闭——touchstart / mousedown 就收起会让随后的
              click 序列落到刚露出的下层消息上（点空白反而跳转）。 */}
          <div ref={backdropRef} className="chat-prompt-backdrop" onClick={close} />
          <div
            ref={menuRef}
            id="chat-prompt-menu"
            className="chat-prompt-menu pixel-float"
            role="dialog"
            aria-label={t('chat.promptNav.title')}
          >
            <div className="chat-prompt-menu-head">
              <span className="chat-prompt-menu-title">
                ◆ {t('chat.promptNav.title')} · {items.length}
              </span>
              <button
                ref={closeRef}
                type="button"
                className="chat-prompt-menu-close"
                onClick={close}
                aria-label={t('chat.promptNav.close')}
              >
                ✕
              </button>
            </div>

            <OverlayScroll
              style={{ flex: '1 1 auto', minHeight: 0 }}
              contentStyle={{ display: 'flex', flexDirection: 'column' }}
            >
              {items.map((item) => {
                const active = item.id === activeId
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`chat-prompt-row${active ? ' active' : ''}`}
                    aria-current={active ? 'location' : undefined}
                    onClick={() => {
                      onJump(item.id)
                      close()
                    }}
                  >
                    <span className="chat-prompt-row-idx">
                      {String(item.index).padStart(2, '0')}
                    </span>
                    <span className="chat-prompt-row-body">
                      <span className="chat-prompt-row-text">{item.preview}</span>
                      <span className="chat-prompt-row-time">
                        {formatHoverTime(item.createdAt)}
                        {active && ` · ${t('chat.promptNav.current')}`}
                      </span>
                    </span>
                  </button>
                )
              })}
            </OverlayScroll>

            {hiddenCount > 0 && (
              <div className="chat-prompt-menu-truncated">
                {t('chat.promptNav.truncated', { count: MAX_PROMPT_NAV_ITEMS })}
              </div>
            )}
            <div className="chat-prompt-menu-foot">{t('chat.promptNav.jump')}</div>
          </div>
        </>
      )}
    </>
  )
}
