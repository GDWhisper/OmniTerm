/**
 * 统一剪贴板入口（D1）。
 *
 * 两个导出：
 * - `copyText`：纯复制，返回成功与否；不碰 i18n / toast store（文案由调用方定）。
 * - `copyWithToast`：复制 + 按传入文案 toast，收敛各调用点重复的
 *   `ok ? 'success' : 'error'` 判断；文案仍由调用方 `t(...)` 传入，本层不感知语言。
 *
 * 复制实现：优先 `navigator.clipboard.writeText`（异步 API，安全上下文可用）；
 * 缺失或抛错时回退隐藏 textarea + `document.execCommand('copy')`（裸 http /
 * 旧浏览器）。两条路径都失败时返回 `false`——调用方必须提示用户，不得静默。
 */
import { useToastStore } from '../stores/toastStore'

export async function copyText(text: string): Promise<boolean> {
  if (typeof text !== 'string') return false
  if (text === '') return true

  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // 权限被拒或写入失败 → 继续尝试 execCommand 兜底
    }
  }

  let ta: HTMLTextAreaElement | null = null
  try {
    ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    // 避免聚焦时页面滚动到该元素
    ta.style.top = '0'
    ta.style.left = '0'
    ta.setAttribute('readonly', '')
    document.body.appendChild(ta)
    ta.select()
    ta.setSelectionRange(0, text.length)
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    // execCommand 本身抛错（jsdom / 老浏览器禁用）时也必须摘掉节点，否则每次
    // 失败都在 body 里留一个隐藏 textarea。
    ta?.remove()
  }
}

/**
 * 「复制 + 成败各一条 toast」的公共便利层。
 *
 * 文案仍由调用方传入（本层不引 i18n）：调用方负责 `t(...)`，本函数只负责
 * `ok ? success : error` 这一判断。新增复制入口一律走它，避免把同一段三元
 * 判断再抄一遍（历史上有 5 处散落在各组件里）。
 *
 * @returns 复制是否成功（需要分支的调用方可用，如失败时另做别的事）。
 */
export async function copyWithToast(
  text: string,
  okMessage: string,
  failMessage: string,
): Promise<boolean> {
  const ok = await copyText(text)
  useToastStore.getState().addToast(ok ? 'success' : 'error', ok ? okMessage : failMessage)
  return ok
}
