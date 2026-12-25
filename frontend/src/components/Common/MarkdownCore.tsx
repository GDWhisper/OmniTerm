import { Children, isValidElement, useMemo, type CSSProperties, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useTranslation } from 'react-i18next'
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter'
import { oneDark } from 'react-syntax-highlighter/dist/esm/styles/prism'
import { READER_FONT } from '../../utils/fonts'
import { inlineCodeBaseStyle } from '../../utils/inlineCodeStyle'
import { rewriteLocalUrl } from '../../utils/proxyUrl'
import { copyWithToast } from '../../utils/clipboard'
import { IconCopy } from '../FileManager/icons'

/**
 * Markdown 渲染核心 —— 聊天面板与文件抽屉共用同一套 element renderer。
 *
 * 站点差异不在此处加开关，而是从 `components` 注入覆盖（文件预览注入自己的
 * `img` / `a` 做相对路径解析）。圆角一律取 UI 规范 §6 的 radius 0（全局硬角），
 * 不做成 props——聊天面板历史上的 6/3 圆角已随气泡像素化一并归零。
 */
export interface MarkdownCoreProps {
  text: string
  className?: string
  style?: CSSProperties
  /** 覆盖/追加 react-markdown 的 element renderer */
  components?: Components
}

/**
 * 绝对 / 协议相对 / localhost 链接的统一策略。
 * 相对路径由调用方决定怎么处理（文件预览自己接管），所以只兜住「不属于本地引用」的情况。
 */
export function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  // 本机 localhost 链接 → 走端口转发代理（新标签，同源 cookie 自动带鉴权）。
  // 保留原始 href（hover/复制仍是 localhost），点击时重写为 /proxy/{port}/。
  if (typeof href === 'string' && rewriteLocalUrl(href)) {
    return (
      <a
        href={href}
        className="md-link"
        onClick={(e) => {
          e.preventDefault()
          const rewritten = rewriteLocalUrl(href)
          if (rewritten) window.open(rewritten, '_blank', 'noopener')
        }}
      >
        {children}
      </a>
    )
  }
  return (
    <a href={href} className="md-link" target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  )
}

const LANGUAGE_CLASS_RE = /(?:^|\s)language-([^\s]+)/

/**
 * 常见围栏语言标记 → Prism 语言名。旧正则 `/language-(\w+)/` 对 `c++`/`c#`
 * 会截成 `c`（至少按 C 高亮）；新正则完整捕获后反而因 Prism 不认带符号名
 * 回落为纯文本，故显式归一，同时统一小写（```JS 也常见）。
 */
const LANGUAGE_ALIASES: Record<string, string> = {
  'c++': 'cpp',
  'c#': 'csharp',
  'f#': 'fsharp',
  'objective-c': 'objectivec',
  'objc': 'objectivec',
  plaintext: 'text',
  txt: 'text',
}

function normalizeLanguage(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const lower = raw.toLowerCase()
  return LANGUAGE_ALIASES[lower] ?? lower
}

/**
 * oneDark 派生主题：保留配色，只修正与项目约定不一致的三处——
 * 1. 字体栈换 READER_FONT（含 CJK 等宽回退），与界面其余等宽文本一致；
 * 2. 圆角归 0（ui-style-guide §6 / §7.8 全局硬角）；
 * 3. overflow-wrap 归 normal：否则会继承 `.chat-markdown` / `.file-markdown`
 *    的 anywhere，长代码行被折断而不是横向滚动。
 */
const PRISM_PRE_SELECTOR = 'pre[class*="language-"]'
const PRISM_CODE_SELECTOR = 'code[class*="language-"]'
const CODE_BLOCK_THEME: { [key: string]: CSSProperties } = {
  ...oneDark,
  [PRISM_PRE_SELECTOR]: {
    ...oneDark[PRISM_PRE_SELECTOR],
    fontFamily: READER_FONT,
    borderRadius: 0,
    overflowWrap: 'normal',
  },
  [PRISM_CODE_SELECTOR]: {
    ...oneDark[PRISM_CODE_SELECTOR],
    fontFamily: READER_FONT,
  },
}

/**
 * 围栏代码块（fenced code block）的渲染。
 *
 * 所有围栏块统一由 `pre` renderer 接管（见 `makeComponents`）：react-markdown
 * 把围栏块渲染为 `<pre><code>`，但**无语言标记的围栏块没有 `language-*`
 * className**——曾按 className 判定导致裸 ``` 块被当成行内代码渲染（浅色
 * 行内底、无换行保留、无高亮/复制按钮，ASCII 图被折行打散）。不要退回按
 * `code` 的 className 判定，也不要把 `pre` 放回默认 renderer。
 */
