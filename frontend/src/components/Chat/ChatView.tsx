import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAppStore } from '../../stores/appStore'
import { useChatStore, selectChatState, storedRawRowToSyncPayload } from '../../stores/chatStore'
import { useAcpConnectionStore } from '../../stores/acpConnectionStore'
import { useAgentStore } from '../../stores/agentStore'
import { useChatShortcuts } from '../../hooks/useChatShortcuts'
import { ChatMessageView } from './ChatMessage'
import { ChatInput } from './ChatInput'
import type { ImageAttachment } from '../../utils/imageAttachment'
import type { FileAttachment } from '../../utils/fileAttachment'
import { PermissionBanner } from './PermissionBanner'
import { ConfigToolbar } from './ConfigToolbar'
import { UsageIndicator } from './UsageIndicator'
import { TodoBoard } from './TodoBoard'
import { ThinkingIndicator } from './ThinkingIndicator'
import { OverlayScroll } from '../Common/OverlayScroll'
import { IconArrowDown } from '../FileManager/icons'
import { READER_FONT } from '../../utils/fonts'
import { sessionDisplayNameOf } from '../../utils/sessionDisplayName'
import { copyWithToast } from '../../utils/clipboard'
import { decodeStoredBlocks, parseConfigOptions } from '../../hooks/useAcpChat'
import { postSyncPayload } from '../../utils/syncMessages'
import { toChatMessages, type StoredMessage } from '../../utils/storedMessages'
import { findSessionById } from '../../utils/sessionLookup'
import { renderScale } from '../../utils/floatAnchor'
import { ChatSearchBar } from './ChatSearchBar'
import { ChatPromptRail, CHAT_PROMPT_RAIL_WIDTH_PX } from './ChatPromptRail'
import { ChatPromptHandle } from './ChatPromptHandle'
import { usePromptNav } from './usePromptNav'
import type { ChatSearchHit } from '../../utils/chatSearch'
import {
  clearChatScrollMemory,
  getChatScrollMemory,
  setChatScrollMemory,
} from '../../utils/chatScrollMemory'

/**
 * 距顶部多少「视口高度」以内视为接近顶部、触发预取更早历史（openchamber 同口径：
 * `HISTORY_PREPEND_NEAR_TOP_VIEWPORTS = 1.5`）。比固定像素贴合不同视口与字号
 * ——大屏小字号下 200px 太近、手机等窄屏上又太远。
 *
 * 这是**预取窗口**：用户还在窗口内时就把更早的一页拉好，等他滚到顶时内容已在。
 */
const TOP_LOAD_NEAR_TOP_VIEWPORTS = 1.5
/**
 * 「内容确实溢出」的最小余量：scrollHeight 须比 clientHeight 多出这么多才算可滚。
 *
 * 与上面的触发窗口是**两个独立的量**，不能混用：若把视口比例也用作溢出余量，
 * 内容需高出视口 1.5 倍才允许加载，短会话（只比视口高一点点）将完全无法上拉加载
 * 更早历史——那是功能回退，不是保守。
 */
const TOP_LOAD_OVERFLOW_SLACK_PX = 32

/** 「上次输入」条跳转聚焦：目标气泡 ring 闪烁时长（与 index.css 的
 *   .chat-msg-flash 动画时长一致，到期摘 class）。 */
const CHAT_MSG_FLASH_MS = 1500
/** 「上次输入」悬浮卡片距消息区顶缘的偏移（卡片定位与跳转让位共用）。 */
const CHAT_PROMPT_CARD_TOP_PX = 12
/** 卡片距消息区右缘的偏移，与 `.chat-msg-row` 的横向内边距同值；渲染时再叠加
 *  滚动条预留槽宽（运行时测量，见 `scrollbarGutter`），让卡片右缘与气泡右缘
 *  重合、且不压住滚动条。 */
const CHAT_PROMPT_CARD_INSET_PX = 12
/** 移动端卡片贴顶更紧（小屏上 12px 的空隙太贵），跳转让位必须用同一值。 */
const CHAT_PROMPT_CARD_TOP_MOBILE_PX = 6
/** 跳转让位：气泡顶缘与卡片底缘之间再留的呼吸距离。 */
const CHAT_JUMP_TOP_GAP_PX = 8
/** 提问书签跳转后，目标气泡距消息区顶缘的留白。 */
const CHAT_PROMPT_JUMP_TOP_PX = 12
/** 少于两条已送达用户消息时不渲染提问导航（单条没有「导航」语义）。 */
const MIN_PROMPT_NAV_ITEMS = 2
/** 气泡底缘升到距消息区顶缘该值以内即视为「已滚出顶缘」（那一段残条本来就被
 *   悬浮卡片盖住），视同「用户正在阅读这条消息之后的内容」，显示卡片。 */
const CHAT_PROMPT_ABOVE_SLACK_PX = 24
/** 手势（wheel / touchmove）与 scroll 事件之间的最长间隔：惯性滚动里手指早已
 *  离开屏幕而 scroll 事件仍在派发，这段窗口内的 scroll 仍算「用户在滑」。 */
const CHAT_GESTURE_LINGER_MS = 600
/** 最后一次 scroll 事件后多久视为「滑动停止」，消息区两个悬浮件（「上次输入」
 *  卡片 / 「回到底部」按钮）恢复不透明。 */
const CHAT_DIM_IDLE_MS = 180
/** 距消息区底缘多少像素内仍算「贴底」（留余量，iOS 惯性滚动与亚像素取整不会把
 *  贴底误判成「用户上翻」）。与 `useStickScroll` 的内部阈值同口径。 */
const CHAT_STICK_THRESHOLD_PX = 24

/** 标题栏模式徽章的宽度上限。模式 id 由 agent 自定（如 `bypassPermissions`），
 *  它是标题栏里唯一不可断词的长串，不设上限会先吃光空间、把右侧用量 / LIVE
 *  徽章挤到换行（360px 移动端实测）。超宽截断为省略号，完整值走 title。 */
const CHAT_MODE_BADGE_MAX_W_MOBILE = 64
const CHAT_MODE_BADGE_MAX_W_DESKTOP = 160

/**
 * 移动端「离开 ≥ 该时长后回来」即补拉的阈值（E1 兜底）。
 *
 * 依据：移动端切后台后 OS/浏览器冻结页面 JS，ACP WS 的断开信号（服务端 ~125s
 * idle 重置 / 承载网 RST，见 2026-09-19-ws-idle-disconnect-heartbeat.md 实测）
 * 产生于冻结期内——WebKit 类浏览器对冻结页**不补派** onclose（事件不排队、
 * readyState 直推 CLOSED），Chromium 类最迟恢复到可见后才派发。两种形态都让
 * 「onclose → needsCatchUp」这一触发条件失配（迟到晚于 visibilitychange，或永
 * 不到达），store 停在旧页直到手动刷新。桌面端 JS 不冻结、onclose 可靠，故 E1
 * 只对 `appStore.isMobile` 生效，不回归「只有真断连才刷」的省流量口径。
 * 取值只需覆盖任何一次真实离开（3s），远小于已知断连窗口，代价是回来时一次
 * 幂等 `GET /messages`。
 */
const RESUME_CATCH_UP_GRACE_MS = 3_000

/**
 * ChatView — the ACP-runtime counterpart to `Terminal.tsx`. Renders a
 * vertically stacked title bar + message list + input row.
 *
 * Lifecycle:
 *   - Mounts when `activeSessionId` points at a session whose
 *     `runtime_kind === 'acp'` (the Layout dispatcher, see P4-09).
 *   - `useAcpChat` opens the WS and writes into `chatStore`.
 *   - This component reads from `chatStore` and renders.
 *
 * Auto-scroll follows the common chat pattern: stick to the bottom
 * while the user is at the bottom; stop if they scroll up to read
 * history. Re-stick on next explicit send.
 */
