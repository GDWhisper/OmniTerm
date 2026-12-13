/**
 * 「?」帮助浮层的键位清单（数据与渲染分离，见 frontend-patterns「数据/渲染
 * 分离」）。新增应用级快捷键时改这里 + `useGlobalShortcuts` + 两份 locale，
 * 不要只改组件 JSX。
 */
export interface ShortcutRow {
  labelKey: string
  keys: string[]
  /** 平台/布局差异的补充说明（可选），显示在键位下方。 */
  noteKey?: string
}

export const SHORTCUT_ROWS: ShortcutRow[] = [
  { labelKey: 'shortcuts.prevSession', keys: ['Alt', '↑'] },
  { labelKey: 'shortcuts.nextSession', keys: ['Alt', '↓'] },
  { labelKey: 'shortcuts.toggleSidebar', keys: ['Ctrl/Cmd', 'B'] },
  {
    labelKey: 'shortcuts.toggleRightPanel',
    keys: ['Ctrl/Cmd', '`'],
    noteKey: 'shortcuts.rightPanelNote',
  },
  { labelKey: 'shortcuts.chatSearch', keys: ['Ctrl/Cmd', 'F'] },
  { labelKey: 'shortcuts.closeOverlay', keys: ['Esc'] },
]
