import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAppStore } from '../../stores/appStore'
import { canFullscreen } from '../../hooks/useImmersive'
import { findSessionById } from '../../utils/sessionLookup'
import { IconSessions, IconTerminal, IconChat, IconFiles } from '../Icons/MobileIcons'
import { IconFullscreen, IconExitFullscreen } from '../FileManager/icons'
import { hapticTap } from '../../utils/haptics'

export function MobileNav() {
  const { t } = useTranslation()
  const { activeTab, setActiveTab, activeSessionId, sessions, archivedSessions, immersiveMode, setImmersiveMode } = useAppStore()
  const [pulseTab, setPulseTab] = useState<string | null>(null)

  // 中间 tab 承载「会话内容」：ACP 会话里显示的是聊天而不是终端，图标与
  // 无障碍名都要跟着换，否则读屏与视觉都在说错话（U15）。
  // 归档会话不在项目切片里，必须与 SessionView 同口径从 archivedSessions 兜底。
  const activeSession =
    findSessionById(sessions, activeSessionId) ??
    archivedSessions.find((s) => s.id === activeSessionId)
  const centerIsChat = activeSession?.runtime_kind === 'acp'

  const tabs = [
    { id: 'sessions' as const, Icon: IconSessions, label: t('mobile.sessions') },
    {
      id: 'terminal' as const,
      Icon: centerIsChat ? IconChat : IconTerminal,
      label: t(centerIsChat ? 'mobile.chat' : 'mobile.terminal'),
    },
    { id: 'files' as const, Icon: IconFiles, label: t('mobile.files') },
  ].map((tab) => ({ ...tab, tabId: `mobile-tab-${tab.id}`, panelId: `pane-${tab.id}` }))

  useEffect(() => {
    setPulseTab(activeTab)
    const timer = setTimeout(() => setPulseTab(null), 200)
    return () => clearTimeout(timer)
  }, [activeTab])

  return (
    <div
      style={{
        position: 'relative',
        display: 'flex',
        justifyContent: 'center',
        // Vertical padding kept minimal: the 44pt touch target lives inside the
        // buttons, so the bar itself must not stack extra height on a phone.
        padding: '2px 0',
        paddingBottom: 'calc(2px + env(safe-area-inset-bottom, 0px))',
        background: 'var(--bg-elevated)',
        borderTop: '1px solid var(--border-subtle)',
        flexShrink: 0,
      }}
    >
      <nav
        role="tablist"
        aria-label={t('mobile.navLabel')}
        // 方向键在 tab 间移动（ARIA tab 模式的最小键盘契约）。焦点跟到新 tab，
        // 与底部 tab 条的视觉切换保持同步。
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
          e.preventDefault()
          const idx = tabs.findIndex((tab) => tab.id === activeTab)
          const step = e.key === 'ArrowRight' ? 1 : tabs.length - 1
          const next = tabs[(idx + step) % tabs.length]
          setActiveTab(next.id)
          document.getElementById(next.tabId)?.focus()
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 24,
          padding: '0 24px',
          borderRadius: 0,
          background: 'var(--bg-base)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        {tabs.map((tab) => {
          const isActive = activeTab === tab.id
          const isPulsing = pulseTab === tab.id
          return (
            <button
              key={tab.id}
              id={tab.tabId}
              role="tab"
              aria-selected={isActive}
              aria-controls={tab.panelId}
              onClick={() => { hapticTap(); setActiveTab(tab.id) }}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 44,
                height: 44,
                color: isActive ? 'var(--accent)' : 'var(--text-muted)',
                background: isActive ? 'rgba(167,139,250,0.10)' : 'transparent',
                border: 'none',
                borderRadius: 0,
                transition: 'all 0.15s ease',
              }}
              aria-label={tab.label}
            >
              <tab.Icon width={20} height={20} style={isPulsing ? { animation: 'mobileNavPulse 0.2s ease-in-out' } : {}} />
            </button>
          )
        })}
      </nav>
      {/* 沉浸模式（全屏）切换：刻意低调淡化，不抢三个主 tab 的视觉焦点；
          能力不支持时与 Settings 的 ImmersiveSection 同口径隐藏。 */}
      {canFullscreen() && (
        <button
          type="button"
          className={`mobile-nav-immersive${immersiveMode ? ' is-active' : ''}`}
          aria-label={t('mobile.immersiveMode')}
          aria-pressed={immersiveMode}
          onClick={() => {
            hapticTap()
            setImmersiveMode(!immersiveMode)
          }}
        >
          {immersiveMode
            ? <IconExitFullscreen width={18} height={18} />
            : <IconFullscreen width={18} height={18} />}
        </button>
      )}
    </div>
  )
}