function FencedCodeBlock({
  className,
  children,
}: {
  className?: string
  children?: ReactNode
}) {
  const { t } = useTranslation()
  const language = normalizeLanguage(LANGUAGE_CLASS_RE.exec(className ?? '')?.[1])
  const codeStr = String(children).replace(/\n$/, '')
  return (
    // 复制角标的定位父元素：外层不滚动（横向滚动在 SyntaxHighlighter 的 pre 里），
    // 角标因此恒贴在代码块可见区右上角，横向滚走内容也不会被带走。
    <div className="md-code-block">
      {/* 横向滚动面：超宽 agent 输出在手机上得左右滚看全貌。oneDark 的 pre
          规则自带 overflow:auto，这里补 data-x-scroll 让移动端切屏手势抬手
          （index.css 同步放开 touch-action）。 */}
      <SyntaxHighlighter
        style={CODE_BLOCK_THEME}
        language={language ?? 'text'}
        PreTag="div"
        className="native-scrollbar"
        data-x-scroll=""
        customStyle={{ margin: 0, fontSize: '0.923em', padding: '10px 12px' }}
      >
        {codeStr}
      </SyntaxHighlighter>
      <button
        type="button"
        className="md-code-copy-btn"
        title={t('markdown.copyCode')}
        aria-label={t('markdown.copyCode')}
        onClick={() => {
          void copyWithToast(codeStr, t('markdown.copyCodeSuccess'), t('markdown.copyFailed'))
        }}
      >
        <IconCopy style={{ width: 12, height: 12, verticalAlign: 'text-bottom' }} />
      </button>
    </div>
  )
}

/**
 * 从 `pre` 的子元素（react-markdown 渲染出的 `<code>` 或容器的自定义
 * inline-code 组件）上取回原始语言类与文本。`node` 是 react-markdown 注入的
 * hast 节点，不读取也不转发。
 */
function readFencedCode(children: ReactNode): { className?: string; code: ReactNode } {
  const first = Children.toArray(children)[0]
  if (isValidElement(first)) {
    const props = first.props as { className?: string; children?: ReactNode }
    return { className: props.className, code: props.children ?? '' }
  }
  return { className: undefined, code: children ?? '' }
}

function makeComponents(): Components {
  return {
    // TECH-DEBT: [react-markdown code 组件 props 用 any] | MarkdownCore.tsx | 根因：pnpm 严格 node_modules 使同一 @types/react 经两条路径被 tsc 实例化为两份模块实例，导致显式类型化后 <code {...props}> 触发 Ref/VoidOrUndefinedOnly 双类型不兼容（tsc -b 报错）。去重需调整 pnpm 去重/hoist 策略，超出质量门禁范围。升级路径：对齐 @types/react 单实例（pnpm dedupe 或 overrides）后改为显式 React.HTMLAttributes 类型并移除本 disable。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    code({ className, children, node, ...props }: any) {
      // node 是 react-markdown 注入的 hast 节点，转发到 DOM 会渲染成
      // node="[object Object]" 属性。
      void node
      return (
        <code className={className} style={inlineCodeBaseStyle()} {...props}>
          {children}
        </code>
      )
    },
    // 围栏块在 pre 层统一接管：不论有没有 language-* 都要出 FencedCodeBlock。
    // react-markdown 把围栏块渲染为 <pre><code> 元素树；这里读取 pre 子元素的
    // props（语言类与原文）后丢弃它，改由 FencedCodeBlock 渲染（见 readFencedCode）。
    pre({ children }) {
      const { className, code } = readFencedCode(children)
      return <FencedCodeBlock className={className}>{code}</FencedCodeBlock>
    },
    a({ href, children }) {
      return <MarkdownLink href={href}>{children}</MarkdownLink>
    },
    table({ children }) {
      return (
        // 宽表同样左右滚看全列：同代码块的横向滚动面标记。
        <div className="native-scrollbar" data-x-scroll="" style={{ overflowX: 'auto', margin: '8px 0' }}>
          <table style={{ borderCollapse: 'collapse', fontSize: '0.923em', width: '100%' }}>
            {children}
          </table>
        </div>
      )
    },
    th({ children }) {
      return (
        <th style={{ border: '1px solid var(--border-subtle)', padding: '4px 8px', background: 'var(--bg-elevated)', textAlign: 'left' }}>
          {children}
        </th>
      )
    },
    td({ children }) {
      return (
        <td style={{ border: '1px solid var(--border-subtle)', padding: '4px 8px' }}>
          {children}
        </td>
      )
    },
  }
}

export function MarkdownCore({
  text,
  className,
  style,
  components,
}: MarkdownCoreProps) {
  const merged = useMemo(
    () => ({ ...makeComponents(), ...components }),
    [components],
  )
  return (
    <div
      className={className}
      style={{ fontFamily: READER_FONT, fontSize: '1em', lineHeight: 1.6, ...style }}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={merged}>
        {text}
      </ReactMarkdown>
    </div>
  )
}
