import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Modal } from '../Modal/Modal'
import { SHORTCUT_ROWS } from './data'

interface ShortcutsHelpPopupProps {
  open: boolean
  onClose: () => void
}

function Keycap({ children }: { children: ReactNode }) {
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '1px 6px',
        border: '1px solid var(--border-strong)',
        background: 'var(--bg-surface)',
        color: 'var(--text-primary)',
        fontFamily: 'var(--pixel-font)',
        fontSize: 11,
        lineHeight: '16px',
        whiteSpace: 'nowrap',
      }}
    >
      {children}
    </span>
  )
}

function Row({ label, keys, note }: { label: string; keys: string[]; note?: string }) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        padding: '6px 0',
        borderBottom: '1px solid var(--border-subtle)',
      }}
    >
      <span style={{ minWidth: 0 }}>
        <span style={{ display: 'block', fontSize: 13, color: 'var(--text-secondary)' }}>{label}</span>
        {note && (
          <span style={{ display: 'block', marginTop: 2, fontSize: 11, color: 'var(--text-faint)' }}>
            {note}
          </span>
        )}
      </span>
      <span style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
        {keys.map((k) => (
          <Keycap key={k}>{k}</Keycap>
        ))}
      </span>
    </div>
  )
}

/**
 * 「?」打开的快捷键一览。与 tmux 帮助浮层并列：那是 tmux 内置键位，
 * 这里是 OmniTerm 自己的应用级快捷键（见 useGlobalShortcuts）。
 */
export function ShortcutsHelpPopup({ open, onClose }: ShortcutsHelpPopupProps) {
  const { t } = useTranslation()
  return (
    <Modal open={open} onClose={onClose} title={t('shortcuts.title')} maxWidth="max-w-sm">
      <div>
        {SHORTCUT_ROWS.map((row) => (
          <Row
            key={row.labelKey}
            label={t(row.labelKey)}
            keys={row.keys}
            note={row.noteKey ? t(row.noteKey) : undefined}
          />
        ))}
      </div>
      <div style={{ marginTop: 10, fontSize: 12, color: 'var(--text-faint)' }}>
        {t('shortcuts.hint')}
      </div>
    </Modal>
  )
}
