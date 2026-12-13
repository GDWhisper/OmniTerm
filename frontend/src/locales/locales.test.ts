import { describe, it, expect } from 'vitest'
import en from './en/translation.json'
import zh from './zh/translation.json'

/**
 * 「复制」类入口的成功 / 失败文案必须是两条不同的话。
 *
 * 历史 bug：终端 Shift 拖选自动复制在失败时也弹成功文案「文本已复制」，
 * 提示与事实相反。组件测试通常把 i18n mock 成 `k => k`（只能验 key），
 * 故这条不变量钉在两个 locale 文件上——新增复制入口时，失败 key 抄成功 key
 * 的值会在这里变红。
 */
const COPY_MESSAGE_PAIRS = [
  ['terminal.copySuccess', 'terminal.copyFailed'],
  ['git.shaCopied', 'git.shaCopyFailed'],
  ['fm.copyPathSuccess', 'fm.copyPathFailed'],
  ['chat.msg.copySuccess', 'chat.msg.copyFailed'],
  ['markdown.copyCodeSuccess', 'markdown.copyFailed'],
] as const

const LOCALES: Array<{ name: string; table: Record<string, string> }> = [
  { name: 'en', table: en as Record<string, string> },
  { name: 'zh', table: zh as Record<string, string> },
]

describe('复制类文案', () => {
  for (const locale of LOCALES) {
    for (const [okKey, failKey] of COPY_MESSAGE_PAIRS) {
      it(`${locale.name}: ${okKey} / ${failKey} 都存在且文案不同`, () => {
        expect(locale.table[okKey], okKey).toBeTruthy()
        expect(locale.table[failKey], failKey).toBeTruthy()
        expect(locale.table[failKey]).not.toBe(locale.table[okKey])
      })
    }
  }
})
