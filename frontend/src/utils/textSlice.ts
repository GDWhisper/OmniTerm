/** 按 UTF-16 code unit 截断，但不把代理对（emoji / 扩展 B）切成孤立半字符。 */
export function sliceCodeUnits(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 0) return ''
  const code = text.charCodeAt(max - 1)
  const splitsPair = code >= 0xd800 && code <= 0xdbff
  return text.slice(0, splitsPair ? max - 1 : max)
}