export function ChatView() {
  const { t } = useTranslation()
  const activeSessionId = useAppStore((s) => s.activeSessionId)
  const chatFontSize = useAppStore((s) => s.chatFontSize)
  const sessions = useAppStore((s) => s.sessions)
  // 归档会话不在项目切片里，从 archivedSessions 兜底（与 SessionView 同口径）。
  const archivedSessions = useAppStore((s) => s.archivedSessions)
  const activeSession =
    activeSessionId
      ? (findSessionById(sessions, activeSessionId) ??
        archivedSessions.find((s) => s.id === activeSessionId))
      : null

  // 兜底 agent 显示名：会话关联的 agents.display_name（已释放/未连接时无 capabilities
  // 帧，chatState.agentName 为空；恢复连接后 capabilities 帧的 agent_name 覆盖它）。
  const agents = useAgentStore((s) => s.agents)
  const loaded = useAgentStore((s) => s.loaded)
  const loadAgents = useAgentStore((s) => s.loadAgents)
  // 标题栏名称走会话显示名单一真源（name → agent_title → 默认名 → 未命名）：
  // 未手写名的会话没有 `name`，直接读它会让标题栏空白（2026-12-13 审核）。
  const activeSessionName = activeSession
    ? sessionDisplayNameOf(activeSession, agents, t('sidebar.unnamed'))
    : ''
  const fallbackAgentName = agents.find((a) => a.id === activeSession?.agent_id)?.display_name

  const conn = useAcpConnectionStore((s) =>
    activeSessionId ? s.connections[activeSessionId] : undefined,
  )
  const connectionState = conn?.connectionState ?? 'disconnected'
  // 连接回调经 AcpConnectionManager 注册为稳定引用；`?? (() => {})` 兜底若直接内联
  // 会在每次渲染新建函数，使依赖它们的 useCallback 引用漂移、ChatMessageView memo
  // 失效——故用 useMemo 缓存兜底。
  const sendPrompt = useMemo(() => conn?.sendPrompt ?? (() => {}), [conn])
  const cancel = useMemo(() => conn?.cancel ?? (() => {}), [conn])
  const restore = conn?.restore ?? (() => {})
  const respondPermission = conn?.respondPermission ?? (() => {})
  const setConfigOption = conn?.setConfigOption ?? (() => {})
  const chatState = useChatStore(selectChatState(activeSessionId))
  const isReplaying = chatState.replaying

  const isMobile = useAppStore((s) => s.isMobile)
  const promptNavMode = useAppStore((s) => s.promptNavMode)

  const scrollRef = useRef<HTMLDivElement | null>(null)
  /** 消息区滚动条预留的横向槽宽（`offsetWidth - clientWidth`）：卡片靠右定位
   *  要跨过它才能与气泡右缘对齐。随容器尺寸变化重测。 */
  const [scrollbarGutter, setScrollbarGutter] = useState(0)
  // 提问导航（书签栏 / 移动端把手）与顶部卡片互斥，形态由 promptNavMode 决定。
  // 数据层无条件调用（hooks 规则），仅 enabled 时才挂滚动监听与测量。
  const {
    items: promptItems,
    activeId: activePromptId,
    hiddenCount: promptHiddenCount,
    measure: measurePromptNav,
  } = usePromptNav({
    messages: chatState.messages,
    scrollRef,
    enabled: promptNavMode === 'rail',
    attachmentLabel: t('chat.lastPromptAttachment'),
  })
  const showPromptCard = promptNavMode === 'card'
  const showPromptRail =
    promptNavMode === 'rail' && !isMobile && promptItems.length >= MIN_PROMPT_NAV_ITEMS
  const showPromptHandle =
    promptNavMode === 'rail' && isMobile && promptItems.length >= MIN_PROMPT_NAV_ITEMS
  const promptRailWidth = showPromptRail ? CHAT_PROMPT_RAIL_WIDTH_PX : 0
  const [autoStick, setAutoStickState] = useState(true)
  // 贴底态既是渲染依据（「回到底部」按钮显隐），又要被下方 ResizeObserver 回调读到；
  // 回调不能因为订阅了 state 而每次变化重建 observer（hooks 规则 3-b），故 ref 与
  // state 由同一个写入口同步，读 ref 即读当前贴底态。
  const autoStickRef = useRef(true)
  const setAutoStick = useCallback((v: boolean) => {
    autoStickRef.current = v
    setAutoStickState(v)
  }, [])
  /**
   * 最近一次钉底后的 scrollTop 锚点（null = 尚未钉过底）。
   *
   * 解除贴底态不能只看几何间距：scroll 事件只在帧边界派发，而钉底发生在 DOM 提交
   * 之后——两者之间任何**非 React 来源**的布局变化（图片解码完成、字体替换、定时器
   * 直写 DOM……）都会让这次事件读到 ≥ 阈值的间距，把「跟随中」误判成「用户上翻」并
   * **永久**解除跟随（此后流式也不跟随、回底按钮还得用户自己点）。真实 Chromium 实测：
   * 钉底后 6ms 内容长高 120px，随后为那次钉底派发的 scroll 事件读到 gap=120 即解除。
   * 记下锚点后，只有把视口移到锚点**之上**才算上翻意图。
   */
  const pinnedTopRef = useRef<number | null>(null)
  /**
   * 触顶加载更早历史的**滞后锁**（D6），per-会话两个状态：
   *  · locked——本次加载已发出、尚未解锁。
   *  · movedUp——自上次加载/补偿以来用户是否**向上**滚过（方向判据）。
   *
   * 为什么需要它：前插更早的一页后补偿会把 scrollTop **抬高** delta，若这一页
   * 不高，补偿自身引发的 scroll 事件仍满足「接近顶部」→ 连锁翻页直到历史耗尽。
   * `loadingHistory` 只挡得住「请求在飞」，挡不住「请求已落定、视口仍在窗口内」。
   *
   * 解锁判据为什么是「方向」而不是「绝对位置」：绝对位置（参考实现的
   * scrollTop > 20）会被补偿位移污染——补偿抬位后立即误解锁。方向判据无法被
   * 程序性位移伪造：程序性位移只会把 scrollTop 抬高或等量改写，不产生「向上滚」
   * （所有程序性写都经 writeScrollTop，基准随之同步）。
   *
   * 为什么**不**要求手势（wheel/touchmove）：拖原生滚动条、键盘翻页（PageUp/
   * 方向键）都不产生手势事件，加手势门槛会把这类用户永久锁死在第一页——那是功能
   * 回退。改用「位置确实向上移动过」这一等效信号：它同样无法被程序性位移伪造。
   *
   * per-会话：ChatView 跨 acp→acp 切换**不重挂载**（Layout 只按 runtime_kind
   * 做 key），故按 sid 重置而不是指望重挂载。
   */
  const topLoadStateRef = useRef<{ sid: string | null; locked: boolean; movedUp: boolean }>({
    sid: null,
    locked: false,
    movedUp: false,
  })  /** 上一次观测到的 scrollTop：判「用户向上滚」的基准（程序性写也同步它）。 */
  const lastScrollTopRef = useRef(0)
  /**
   * 上一次观测到的 scrollHeight：内容变矮时浏览器会把 scrollTop **夹紧**（向上
   * 位移），那不是用户滚动，不能算作「向上滚过」。
   */
  const lastScrollHeightRef = useRef(0)
  /**
   * 程序性写 scrollTop 的唯一入口：写入后同步基准，使「相对上次变小」只可能来自
   * 用户的向上滚动。
   */
  const writeScrollTop = useCallback((el: HTMLElement, top: number) => {
    el.scrollTop = top
    lastScrollTopRef.current = el.scrollTop
  }, [])
  /**
   * 把目标元素滚到消息区顶缘下方 `gap`（布局 px）。
   *
   * `getBoundingClientRect()` 是**物理坐标**（CSS zoom 已放大），`scrollTop` 是
   * 元素局部布局单位；两者必须按 `renderScale` 换算。此前三条跳转路径都直接
   * 把物理差值写进 scrollTop，UI 缩放 ≠ 100% 时会多滚/少滚（2026-12-14 审核）。
   */
  const scrollToTargetTop = useCallback(
    (el: HTMLElement, target: HTMLElement, gap: number) => {
      const scale = renderScale(el)
      writeScrollTop(
        el,
        el.scrollTop +
          (target.getBoundingClientRect().top - el.getBoundingClientRect().top) / scale -
          gap,
      )
    },
    [writeScrollTop],
  )
  /** 贴底动作的唯一实现（幂等：已在底部时是空操作）。 */
  const pinToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    writeScrollTop(el, el.scrollHeight)
    // 读回实际位置：浏览器会把 scrollTop 夹到 max，写入值不等于落点。内容不足一屏
    // 时钉底是空操作（scrollTop 恒 0），这种锚点没有区分力，不记。
    if (el.scrollHeight > el.clientHeight) pinnedTopRef.current = el.scrollTop
  }, [writeScrollTop])
  // 「上次输入」跳转聚焦：高亮中的消息 id（目标气泡 accent 描边 + ring 闪烁，
  // 经 highlighted prop 传给 ChatMessageView）。
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null)
  const flashTimerRef = useRef<number | null>(null)
  const flashRafRef = useRef<number | null>(null)
  // 目标气泡（最近一次用户输入）是否已升出消息区视口顶缘：升出（用户正在阅读
  // 这条消息之后的回复）才显示悬浮卡片；在视口内、或用户上翻越过它进入更早
  // 历史（气泡沉到视口下方），都收起——常驻悬浮只会挡内容。
  const [lastPromptAbove, setLastPromptAbove] = useState(false)
  // 「上次输入」悬浮卡片本体：跳转让位需要按卡片实际高度把目标气泡滚到卡片下方。
  const lastPromptCardRef = useRef<HTMLButtonElement | null>(null)
  // 用户滑动消息区时两个悬浮件（「上次输入」卡片 / 「回到底部」按钮）淡出
  // （配套 index.css 的 .is-scrolling 与滑动淡出 token）：state 供 className，
  // 定时器 ref 供「滑动停止后恢复」与卸载清理，手势时间戳 ref 是「这次 scroll
  // 是不是用户在滑」的判据——流式贴底的自动钉底也派发 scroll，但那是内容在动，
  // 浮层在这里必须保持可读。
  const [overlaysDimmed, setOverlaysDimmed] = useState(false)
  const dimTimerRef = useRef<number | null>(null)
  const lastGestureAtRef = useRef(0)
  // 前插更早历史前的 scrollHeight，用于在布局落定后补偿 scrollTop（保住阅读位置）。
  // 带上 sid：请求在途时切走会话，陈旧的 scrollHeight 会被下一个会话的消息变化
  // 消费、给当前视口加无意义偏移（会直接摧毁刚恢复的浏览位置）。
  const prependAnchorRef = useRef<{ sid: string; scrollHeight: number } | null>(null)
  // 待消费的浏览位置恢复令牌（带 sid，防 hydrate 在途时被空内容提前消费）。
  // 由下方「装配恢复令牌」layout effect 写入，贴底 layout effect 在 hydrated
  // 后消费一次。
  const pendingScrollRestoreRef = useRef<{ sid: string; top: number } | null>(null)
  // 会话内搜索（F06）：Ctrl+F 打开（唯一入口——标题栏不放按钮，与像素标题条违和）；
  // 命中未加载时拉「定位页」把消息窗口整体替换到目标附近（计划 D7/D8）。
  const [searchOpen, setSearchOpen] = useState(false)
  /** Ctrl+F 的「聚焦并全选」信号（连续 Ctrl+F = 改查下一项，FileEditor 同款口径）。 */
  const [searchFocusRequest, setSearchFocusRequest] = useState(0)
  /** 待跳转的消息 id：命中未加载时，窗口替换后目标气泡才进 DOM——等渲染落定
   *  再滚动 + 闪烁（滚动时机由下方 layout effect 消费）。 */
  const pendingJumpRef = useRef<string | null>(null)
  /** 聊天面板根容器：供快捷键判定「键盘事件是否落在会话内」。 */
  const chatRootRef = useRef<HTMLDivElement>(null)
  /** 窗口是否已被替换成「定位页」：此时**更新的消息不在窗口内**（计划 D8 的
   *  既定代价），标题栏给出「回到最新消息」出口——否则用户会卡在一段历史里
   *  （「回到底部」只能回到这个窗口的底）。 */
  const [historyReplaced, setHistoryReplaced] = useState(false)

  useEffect(() => {
    // agent 配置列表是聊天气泡兜底名称的来源（agents.display_name）。已释放会话
    // 没有 capabilities 帧（未连接），agentName 缺失时用它回退，避免显示 "agent"。
    if (!loaded) loadAgents()
  }, [loaded, loadAgents])

  useEffect(() => {
    // 卸载（切会话重挂载）时清掉闪烁计时与待挂的 rAF，避免向已卸载组件 setState。
    return () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current)
      if (flashRafRef.current !== null) window.cancelAnimationFrame(flashRafRef.current)
      if (dimTimerRef.current !== null) window.clearTimeout(dimTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!activeSessionId) return
    const sid = activeSessionId
    // 已 hydrate 过的会话不再重复拉取。GET /messages 下发 blocks 列（单个 turn
    // 可达数百 KB，存量旧行更大），而 hydrate 自身有「messages 非空即 bail」守卫
    // ——重复拉取的结果会被整份丢弃，纯浪费一次传输 + JSON.parse + 逐条
    // decodeStoredBlocks，切换会话因此明显卡顿。
    // 跳过是安全的：切换不拆 WS（AcpConnectionManager 持久 slot），live 帧持续进
    // store；commitReplay 重建条目时刻意保留 hydrated；chatStore 无 persist，刷新
    // 页面 states 清空 → hydrated 回 false 自然重新拉取。
    if (useChatStore.getState().states[sid]?.hydrated) return
    let cancelled = false
    // 不传 limit：页大小与字节预算由后端守（只有它知道行实际多大）。
    fetch(`/api/v1/sessions/${encodeURIComponent(sid)}/messages`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled) return
        // 配置快照注入（需在放行 preHydrateBuffer 之前）：已结束会话由 /messages
        // 下发最后已知 configOptions，配置栏置灰只读展示；活会话（agentLive）刷新
        // 时同样注入以消除空窗，但不置灰——随后的 live/replay 配置帧会覆盖并接管。
        if (Array.isArray(data?.configOptions)) {
          useChatStore
            .getState()
            .setConfigSnapshot(sid, parseConfigOptions(data.configOptions), data.agentLive !== true)
        }
        // 上下文用量快照注入（同门控）：usage_update 不随 session/load 重放、广播
        // 无补发，刷新 / 换设备后靠 DB 快照恢复「最后已知」徽章（后端
        // sessions.usage_json，见 src/acp/usage.rs）；随后的 live/replay usage
        // 帧走 preHydrateBuffer 按序覆盖。内存已有值（同页生命周期内切换）时不
        // 注入——此 effect 那时也已早退（hydrated 守卫）。
        if (data?.usage && typeof data.usage === 'object') {
          useChatStore.getState().setUsage(sid, data.usage as Record<string, unknown>)
        }
        if (!data?.messages?.length) return
        useChatStore.getState().hydrate(sid, toChatMessages(data.messages, decodeStoredBlocks), data.nextCursor ?? null)
      })
      .catch(() => {})
      .finally(() => {
        // GET 落定（成功/空/失败）后放行 useAcpChat 的 preHydrateBuffer。
        if (!cancelled) useChatStore.getState().setHydrated(sid, true)
      })
    return () => {
      cancelled = true
    }
  }, [activeSessionId])

  // 聚焦/可见性恢复补拉：本页面生命周期内该会话 WS 断过（`needsCatchUp`）时，
  // 拉一次 DB 最新页合并进 store。根因：后端广播走 tokio broadcast、无补发语义，
  // 断连窗口内落库的内容不会随重连回到前端；而 hydrate 每页面生命周期只跑一次、
  // `load_session` 只走手动「恢复会话」——旧行为下用户要等手动恢复或刷新页面才
  // 看到最新消息。合并规则（跳过 streaming 行 / 同 dbId DB 权威 / user echo
  // 去重 / 前缀对账）见 chatStore.mergeLatestMessages 与
  // docs/dev/plans/2026-10-01-acp-refocus-latest-merge.md D3。
  //
  // 触发点三类（勘误后），共用 catchUpIfNeeded：① 挂载（切会话重挂载——socket
  // 可能在别的会话展示期间断过，标记仍在）；② visibilitychange→visible /
  // window focus（后者覆盖双屏「标签可见但焦点在别窗」，与 useTerminal 可见性
  // 口径一致）；③ 2026-10-04 勘误新增的两条兜底——移动端离开够久后回来强制
  // 置标记补拉（E1）、断连标记在可见态被迟到置位时由 store 跃变直接驱动
  // （E2）。理由：原实现只认「onclose 置标记 + 聚焦」，而移动端切后台冻结
  // 页面 JS 后 onclose 信号不可靠（见上方 RESUME_CATCH_UP_GRACE_MS 注释）。
  // 守卫：hydrated（不抢跑首屏 hydrate 与 preHydrateBuffer）、!replaying（手动
  // 重放自带全量历史，合并与其打架）、in-flight 去重。失败保留标记，下次重试。
  const catchUpInFlightRef = useRef(false)
  /** visibilitychange→hidden 的时刻（null = 未隐藏过 / 已被恢复消费）。 */
  const hiddenAtRef = useRef<number | null>(null)
  const catchUpIfNeeded = useCallback(async () => {
    const sid = activeSessionId
    // 隐藏态不抢跑：挂载/事件排定的错峰定时器可能在页面已隐藏后才执行，
    // 必须在此按执行时刻的可见性重新判定，而不是只在排定入口检查。
    if (!sid || catchUpInFlightRef.current || document.hidden) return
    const st = useChatStore.getState().states[sid]
    // loadingHistory = 上拉分页在飞：补拉与其互斥（两请求都动消息列表 + 滚动锚点，
    // 并发落定顺序不可控）。补拉失败保留标记，下次事件重试，无损失。
    if (!st?.hydrated || st.replaying || !st.needsCatchUp || st.loadingHistory) return
    catchUpInFlightRef.current = true
    try {
      const r = await fetch(`/api/v1/sessions/${encodeURIComponent(sid)}/messages`)
      // 不 ok 也保留标记：下次聚焦/挂载重试，不打扰用户。
      if (!r.ok) return
      const data = await r.json().catch(() => null)
      const merged = toChatMessages(
        Array.isArray(data?.messages) ? (data.messages as StoredMessage[]) : [],
        decodeStoredBlocks,
      )
      useChatStore.getState().mergeLatestMessages(sid, merged)
      // RAW 残留收敛（2026-08-18 方案 B 同源）：turn 在断连期间结束 ⇒ prompt_done
      // 无人接收 ⇒ 该行停在原始帧态（体积大两个数量级）。合并进来的完整行若
      // rawStored，带 dbId 回写——后端 id 路径只 UPDATE blocks 不 INSERT，不产
      // 幽灵行。写回失败不阻塞补拉落定（postSyncPayload 已在上层日志记录失败，
      // 下次 hydrate 仍会收敛）。
      void postSyncPayload(
        sid,
        merged.flatMap((m) => {
          const entry = storedRawRowToSyncPayload(m)
          return entry ? [entry] : []
        }),
      )
      useChatStore.getState().setNeedsCatchUp(sid, false)
    } catch {
      // 网络异常：保留标记。
    } finally {
      catchUpInFlightRef.current = false
    }
  }, [activeSessionId])

  /**
   * E1：移动端「离开够久后回来」的恢复兜底。冻结期内断连信号（onclose）不可
   * 靠——迟到（晚于 visibilitychange 派发）或缺失（WebKit 类不补派）。这里不
   * 试图区分，直接按「页面真的离开过 ≥ 阈值 + 移动端」置标记，随后的
   * catchUpIfNeeded 走与正常断连完全相同的合并路径（幂等；桌面端 JS 不冻结，
   * 信号可靠，不受本兜底影响）。
   * appStore.isMobile 与 hiddenAtRef 都经 getState()/ref 读取而不作依赖——
   * 免得媒体查询翻转或每次隐藏都重建下方监听。
   */
  const forceResumeCatchUp = useCallback(() => {
    const sid = activeSessionId
    if (!sid || document.hidden) return
    const awayMs = hiddenAtRef.current !== null ? Date.now() - hiddenAtRef.current : 0
    if (awayMs < RESUME_CATCH_UP_GRACE_MS) return
    hiddenAtRef.current = null
    if (!useAppStore.getState().isMobile) return
    useChatStore.getState().setNeedsCatchUp(sid, true)
    if (import.meta.env.DEV) {
      console.debug('[ACP catch-up] resume fallback after', awayMs, 'ms hidden')
    }
  }, [activeSessionId])

  // 补拉错峰（2026-10-10 计划 D2）：可见性/聚焦恢复的同一帧里挤着 flushLiveBuffer
  // （隐藏期积压 + 兜底定时器残留）与本组件的重渲染，GET /messages 的发起与合并
  // （mergeLatestMessages 尾部扫描 + scanTodoBoard 全列表扫描）挪到独立的短延迟任务，
  // 让用户的输入事件排在这些工作之前。flush 保持同步不动（内容正确性的一部分，
  // 已有上限）。requestIdleCallback 在 Safari 不存在、移动端「空闲」可能很久不来
  // （用户正盯着屏幕），降级 setTimeout(0) 而非死等 idle。已排定未执行的任务去重
  // （visibilitychange + focus + pageshow 常连续触发）；卸载时取消。
  const CATCH_UP_IDLE_TIMEOUT_MS = 200
  const cancelPendingCatchUpRef = useRef<(() => void) | null>(null)
  const scheduleCatchUp = useCallback(() => {
    if (cancelPendingCatchUpRef.current !== null) return
    const run = () => {
      cancelPendingCatchUpRef.current = null
      void catchUpIfNeeded()
    }
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(run, { timeout: CATCH_UP_IDLE_TIMEOUT_MS })
      cancelPendingCatchUpRef.current = () => window.cancelIdleCallback(id)
    } else {
      const id = window.setTimeout(run, 0)
      cancelPendingCatchUpRef.current = () => window.clearTimeout(id)
    }
  }, [catchUpIfNeeded])
  useEffect(
    () => () => {
      cancelPendingCatchUpRef.current?.()
      cancelPendingCatchUpRef.current = null
    },
    [],
  )

  useEffect(() => {
    scheduleCatchUp()
  }, [scheduleCatchUp])

  useEffect(() => {
    const onVisible = () => {
      if (document.hidden) {
        // 记下离开时刻：移动端冻结从这一刻起算，恢复时按 E1 兜底补拉。
        hiddenAtRef.current = Date.now()
        return
      }
      forceResumeCatchUp()
      scheduleCatchUp()
    }
    // 窗口聚焦（页面本就可见、焦点从别窗回来）没有 hidden→visible 迁移，
    // hiddenAtRef 为 null ⇒ E1 不触发，只走既有标记路径。
    const onFocus = () => {
      scheduleCatchUp()
    }
    // bfcache / 标签恢复（iOS 切 app 回来的常见形态）：冻结期内 socket 被对端
    // 重置且页面不补派 onclose；persisted 恢复同样按 E1 兜底，不等 visibility。
    const onPageShow = (e: Event) => {
      if ((e as PageTransitionEvent).persisted) forceResumeCatchUp()
      scheduleCatchUp()
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onFocus)
    window.addEventListener('pageshow', onPageShow)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('pageshow', onPageShow)
    }
  }, [catchUpIfNeeded, forceResumeCatchUp])

  /**
   * E2：断连标记在「页面已可见」态才由 false→true 时立即补拉一次。
   * 两种来路：移动端恢复后浏览器补派的迟到 onclose（标记置位时 visibility
   * 事件早已消费完，不会再有一次「聚焦」）；桌面可见态意外断开。原实现只等
   * 「用户下一次失焦回来」，缺失该事件时 store 永久陈旧——与不置标记同效。
   * 经 store subscribe 而非响应式订阅：补拉本身会 clear/保留标记，useSync
   * 订阅这条自反路径会自触发。
   */
  useEffect(() => {
    const sid = activeSessionId
    if (!sid) return
    return useChatStore.subscribe((s, p) => {
      const now = s.states[sid]?.needsCatchUp === true
      const was = p.states[sid]?.needsCatchUp === true
      if (now && !was && !document.hidden) scheduleCatchUp()
    })
  }, [activeSessionId, scheduleCatchUp])

  // 上拉加载更早的一页历史。首屏只取最近一页（后端按条数 + 字节双预算切页），
  // 用户滚到顶部才继续向前取——绝大多数切换只关心最新那批记录。
  const loadOlderHistory = useCallback(async () => {
    const sid = activeSessionId
    if (!sid) return
    // 补拉在飞时上拉与其互斥（双向：catchUpIfNeeded 读 loadingHistory，这里读
    // catchUpInFlightRef）——两个请求都动消息列表与滚动锚点，并发落定顺序不可控。
    if (catchUpInFlightRef.current) return
    const s = useChatStore.getState()
    const st = s.states[sid]
    const cursor = st?.historyCursor
    // cursor 为 null/undefined = 已到历史开头；loadingHistory = 已有请求在飞。
    if (!cursor || st?.loadingHistory) return
    s.beginLoadHistory(sid)
    // 滞后锁上闩：本次加载发出后禁止再次触发，直到用户自己向上滚过。
    // 连锁翻页的根因是「前插补偿抬高 scrollTop → 补偿引发的 scroll 事件仍满足
    // 近顶条件 → 再次触发」；loadingHistory 只挡得住「请求在飞」，挡不住「已落定」。
    // movedUp 清零：本次加载之前的上滚不代表「看了新一页」，不能用来解锁。
    const lockState = topLoadStateRef.current
    lockState.locked = true
    lockState.movedUp = false
    try {
      const r = await fetch(
        `/api/v1/sessions/${encodeURIComponent(sid)}/messages?before=${encodeURIComponent(cursor)}`,
      )
      const data = r.ok ? await r.json() : null
      // 前插前记录当前 scrollHeight，供 layout effect 补偿滚动位置。
      const el = scrollRef.current
      prependAnchorRef.current = el ? { sid, scrollHeight: el.scrollHeight } : null
      useChatStore
        .getState()
        .prependMessages(sid, toChatMessages(data?.messages ?? [], decodeStoredBlocks), data?.nextCursor ?? null)
    } catch {
      // 网络失败：清 in-flight 但保留游标，用户再次上拉即重试。
      prependAnchorRef.current = null
      // 失败必须解锁：否则用户再也触发不了重试（触发条件要求「未上闩」）。
      lockState.locked = false
      lockState.movedUp = false
      useChatStore.getState().prependMessages(sid, [], cursor)
    }
  }, [activeSessionId])

  // 前插补偿：内容变高后把 scrollTop 前移同样的量，视口停在用户原来读的那一行。
  // 必须用 layout effect（在浏览器绘制前改 scrollTop），否则会闪一帧跳动。
  //
  // 顺带把滞后锁的基准重置：补偿把视口整体推下 delta，此刻起「用户向上滚过」
  // 重新从零计——补偿本身不是用户意图，不能算作解锁依据（这正是 D6 的核心防线：
  // 补偿抬高 scrollTop 后仍落在近顶窗口内，若无锁就会连锁翻页直到历史耗尽）。
  useLayoutEffect(() => {
    const el = scrollRef.current
    const anchor = prependAnchorRef.current
    if (!el || anchor === null) return
    prependAnchorRef.current = null
    // 请求在途时切走了会话：锚点属于上一个会话，丢弃。
    if (anchor.sid !== activeSessionId) return
    const delta = el.scrollHeight - anchor.scrollHeight
    if (delta !== 0) writeScrollTop(el, el.scrollTop + delta)
    const lockState = topLoadStateRef.current
    if (lockState.sid === anchor.sid) lockState.movedUp = false  }, [chatState.messages, chatState.loadingHistory, activeSessionId, writeScrollTop])

  // 「浏览位置记忆」装配：进入会话时把上次离开的位置装进一次性令牌，交给下方
  // 贴底 layout effect 在 hydrated 后消费。**必须声明在贴底 effect 之前**——同一
  // 提交内 layout effect 按声明序执行，passive effect 赶不上贴底 effect 对本会话
  // 的第一次执行。
  useLayoutEffect(() => {
    if (!activeSessionId) return
    const top = getChatScrollMemory(activeSessionId)
    if (top === null) {
      // 无记忆（首次进入 / 用户已主动置底 / 刚刷新）：贴底态归一。ChatView 跨
      // acp→acp 切换不重挂载（Layout 只按 runtime_kind 做 key），不复位的话
      // 「在 A 上翻后切到 B」会让 B 停在 A 的滚动偏移上且不跟随新内容。
      pendingScrollRestoreRef.current = null
      setAutoStick(true)
      return
    }
    pendingScrollRestoreRef.current = { sid: activeSessionId, top }
  }, [activeSessionId, setAutoStick])

  // 跟随中，内容一变就把底缘钉回来。用 layout effect（绘制前）而非 passive effect：
  // 后者要等浏览器把「提交后跑 effect」的任务排进下一轮，在 DOM 已长高、scrollTop 还
  // 没钉的窗口里一旦派发 scroll 事件就会被读成「用户上翻」；内层 thinking/工具容器一直
  // 用 useLayoutEffect 钉底也是这个道理。deps 必须覆盖「滚动内容高度的全部来源」，而不是
  // 只有消息本体：思考指示（sending）、重放指示（replaying）、终端事件、更早历史加载
  // 指示都会让内容长高而不改 messages——deps 漏掉任何一项，跟随都会在没有任何 scroll
  // 事件的情况下静默失效（autoStick 仍是 true，视口却停在半空，连「回到底部」按钮都
  // 不显示）。新增滚动内容内的条件渲染时必须同步登记到这里。
  useLayoutEffect(() => {
    // 先消费恢复令牌（门控：同会话 + hydrate 完成），成功恢复则本次不钉底。
    const pending = pendingScrollRestoreRef.current
    if (pending && pending.sid === activeSessionId && chatState.hydrated) {
      pendingScrollRestoreRef.current = null
      const el = scrollRef.current
      if (el) {
        const maxTop = el.scrollHeight - el.clientHeight
        if (maxTop > 0) {
          const top = Math.max(0, Math.min(pending.top, maxTop))
          writeScrollTop(el, top)
          // 回写夹紧后的实际值（同时刷新新鲜度）：内容变矮时下次以实际位置为准。
          setChatScrollMemory(activeSessionId, top)
          setAutoStick(false)
          return
        }
      }
      // 内容不足一屏：没有可恢复的位置，维持贴底。
      setAutoStick(true)
    }
    if (!autoStick) return
    pinToBottom()
  }, [
    chatState.messages,
    chatState.sending,
    chatState.loadingHistory,
    chatState.terminalEvents,
    chatState.hydrated,
    isReplaying,
    activeSessionId,
    autoStick,
    pinToBottom,
    setAutoStick,
    writeScrollTop,
  ])

  // 最近一次用户输入（已送达）：「上次输入」悬浮卡片的展示与跳转目标。undelivered
  // 是断连留痕、从未真正发往 agent，不算一次输入，也不作为跳转目标。
  const lastUserMessage = [...chatState.messages].reverse().find(
    (m) => m.role === 'user' && !m.undelivered,
  )
  // 卡片预览：压平空白成单行（超宽由 ellipsis 截断，完整内容经 title hover 查看）；
  // 纯附件消息（无正文）给占位文案。
  const lastPromptPreview = lastUserMessage
    ? lastUserMessage.text.replace(/\s+/g, ' ').trim() || t('chat.lastPromptAttachment')
    : ''

  // 气泡相对消息区视口的位置三分，卡片只在第三种形态显示：
  // · 视口内（与视口有重叠）→ 收起——用户正看着这条消息；
  // · 沉到视口下方 → 收起——用户已上翻越过它、正在浏览更早的历史（多轮会话
  //   才有此形态），指向最新输入的卡片在这里只是挡内容的常驻物；
  // · 升到视口上方（底缘越过顶缘，含 ≤ CHAT_PROMPT_ABOVE_SLACK_PX 的顶缘残条
  //   ——那一段本来就被卡片盖住）→ 显示——用户正在阅读这条消息之后的回复，
  //   卡片作为「你最后问了什么」的参照，点击跳回该气泡。
  // useCallback 仅为给下方 effect 当稳定依赖（hooks 规则 3-b），测量本身很轻。
  const isLastPromptAboveViewport = useCallback(() => {
    const el = scrollRef.current
    if (!el || !lastUserMessage) return false
    const bubble = el.querySelector<HTMLElement>(
      `[data-chat-msg-id="${lastUserMessage.id}"]`,
    )
    if (!bubble) return false
    return (
      bubble.getBoundingClientRect().bottom <= el.getBoundingClientRect().top + CHAT_PROMPT_ABOVE_SLACK_PX
    )
  }, [lastUserMessage])

  // 会话切换：滞后锁与滚动快照一并重置（ChatView 跨 acp→acp 切换**不重挂载**，
  // Layout 只按 runtime_kind 做 key，故按 sid 判而非指望重挂载）。
  //
  // 为什么用 effect 而不是「在 handleScroll 里比对 sid」：切换会话本身不产生
  // scroll 事件，若只在滚动时比对，旧会话残留的锁会一直挂着——直到新会话恰好
  // 滚一次才被清掉。effect 让「切会话即刻解锁」，不依赖后续是否有滚动。
  //
  // 重置后新会话首次触顶即可加载（锁不跨会话继承）。
  useLayoutEffect(() => {
    const lockState = topLoadStateRef.current
    if (lockState.sid === activeSessionId) return
    lockState.sid = activeSessionId
    lockState.locked = false
    lockState.movedUp = false
    const el = scrollRef.current
    if (el) {
      lastScrollTopRef.current = el.scrollTop
      lastScrollHeightRef.current = el.scrollHeight
    }
  }, [activeSessionId])

  const handleScroll = () => {
    const el = scrollRef.current
    if (!el) return
    // 滞后锁记账：判「用户是否向上滚过」。程序性位移（前插补偿、钉底、跳转、
    // 恢复位置）全部经 writeScrollTop 写入，基准随之同步，故不会计入——这是
    // 「锁不会被补偿位移伪造解锁」的关键。
    const lockState = topLoadStateRef.current
    // 内容变矮 → 浏览器把 scrollTop 夹紧（向上位移）：那不是用户滚动，不计。
    const shrank = el.scrollHeight < lastScrollHeightRef.current
    if (!shrank && el.scrollTop < lastScrollTopRef.current) lockState.movedUp = true
    lastScrollTopRef.current = el.scrollTop
    lastScrollHeightRef.current = el.scrollHeight
    // 解锁：用户确实向上滚过。补偿把 scrollTop 抬高（是向下），故补偿引发的
    // scroll 事件贡献 0，不会误解锁——这正是 D6 要防的连锁翻页。
    if (lockState.locked && lockState.movedUp) lockState.locked = false
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < CHAT_STICK_THRESHOLD_PX
    if (atBottom) {
      // 贴底（含用户滚回底部）：把锚点同步到实际位置——内容变矮时浏览器会夹紧
      // scrollTop，旧锚点会停在更大的值上，令下面的「是否上翻」比较失真。
      pinnedTopRef.current = el.scrollTop
      setAutoStick(true)
      // 用户回到底部 = 主动置底：不再记忆离开前的浏览位置。
      if (activeSessionId) clearChatScrollMemory(activeSessionId)
    } else if (
      autoStickRef.current &&
      pinnedTopRef.current !== null &&
      el.scrollTop >= pinnedTopRef.current
    ) {
      // 跟随中，且视口没有移到锚点之上 → 这次 scroll 事件不是上翻意图，而是钉底之后
      // 内容又长高（或容器又变矮）被延迟观察到的结果（见 pinnedTopRef 注释）。补钉一次
      // 并保持跟随：按间距判定会让贴底态在无任何用户操作时被永久解除。
      pinToBottom()
    } else {
      // 视口移到了锚点之上（或本就不在跟随）：用户上翻，解除跟随并保留阅读位置。
      setAutoStick(false)
      // 写穿保存：每次真实滚动都记下当前位置，离开会话时无需任何补存动作。
      if (activeSessionId) setChatScrollMemory(activeSessionId, el.scrollTop)
    }
    if (showPromptCard) setLastPromptAbove(isLastPromptAboveViewport())
    // 用户滑动中把消息区两个悬浮件淡出（index.css 的 .is-scrolling）：它们悬浮在
    // 消息区顶/底缘，滑动时会盖住从下面滑过的正文，淡出让出阅读带；静止
    // CHAT_DIM_IDLE_MS 后恢复，点击跳转不受影响。只放大手势窗口内的 scroll——
    // 流式期间的自动钉底同样派发 scroll，但那是内容在动、用户在读，浮层在这里
    // 必须保持可读。
    if (Date.now() - lastGestureAtRef.current <= CHAT_GESTURE_LINGER_MS) {
      if (dimTimerRef.current !== null) window.clearTimeout(dimTimerRef.current)
      dimTimerRef.current = window.setTimeout(() => {
        dimTimerRef.current = null
        setOverlaysDimmed(false)
      }, CHAT_DIM_IDLE_MS)
      setOverlaysDimmed(true)
    }
    // 触顶加载更早历史。三个判定各司其职，**不能混用**：
    //  · 溢出——内容确实比视口高才可滚；否则 scrollTop 恒为 0，会在 autoStick
    //    仍为 true 的状态下自动拉取并被贴底逻辑拽回底部。
    //  · 近顶——预取窗口按视口比例（1.5 屏），比固定像素贴合不同视口与字号。
    //  · 滞后锁——前插补偿会把 scrollTop 抬高，若此时仍满足近顶条件就会连锁
    //    翻页直到历史耗尽（loadingHistory 只挡得住「请求在飞」，挡不住「已落定」）。
    const scrollable = el.scrollHeight > el.clientHeight + TOP_LOAD_OVERFLOW_SLACK_PX
    const nearTop = el.scrollTop < el.clientHeight * TOP_LOAD_NEAR_TOP_VIEWPORTS
    if (scrollable && nearTop && !lockState.locked) void loadOlderHistory()
  }

  // 用户滑动手势的记录点（wheel / 触摸拖动）：必须与 scroll 事件解耦——scroll
  // 事件分不清「用户在滑」和「流式内容长高被贴底钉回」，悬浮件淡出只认前者。
  // passive：只读时间戳，不拦截默认滚动。
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const markGesture = () => {
      lastGestureAtRef.current = Date.now()
    }
    el.addEventListener('wheel', markGesture, { passive: true })
    el.addEventListener('touchmove', markGesture, { passive: true })
    return () => {
      el.removeEventListener('wheel', markGesture)
      el.removeEventListener('touchmove', markGesture)
    }
  }, [])

  // 点提示条：立即滚到底并恢复自动跟随，提示条随隐。
  const handleJumpToBottom = () => {
    pinToBottom()
    setAutoStick(true)
    if (activeSessionId) clearChatScrollMemory(activeSessionId)
  }

  // 离开底部即显示（内容不足一屏不会滚出底部，恒隐）：既是流式期间的「有新输出」
  // 入口，也是会话结束/空闲时回看历史的回底入口——不依赖尾部是否有新内容到达。
  const showJumpToBottom = !autoStick

  // 气泡可见性决定卡片显隐。测量依赖滚动位置与 DOM 布局，两者都不进 React state，
  // 三条重测路径各管一摊：
  // · 滚动 → handleScroll（上面）；
  // · 消息/目标变化 → 本 effect deps；
  // · 容器尺寸变化（拖面板宽度 / 窗口 resize / 键盘收放 / todo 看板与输入区长高，
  //   既不滚动也不改消息）→ ResizeObserver。
  // 显隐在绘制前落定（layout effect + RO 渲染步回调），卡片不会闪现一帧再消失；
  // 同值 setState 被 React 合并，不会成环。同一个 RO 回调还负责贴底态的容器侧重钉
  // （见下方注释与 docs/dev/debug-patterns/layout-visual.md 模式 8）。
  useLayoutEffect(() => {
    if (showPromptCard) setLastPromptAbove(isLastPromptAboveViewport())
    else setLastPromptAbove(false)
    const el = scrollRef.current
    if (!el) return
    const syncScrollbarGutter = () => {
      const gutter = el.offsetWidth - el.clientWidth
      setScrollbarGutter((prev) => (prev === gutter ? prev : gutter))
    }
    // 首帧就读：卡片在气泡升出视口时就可能渲染，等 RO 第一次回调会晚一拍。
    syncScrollbarGutter()
    const ro = new ResizeObserver(() => {
      if (showPromptCard) setLastPromptAbove(isLastPromptAboveViewport())
      // 容器尺寸变化不触发 scroll 事件，而浏览器只在滚动容器可见时才替我们保住底缘
      // ——移动端三面板同挂在一条 300% 宽 strip 上，聊天面板离屏（切到 sidebar/files）
      // 时 todo 看板 / 权限条 / 输入区长高把消息区压矮，底缘会直接掉下去且全程无事件，
      // 贴底态却仍是 true（连「回到底部」按钮都不显示），切回来即「没追底」。跟随中
      // 就在这里自己重钉；用户已上翻（autoStick=false）时不动，阅读位置不受影响。
      syncScrollbarGutter()
      if (autoStickRef.current) pinToBottom()
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [isLastPromptAboveViewport, pinToBottom, showPromptCard])

  // 高亮闪烁（目标气泡 accent 描边 + ring 闪烁）：「上次输入」跳转与搜索结果
  // 跳转共用同一套机制（计划 D9——不新造一条高亮通道）。
  // 同一目标已在闪烁中再点一次时，先摘 class、下一帧重挂，CSS 动画得以重放。
  const flashMessage = useCallback(
    (messageId: string) => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current)
      if (flashRafRef.current !== null) window.cancelAnimationFrame(flashRafRef.current)
      const armFlash = () => {
        setHighlightedMessageId(messageId)
        flashTimerRef.current = window.setTimeout(() => {
          setHighlightedMessageId(null)
          flashTimerRef.current = null
        }, CHAT_MSG_FLASH_MS)
      }
      if (highlightedMessageId === messageId) {
        setHighlightedMessageId(null)
        flashRafRef.current = window.requestAnimationFrame(() => {
          flashRafRef.current = null
          armFlash()
        })
      } else {
        armFlash()
      }
    },
    [highlightedMessageId],
  )

  // 提问书签 / 移动端列表跳转：把目标气泡滚到消息区顶缘下方一点，再短暂
  // accent 描边闪烁。不居中——从导航跳回提问时，用户接下来要看的是它**之后**
  // 的回复，顶部对齐比垂直居中留出更多上下文。
  const handleJumpToPrompt = useCallback(
    (messageId: string) => {
      const el = scrollRef.current
      if (!el) return
      const bubble = el.querySelector<HTMLElement>(`[data-chat-msg-id="${messageId}"]`)
      if (!bubble) return
      scrollToTargetTop(el, bubble, CHAT_PROMPT_JUMP_TOP_PX)
      flashMessage(messageId)
      measurePromptNav()
    },
    [flashMessage, measurePromptNav, scrollToTargetTop],
  )

  // 跳转聚焦「上次输入」：滚动让目标气泡落到悬浮卡片下方（卡片悬浮在消息区顶缘，
  // 不让位会正好盖住目标），再短暂 accent 描边闪烁。
  // 高亮经 highlighted prop 传入 ChatMessageView（memo 浅比较，仅目标气泡重渲染）。
  // id 来源为前端 genId（uuid / msg-<数字>）与后端 uuid 行 id，均不含选择器
  // 元字符，属性选择器无需转义（CSS.escape 在 jsdom 测试环境不可用）。
  const handleJumpToLastPrompt = () => {
    const el = scrollRef.current
    if (!el || !lastUserMessage) return
    const bubble = el.querySelector<HTMLElement>(
      `[data-chat-msg-id="${lastUserMessage.id}"]`,
    )
    if (!bubble) return
    const cardH = lastPromptCardRef.current?.offsetHeight ?? 0
    const cardTop = isMobile ? CHAT_PROMPT_CARD_TOP_MOBILE_PX : CHAT_PROMPT_CARD_TOP_PX
    scrollToTargetTop(el, bubble, cardTop + cardH + CHAT_JUMP_TOP_GAP_PX)
    flashMessage(lastUserMessage.id)
  }

  // 滚动到指定消息气泡并闪烁（搜索结果跳转用）：目标滚到视口中部——既避开顶部
  // 悬浮的「上次输入」卡片，也不贴底（贴底会被跟随逻辑拉回底部）。
  const jumpToMessage = useCallback(
    (messageId: string) => {
      const el = scrollRef.current
      if (!el) return
      const bubble = el.querySelector<HTMLElement>(`[data-chat-msg-id="${messageId}"]`)
      if (!bubble) return
      const bubbleRect = bubble.getBoundingClientRect()
      const elRect = el.getBoundingClientRect()
      const scale = renderScale(el)
      writeScrollTop(
        el,
        el.scrollTop +
          (bubbleRect.top - elRect.top) / scale -
          (elRect.height - bubbleRect.height) / scale / 2,
      )
      flashMessage(messageId)
    },
    [flashMessage, writeScrollTop],
  )

  // 搜索结果跳转（计划 D7/D8）：命中已在窗口内 → 直接滚 + 闪；**不在**（命中消息
  // 通常还没被前端加载）→ 拉「定位页」把窗口整体替换到目标附近，再滚 + 闪。
  const handleSearchJump = useCallback(
    async (hit: ChatSearchHit) => {
      const sid = activeSessionId
      if (!sid) return
      const messages = useChatStore.getState().states[sid]?.messages ?? []
      const inWindow = messages.some((m) => m.id === hit.id || m.dbId === hit.id)
      if (!inWindow) {
        try {
          const r = await fetch(
            `/api/v1/sessions/${encodeURIComponent(sid)}/messages?at=${encodeURIComponent(hit.cursor)}`,
          )
          if (!r.ok) return
          const data = await r.json()
          // 定位页**替换**窗口（D8）：前插会让目标与已加载的新消息之间出现空洞，
          // 滚动位置计算随之失真；替换后「继续上翻加载更早」从该页最旧行接上。
          useChatStore
            .getState()
            .replaceMessages(
              sid,
              toChatMessages(data?.messages ?? [], decodeStoredBlocks),
              data?.nextCursor ?? null,
            )
          // 目标气泡此刻才进 DOM——记下待跳转目标，由下方 layout effect 消费。
          pendingJumpRef.current = hit.id
          setHistoryReplaced(true)
        } catch {
          // 定位页拉取失败：留在原地（检索是旁路能力，不该打断聊天）。
        }
        return
      }
      jumpToMessage(hit.id)
    },
    [activeSessionId, jumpToMessage],
  )

  // 回到最新消息：把窗口换回最新一页（定位页替换后更新的消息不在窗口内）。
  const handleBackToLatest = useCallback(async () => {
    const sid = activeSessionId
    if (!sid) return
    try {
      const r = await fetch(`/api/v1/sessions/${encodeURIComponent(sid)}/messages`)
      if (!r.ok) return
      const data = await r.json()
      useChatStore
        .getState()
        .replaceMessages(
          sid,
          toChatMessages(data?.messages ?? [], decodeStoredBlocks),
          data?.nextCursor ?? null,
        )
      setHistoryReplaced(false)
    } catch {
      // 拉取失败：保持现状（用户可再点一次）。
    }
  }, [activeSessionId])

  // 窗口替换后目标气泡才进 DOM：等消息列表落定再滚动 + 闪烁（layout effect：
  // 必须在浏览器绘制前完成滚动，否则会先看到视口停在别处、再跳过去）。
  useLayoutEffect(() => {
    const targetId = pendingJumpRef.current
    if (!targetId) return
    pendingJumpRef.current = null
    jumpToMessage(targetId)
  }, [chatState.messages, jumpToMessage])

  // 切会话时收起搜索条并清空结果：ChatView 跨 acp→acp 切换**不重挂载**，不收的话
  // 上一会话的命中会串到新会话（计划 Phase 2）。
  useEffect(() => {
    setSearchOpen(false)
    setHistoryReplaced(false)
  }, [activeSessionId])

  // ACP 会话窗口键盘快捷键集中管理（Shift+Tab 切换 mode、Ctrl+F 打开搜索等）。
  // 必须置于所有提前 return 之前，遵守 React Hooks 调用顺序规则。
  const onKeyDown = useChatShortcuts({
    configOptions: chatState.configOptions,
    setConfigOption,
    rootRef: chatRootRef,
    onSearch: () => {
      setSearchOpen(true)
      setSearchFocusRequest((n) => n + 1)
    },
  })

  const handleSend = useCallback(
    (text: string, images?: ImageAttachment[], files?: FileAttachment[]) => {
      // busy 时不直接发送，而是排队：agent 跑完这一轮 (prompt_done) 后 useAcpChat 自动 drain。
      // 详见 docs/architecture/adr/0001-acp-queue-drain-location.md。N=1 约束：队列满时 ChatInput
      // 里的 Queue 按钮已 disabled，这里是 belt-and-suspenders 兜底（理论上进入这里的
      // 路径只走 idle 态；busy 走 enqueue 路径不调用 handleSend）。
      // 附件仅支持 idle 直发（队列槽是纯 string），busy 入队时丢弃附件是预期行为
      // ——ChatInput 已在带附件时禁用 Queue，此路径不会带附件进入。
      // 从 store 读 sending（而非闭包 chatState），保证回调引用稳定供 ChatMessageView
      // memo 命中，语义不变：两者都是调用时刻的当前状态。
      if (!activeSessionId) return
      const s = useChatStore.getState()
      if (s.states[activeSessionId]?.sending) {
        s.enqueueMessage(activeSessionId, text)
        return
      }
      sendPrompt(text, images, files)
      // Re-stick so the user's own message is visible + next chunk scrolls in.
      setAutoStick(true)
      clearChatScrollMemory(activeSessionId)
    },
    [activeSessionId, sendPrompt, setAutoStick],
  )

  // F02 重新生成：取最后一条用户消息重发，assistant 回复追加不替换。
  // sending 时走 enqueue+cancel（同 Send Now 的 drain 路径，天然规避与队列的竞态）。
  const handleRegenerate = useCallback(() => {
    if (!activeSessionId) return
    const s = useChatStore.getState()
    const msgs = s.states[activeSessionId]?.messages ?? []
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user' && !m.undelivered)
    if (!lastUser) return
    if (s.states[activeSessionId]?.sending) {
      s.enqueueMessage(activeSessionId, lastUser.text)
      cancel()
      return
    }
    sendPrompt(lastUser.text)
    setAutoStick(true)
    clearChatScrollMemory(activeSessionId)
  }, [activeSessionId, sendPrompt, cancel, setAutoStick])

  // D4 复制正文：统一走 utils/clipboard.ts 的 copyWithToast（成败各一条 toast）。
  // getState-action 约定：不订阅 store，保持回调引用稳定供 ChatMessageView memo 命中。
  const handleCopyMessage = useCallback((text: string) => {
    void copyWithToast(text, t('chat.msg.copySuccess'), t('chat.msg.copyFailed'))
  }, [t])

  // D7 引用到输入框：写入 pendingInsert 通道，ChatInput 按 sessionId 消费。
  const handleQuoteMessage = useCallback((text: string) => {
    if (!activeSessionId) return
    useChatStore.getState().requestInsert(activeSessionId, text)
  }, [activeSessionId])

  // No session: empty-state placeholder matching Terminal.tsx's look.
  if (!activeSession) {
    return (
      <div
        style={{
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--bg-base)',
          color: 'var(--text-faint)',
          fontFamily: READER_FONT,
        }}
      >
        <div className="panel-title-bar">
          <span>◆</span>
          <span>chat</span>
        </div>
        <div className="flex-1 flex items-center justify-center">
          <div style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: 14 }}>
            {t('chat.noSession')}
          </div>
        </div>
      </div>
    )
  }

  const handleCancelQueued = () => {
    if (!activeSessionId) return
    useChatStore.getState().clearQueuedMessage(activeSessionId)
  }

  // Send Now on queued chip: 调 cancel() 打断当前 in-flight prompt。
  // 不需要手动调 sendPrompt——现有 useAcpChat 的 prompt_done 分支已经有 drain
  // 逻辑（加 queuedMessage → 调 sendPrompt），cancelled prompt 结束时 drain 自动
  // 触发，队列里的消息随后发出。选这个路径避免 cancel+sendPrompt 的 race condition
  // （旧 prompt_done 在新 in-flight 期间到达会把 sending 拉成 false，造成 UI 闪烁）。
  const handleSendNowQueued = () => {
    cancel()
  }

  // 归档会话：进程必然已释放，只读查看历史。不显示「恢复会话」——
  // 恢复前必须先在 Sidebar 取消归档（否则归档态下 spawn 出新进程，语义混乱）。
  const archived = activeSession?.archived_at != null
  // 进程已被释放（手动 release / reaper 自动回收 / 后端重启）且未重新连接时，
  // 也应展示「恢复会话」按钮。acp_process_alive 由 Sidebar 的会话列表轮询刷新，
  // 因而释放后能即时（最多一个轮询周期）反映到 UI，无需刷新页面。
  const released =
    !archived && activeSession?.runtime_kind === 'acp' && activeSession?.acp_process_alive === false
  const showRestore = !archived && (chatState.sessionEnded || released)

  const titleChip = (() => {
    if (archived) {
      return <span className="title-bar-badge">● ARCHIVED</span>
    }
    if (chatState.sessionEnded) {
      return <span className="title-bar-badge badge-danger">● DEAD</span>
    }
    if (released) {
      return <span className="title-bar-badge badge-danger">● DEAD</span>
    }
    switch (connectionState) {
      case 'connecting':
        return <span className="title-bar-badge">● LINK</span>
      case 'connected':
        return <span className="title-bar-badge">● LIVE</span>
      case 'error':
        return <span className="title-bar-badge">● FAIL</span>
      case 'disconnected':
      default:
        return <span className="title-bar-badge">● OFF</span>
    }
  })()

  // 恢复重放期间禁止输入：`load_session` 未完成时发送 prompt 会与重放竞态，
  // agent 可能落出空 assistant 行（2026-10-19 正式库会话实测）。
  const inputDisabled =
    chatState.sessionEnded || connectionState !== 'connected' || isReplaying

  return (
    <div
      ref={chatRootRef}
      onKeyDown={onKeyDown}
      style={{
        height: '100%',
        // 显式宽度：消息行的 85% 上限、浮层 clamp 都以「行宽」为基准。行宽过去
        // 只靠 flex column 的 stretch 继承，一旦某层祖先在特定引擎/缩放下被算成
        // 不定宽，百分比会退化成 auto（气泡变 max-content，长 URL 画到消息列外
        // 被 clip）。整条链（本容器 → 滚动面 → OverlayScroll 内容面 → 消息行）
        // 都显式 100%，把 definiteness 从聊天面板一路传下去。
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--bg-base)',
        fontFamily: READER_FONT,
        // 搜索条是浮层（绝对定位到面板右上角），定位基准是本容器。
        position: 'relative',
      }}
    >
      <div className="panel-title-bar">
        {/* 有会话时由会话名直接占据标题位，不再叠一层 `◆ CHAT` 装饰 */}
        <span className="title-bar-session-name" title={activeSessionName}>
          {activeSessionName}
        </span>
        {chatState.mode && (
          <span
            title={chatState.mode}
            style={{
              marginLeft: isMobile ? 4 : 8,
              padding: isMobile ? '1px 5px' : '1px 8px',
              fontSize: 10,
              background: 'var(--accent-14)',
              color: 'var(--accent)',
              borderRadius: 0,
              letterSpacing: '0.08em',
              maxWidth: isMobile ? CHAT_MODE_BADGE_MAX_W_MOBILE : CHAT_MODE_BADGE_MAX_W_DESKTOP,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {chatState.mode.toUpperCase()}
          </span>
        )}
        <span className="title-bar-spacer" />
        {/* 定位页替换窗口后更新的消息不在窗口内——给出「回到最新」出口。 */}
        {historyReplaced && (
          <button
            type="button"
            className="panel-title-bar-text-btn"
            onClick={() => void handleBackToLatest()}
            title={t('chat.search.backToLatest')}
          >
            {t('chat.search.backToLatest')}
          </button>
        )}
        {/* 会话内搜索（F06）**没有独立入口按钮**：只在焦点落在聊天面板内时用
            Ctrl/Cmd+F 唤起（计划 D11）。标题栏挂图标按钮与该面板的像素标题条
            观感违和（用户实测反馈），故入口只留快捷键。 */}
        {/* 用量是会话级状态（上下文占用 / 费用），与 LIVE/DEAD 徽章同类；放在
            配置控制区会既挤占窄屏又把「只报用量不发配置」的 agent 渲染成一条
            只有圆环的配置栏。 */}
        {chatState.usage && <UsageIndicator usage={chatState.usage} compact={isMobile} />}
        {titleChip}
      </div>

      {searchOpen && (
        <ChatSearchBar
          sessionId={activeSessionId ?? ''}
          focusRequest={searchFocusRequest}
          onJump={(hit) => void handleSearchJump(hit)}
          onClose={() => setSearchOpen(false)}
          rightOffset={showPromptRail ? CHAT_PROMPT_RAIL_WIDTH_PX + scrollbarGutter : 0}
        />
      )}

      <div
        style={{
          flex: 1,
          minHeight: 0,
          background: 'var(--bg-base)',
          border: '2px solid var(--wood-shadow, #3A2E1F)',
          boxShadow: '3px 3px 0 var(--pixel-shadow, #8B7755)',
          display: 'flex',
          flexDirection: 'column',
          // 不复用 .terminal-panel-pixel（Terminal/xterm 专用）：其 overflow clip
          // 会在空间不足时静默裁掉输入区，touch-action: none 会禁用聊天列表触摸
          // 滚动。这里只复刻像素面板外观；clip 仅作极端溢出兜底（正常情况由
          // 底部功能区的 flexShrink 策略保证输入区可见，见 TodoBoard/ChatInput）。
          overflow: 'clip',
        }}
      >

      {chatState.error && (
        <div className="chat-error-bar">
          <span className="chat-error-text">{chatState.error}</span>
          {/* 错误多为一次性事件（配置项设置失败 / 帧解析失败），没有后续事件替它
              收尾时会常驻占位；给显式关闭出口，不强迫用户靠发消息清掉。 */}
          <button
            type="button"
            className="chat-error-dismiss"
            onClick={() => {
              if (activeSessionId) useChatStore.getState().setError(activeSessionId, null)
            }}
            title={t('toast.dismiss')}
            aria-label={t('toast.dismiss')}
          >
            ✕
          </button>
        </div>
      )}

      <div
        style={{
          position: 'relative',
          flex: 1,
          minHeight: 0,
          width: '100%',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <OverlayScroll
          ref={scrollRef}
          onScroll={handleScroll}
          style={{ flex: 1, minHeight: 0, width: '100%' }}
          contentStyle={{
            display: 'flex',
            flexDirection: 'column',
            width: '100%',
            padding: '8px 0',
            // 书签栏预留：消息列右缘让出 44px，栏体绝对定位在这条带内，
            // 不压用户气泡（与顶部卡片「浮在内容上」的取舍相反）。
            paddingRight: promptRailWidth,
            fontSize: chatFontSize,
            // 消息列只做纵向滚动，横向一律 clip。OverlayScroll 只设 overflowY，
            // 缺省的 overflow-x 会被连带算成 auto——任何探出右缘的 absolute 浮层
            // （动作按钮的 label tooltip，历史上恒定溢出 15px）都会把 scrollWidth
            // 撑宽，白长一条横向滚动条，hover 时还会显出 6px 滚动条槽位。宽代码块 /
            // 宽表格各自带 inner 横向滚动面（MarkdownCore 的 data-x-scroll），
            // 不依赖外层横滚，故 clip 不会吃掉任何可读内容。
            overflowX: 'clip',
          }}
        >
          {chatState.loadingHistory && (
            <div className="chat-replay-indicator">
              <span className="replay-spinner" />
              <span>{t('chat.loadingHistory')}</span>
            </div>
          )}
          {chatState.messages.length === 0 && (
            <div
              style={{
                flex: 1,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--text-faint)',
                fontSize: '1em',
                padding: 16,
              }}
            >
              {t('chat.empty')}
            </div>
          )}
          {(() => {
            const lastAssistantId = [...chatState.messages].reverse().find((m) => m.role === 'assistant')?.id
            return chatState.messages.map((m) => (
              <ChatMessageView
                key={m.id}
                message={m}
                sessionId={activeSessionId ?? undefined}
                agentName={chatState.agentName || fallbackAgentName}
                onRegenerate={inputDisabled || chatState.sending ? undefined : handleRegenerate}
                onCopyMessage={handleCopyMessage}
                onQuoteMessage={handleQuoteMessage}
                isLastAssistant={m.id === lastAssistantId}
                highlighted={m.id === highlightedMessageId}
              />
            ))
          })()}
          {chatState.sending && <ThinkingIndicator />}
          {isReplaying && (
            <div className="chat-replay-indicator">
              <span className="replay-spinner" />
              <span>{t('chat.replaying')}</span>
            </div>
          )}
          {chatState.terminalEvents.map((ev) => (
            <div
              key={ev.id}
              style={{
                margin: '2px 12px',
                padding: '4px 10px',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: '0.923em',
                fontFamily: 'var(--reader-font, monospace)',
                background: 'rgba(255, 255, 255, 0.03)',
                border: '1px solid var(--border-subtle)',
                borderLeft: '2px solid var(--accent)',
                borderRadius: 0,
                color: 'var(--text-muted)',
              }}
            >
              <span style={{ color: 'var(--accent)' }}>▸</span>
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {ev.command} {ev.args.join(' ')}
              </span>
              <span
                style={{
                  flexShrink: 0,
                  color:
                    ev.status === 'exited'
                      ? ev.exit_code === 0
                        ? 'var(--success, #3fb950)'
                        : 'var(--danger, #FF7B72)'
                      : 'var(--text-faint)',
                }}
              >
                {ev.status === 'exited'
                  ? `exit ${ev.exit_code ?? '?'}`
                  : 'running…'}
              </span>
            </div>
          ))}
        </OverlayScroll>

        {/* 提问导航：桌面右侧书签栏 / 移动端 18px 侧边把手（S2，点按展开列表）。
            两种形态与顶部卡片由 promptNavMode 三态互斥，共用 usePromptNav 的数据
            与跳转/高亮通道。 */}
        {showPromptRail && (
          <ChatPromptRail
            items={promptItems}
            activeId={activePromptId}
            hiddenCount={promptHiddenCount}
            onJump={handleJumpToPrompt}
            rightOffset={scrollbarGutter}
          />
        )}

        {showPromptHandle && (
          <ChatPromptHandle
            key={activeSessionId ?? 'prompt-nav'}
            items={promptItems}
            activeId={activePromptId}
            hiddenCount={promptHiddenCount}
            onJump={handleJumpToPrompt}
          />
        )}

        {/* 「上次输入」悬浮卡片：消息区顶部靠右悬浮、不占布局（与「回到底部」
            提示条同一套浮层手法），单行展示最近一次已送达的用户输入——不占满
            顶部（fit-content + 限宽），超宽 ellipsis，完整内容经 title hover 查看；
            点击跳回那个气泡。仅当气泡升出视口顶缘（用户正在阅读其后的回复）时
            渲染；在视口内、或上翻越过它进入更早历史时收起。用户滑动消息区时
            挂 is-scrolling 淡出，静止后恢复（见 handleScroll 与 index.css）。
            可在设置 → 会话（SESSIONS）→ Prompt Navigation 选择 Top Card / Off 控制。 */}
        {showPromptCard && lastUserMessage && lastPromptAbove && (
          <button
            type="button"
            ref={lastPromptCardRef}
            className={`chat-last-prompt-card pixel-float${overlaysDimmed ? ' is-scrolling' : ''}`}
            onClick={handleJumpToLastPrompt}
            title={lastPromptPreview}
            aria-label={`${t('chat.lastPrompt')}：${lastPromptPreview}`}
            style={{
              position: 'absolute',
              top: isMobile ? CHAT_PROMPT_CARD_TOP_MOBILE_PX : CHAT_PROMPT_CARD_TOP_PX,
              // 靠右对齐消息列右缘：行内边距 + 滚动条预留槽宽（与气泡右缘重合，
              // 也不压住滚动条）。用户消息气泡本身右对齐，卡片贴着它更易关联。
              // 槽宽按 offsetWidth - clientWidth 测量（含 border；当前
              // .overlay-scroll-content 无横向 border/padding，加边框需另计）。
              right: CHAT_PROMPT_CARD_INSET_PX + scrollbarGutter,
              // 移动端收成一行紧凑标签：悬浮卡会盖住正在阅读的正文首行，
              // 小屏上把内边距与字号都降一档，遮挡高度从 ~34px 降到 ~24px。
              maxWidth: isMobile ? '72%' : '60%',
              width: 'fit-content',
              zIndex: 20,
              display: 'flex',
              padding: isMobile ? '3px 8px' : '4px 12px',
              textAlign: 'left',
              fontFamily: READER_FONT,
            }}
          >
            <span
              style={{
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                fontSize: isMobile ? 11 : 12,
                lineHeight: isMobile ? 1.4 : 1.5,
                color: 'var(--text-secondary)',
              }}
            >
              {lastPromptPreview}
            </span>
          </button>
        )}

        {/* 「回到底部」提示条：贴住消息区底缘、水平居中，浮在输入区之上（是消息区
            的绝对定位子元素，键盘弹起时随布局收缩，不会被遮挡）。移动端单图标 36px
            方钮，文案只保留在 aria-label/title。用户滑动消息区时与「上次输入」卡片
            同挂 is-scrolling 淡出（同一 state 驱动，静止后恢复，见 handleScroll）。 */}
        {showJumpToBottom && (
          <button
            type="button"
            className={`chat-jump-bottom pixel-press${overlaysDimmed ? ' is-scrolling' : ''}`}
            onClick={handleJumpToBottom}
            title={t('chat.jumpToBottom')}
            aria-label={t('chat.jumpToBottom')}
            style={{
              position: 'absolute',
              bottom: 12,
              left: 0,
              // 书签栏占住右缘 44px（外加滚动条槽）：回底按钮在剩余消息列内居中。
              right: promptRailWidth > 0 ? promptRailWidth + scrollbarGutter : 0,
              width: isMobile ? 36 : 'fit-content',
              height: isMobile ? 36 : undefined,
              margin: '0 auto',
              zIndex: 20,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              padding: isMobile ? 0 : '7px 14px',
              background: 'var(--accent)',
              color: '#fff',
              border: '2px solid var(--border-strong)',
              fontFamily: 'var(--pixel-font)',
              fontSize: 12,
              letterSpacing: 'var(--pixel-tracking-md)',
              whiteSpace: 'nowrap',
              cursor: 'pointer',
            }}
          >
            <IconArrowDown width={isMobile ? 16 : 12} height={isMobile ? 16 : 12} aria-hidden="true" />
            {!isMobile && t('chat.jumpToBottom')}
          </button>
        )}
      </div>

      {chatState.pendingPermissions[0] && (
        <div style={{ flexShrink: 0 }}>
          <PermissionBanner
            permission={chatState.pendingPermissions[0]}
            remaining={chatState.pendingPermissions.length - 1}
            onRespond={respondPermission}
          />
        </div>
      )}

      {showRestore && (
        <div
          style={{
            flexShrink: 0,
            padding: '6px 12px',
            background: 'rgba(255, 255, 255, 0.04)',
            color: 'var(--text-muted)',
            fontSize: 12,
            borderTop: '1px solid var(--border-subtle)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          }}
        >
          <span>{t('chat.session.ended')}</span>
          <button
            onClick={restore}
            disabled={connectionState !== 'connected'}
            className="pixel-press"
            style={{
              marginLeft: 'auto',
              padding: '2px 10px',
              fontSize: 11,
              borderRadius: 0,
              border: '1px solid var(--border-subtle)',
              background: 'var(--accent-14)',
              color: 'var(--accent)',
              cursor: connectionState === 'connected' ? 'pointer' : 'not-allowed',
              opacity: connectionState === 'connected' ? 1 : 0.5,
            }}
          >
            {t('chat.session.restore')}
          </button>
        </div>
      )}

      {/* TodoBoard 允许压缩（flexShrink 1 + overflow hidden）：空间不足时
          优先收缩看板而非输入区，用户可点 header 折叠后查看完整内容。 */}
      <div style={{ flexShrink: 1, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        <TodoBoard entries={chatState.todos} title={chatState.todosTitle} />
      </div>

      {/* ChatInput（含配置栏）不参与收缩：输入必须始终可见。 */}
      <div style={{ flexShrink: 0 }}>
        <ChatInput
          key={activeSessionId}
          sessionId={activeSessionId!}
          disabled={inputDisabled}
          sending={chatState.sending}
          queuedMessage={chatState.queuedMessage}
          onSend={handleSend}
          onCancel={cancel}
          onCancelQueued={handleCancelQueued}
          onSendNow={handleSendNowQueued}
          commands={chatState.commands}
          imageSupported={chatState.imageSupported}
          fileSupported={chatState.embeddedContextSupported}
          workspacePath={activeSession?.workspace_path}
          configToolbar={
            chatState.configOptions.length > 0 ? (
              <ConfigToolbar
                configOptions={chatState.configOptions}
                onSetConfigOption={setConfigOption}
                readOnly={chatState.configReadOnly === true || chatState.sessionEnded}
              />
            ) : undefined
          }
        />
      </div>

      </div>
    </div>
  )
}
