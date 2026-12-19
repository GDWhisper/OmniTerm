# 前端界面审查发现项（交互 + 审美）

> 状态：**U01–U20 全部实施 2026-12-13**（P0 / P1 审美 / P1 交互 / P2 细节）。四个阶段均完成「独立子代理审核 → 修复 → 同一审查者复查」闭环（P2 见 §12 / §13）
> 来源：2026-12-12 实机走查（dev 实例，headless Chromium）
> 触发条件：排期前端体验向改进；或修改下表所列文件时顺带处理对应项
> 关联：`docs/visual-design/ui-style-guide.md`（视觉规格）、`docs/architecture/frontend-patterns.md`（组件结构）、`docs/dev/plans/backlog/improvement-directions-remaining.md`（其余体验向 backlog）

## 0. 复核方式与边界

- 视口：桌面 1440×900、移动 390×844；主题：亮（Parchment A2）/ 暗（Deep-space）各一遍。
- 覆盖面板：侧栏（项目 / worktree / 会话行）、终端、聊天（含已结束只读态）、文件表 + 预览抽屉、GIT、设置、新建会话弹窗。
- 数据来源：截图目视 + `getComputedStyle` / `getBoundingClientRect` / `scrollWidth` 实测；对比度按 WCAG 相对亮度公式离线计算。
- **不纳入范围**：未改任何代码；未评估后端与性能；未覆盖 Firefox / Safari；未在真实触屏设备上验证（仅 headless Chromium 模拟视口）；未覆盖 ACP 活跃会话的流式交互（本轮打开的 ACP 会话为已结束只读态，未 spawn agent）。

## 1. P0 — 必修（肉眼可见的缺陷）

| ID | 现象 | 实测证据 | 位置 | 建议 |
|----|------|----------|------|------|
| U01 | 侧栏会话时间被裁成 `just n` | 「just now」需 58px，槽宽固定 44px 且 `overflow:hidden` | `frontend/src/index.css:1466`（`--session-age-width: 44px`）、`index.css:1578-1588`（`.session-age`） | 槽宽提到 ~60px；或文案改短（`now` / `刚刚`） |
| U02 | 桌面默认侧栏宽度下 logo 字标被截断成 `OMNITE…` | 默认宽 256px；字标 `scrollWidth` 140 / `clientWidth` 139，样式带 `text-overflow: ellipsis` | `frontend/src/stores/appStore.ts:29-30`（`MIN_SIDEBAR_WIDTH` / `DEFAULT_SIDEBAR_WIDTH`）、`frontend/src/index.css:1722-1732`（`.logo-wordmark` 17px） | 字标降到 15px；或默认宽度提到 272px（品牌锚点不应被截断） |
| U03 | 设置面板导航 9 个标签里 5 个被截断；内容区出现横向滚动条 | 导航列固定 92px、`clientWidth` 87px；所需宽度 APPEARANCE 117 / NOTIFICATIONS 147 / TERMINAL 97 / SESSIONS 97 / LANGUAGE 97。面板高度 `calc(33vh)` → 900px 视口仅 297px，主题三段按钮溢出触发横向滚动 | `frontend/src/index.css:1951-1978`（`.settings-tabs` / `.settings-tab`）、`frontend/src/components/Settings/SettingsPopup.tsx:70`（`height: calc(33vh / zoomRatio)`） | 导航列 ~150px（或允许换行 / 缩小字距）；高度改 `min(560px, 60vh)` |
| U04 | 文件表「最后修改」列每行都被省略 | 窄面板 fit 分配 mtime 80px（372px 容器用例），而 `2026-12-12 09:01` 需 114px；表头 `LAST MODIFIED` 也被截成 `LAST MODIF` | `frontend/src/components/FileManager/fileTableLayout.ts`（`fitFileTableColumns` 窄容器分支）、`frontend/src/index.css:827-830`（`.fm-th-mtime` min-width 80px） | 窄宽度改紧凑格式（`12-12 09:01` 或相对时间）；或 mtime 下限抬到 114px、让 name 先收缩 |

## 2. P1 — 审美 / 可读性

| ID | 现象 | 实测证据 | 位置 | 建议 | 状态 |
|----|------|----------|------|------|------|
| U05 | 项目路径几乎看不清 | 10px + `--text-faint`：暗色 2.01:1、亮色 2.24:1（AA 需 4.5:1） | 项目卡路径文本（`--text-faint`，10px） | 改 `--text-secondary`，或字号提到 11–12px | ✅ 2026-12-13（见 §8） |
| U06 | 亮色主题强调文字对比度不足 | `--accent` `#58A6FF` 在羊皮纸底上 1.92–2.15:1；命中路径面包屑、「展开更多」、激活 tab 文字 | `docs/visual-design/ui-style-guide.md` §1.1 token 表 | 为「羊皮纸上的强调文字」单设深蓝（如 `#1F6FEB`），不要直接复用 `--accent` | ✅ 2026-12-13（见 §8） |
| U07 | 终端空态第二行提示基本不可见 | `--text-dim` 在亮色底上 1.49–1.67:1 | `frontend/src/components/Terminal/Terminal.tsx:325`（`color: var(--text-dim)`） | 改 `--text-faint` 以上档位 | ✅ 2026-12-13（见 §8） |
| U08 | 硬角体系被局部破坏 | `borderRadius: '4px'` + `outline: 'none'`（无 focus-visible 替代）；另有 `rounded-md` / `rounded-lg` / `rounded-full` 若干（移动端底部胶囊 20px） | `frontend/src/components/Sidebar/CreateSessionModal.tsx:46,51`；`components/Layout/MobileNav.tsx:42,63`；`components/Settings/AgentSettings.tsx:27,34` 等 | 与 ui-style-guide「全局硬角 / radius 0」对齐；补 focus-visible | ✅ 2026-12-13（见 §9） |
| U09 | 同一工具栏两种按钮语言 | GIT 面板 FETCH/PULL/PUSH 为无阴影细框，旁侧分支按钮为 accent 描边 + 硬阴影 | `frontend/src/components/GitPanel/` 顶部工具栏 | 统一到 `.btn-pixel` / `.pixel-press` 体系 | ✅ 2026-12-13（见 §9） |
| U10 | 终端 / 聊天标题栏不带会话名 | 标题栏只有 `◆ TERMINAL` + LIVE、`◆ CHAT` + 状态徽标 | `frontend/src/components/Terminal/Terminal.tsx:336-341`、`frontend/src/components/Chat/ChatView.tsx:1076-1078` | 标题栏显示会话名（截断 + hover 全文），侧栏收起时也能确认当前会话 | ✅ 2026-12-13（见 §9） |

## 3. P1 — 交互顺畅

| ID | 现象 | 实测证据 | 位置 | 建议 | 状态 |
|----|------|----------|------|------|------|
| U11 | 移动端点会话不跳转，需再点一次底部 tab | 激活会话后 `activeTab` 不变（实测点击后仍停在 sessions 标签） | `frontend/src/stores/appStore.ts:615` 起 `activateSession`（不写 `activeTab`）；`components/Layout/Layout.tsx:486` 只在 `onSessionClick` 设 `sessions` | 激活后自动切 `terminal`（批量选择模式除外） | ✅ 2026-12-13（见 §10） |
| U12 | 移动端「上次输入」悬浮卡静止时压在正文首行上 | 绝对定位 + `top: CHAT_PROMPT_CARD_TOP_PX`；390px 宽下实测卡片覆盖 y≈76 处正文 | `frontend/src/components/Chat/ChatView.tsx:1285-1305` | 移动端给消息区顶部留等高 padding，或卡片缩为一行小标签 | ✅ 2026-12-13（见 §10） |
| U13 | 无全局快捷键 | document 级 keydown 只有聊天 Ctrl/Cmd+F 与锚定弹窗 Esc；切会话 / 开关侧栏 / 开关右面板全靠鼠标 | `frontend/src/hooks/useChatShortcuts.ts:62`、`frontend/src/hooks/useAnchorPopup.ts:142` | Alt+↑/↓ 或 Ctrl+1..9 切会话、Ctrl+B 侧栏、Ctrl+` 右面板；加「?」快捷键浮层 | ✅ 2026-12-13（见 §10） |
| U14 | 文件表每行常驻 3 个动作图标（含删除） | 动作列固定 132px，名称列被压缩；破坏性操作常驻 | `frontend/src/components/FileManager/fileTableLayout.ts`（`actions(132)`）、文件表行渲染 | 桌面 hover / focus 才显示，触屏保持常驻 | ✅ 2026-12-13（§10 首版）→ **已按实机反馈修订为「桌面悬浮 + 右键/长按菜单」，见 §14** |
| U15 | 移动端中间 tab 语义与内容不符 | tab 名为 `terminal`（`>_` 图标），ACP 会话实际显示聊天；tab 无 `aria-selected` | `frontend/src/components/Layout/MobileNav.tsx` | ACP 会话时换图标/文案；补 `aria-selected` | ✅ 2026-12-13（见 §10） |

## 4. P2 — 细节

| ID | 现象 | 位置 | 建议 | 状态 |
|----|------|------|------|------|
| U16 | 新建会话弹窗引擎描述硬编码英文，与中文 UI 混排；未填名时 toast 报 `Session "Unnamed" created` 而侧栏显示 tmux id（`lt_1e699741`），两处名字不一致 | `frontend/src/components/Sidebar/CreateSessionModal.tsx`、toast 文案 | 描述走 i18n；toast 用实际落库名或统一显示规则 | ✅ 2026-12-13（见 §11） |
| U17 | 终端会话状态图标是灰色小方块，视觉上像未勾选的 checkbox（ACP 为黑底 `A`） | `frontend/src/components/Sidebar/SessionRow.tsx`（引擎徽标 + 状态点；走查记的 PixelSprites 路径不存在） | 终端会话换 `>_` 迷你图标，与 ACP 徽标区分 | ✅ 2026-12-13（见 §11） |
| U18 | Markdown 预览行内代码底色偏重（像被选中的文本）；句号「。」在 reader 字体栈下垂直居中渲染成 `◦` | `frontend/src/index.css`（`--bg-code-inline` / `--reader-font`）、`utils/fonts.ts` | 减轻行内代码底色；`--reader-font` 栈补 CJK 等宽字体 | ✅ 2026-12-13（见 §11） |
| U19 | GIT 工作区干净时仍占着提交区（输入框 + AMEND + 两个 disabled 按钮 ≈ 面板 1/4 高），空态只有一行字 | `frontend/src/components/GitPanel/GitPanel.tsx` | 无变更时折叠提交区 | ✅ 2026-12-13（见 §11） |
| U20 | 三个重名会话 `Pi ACP_0829-0027` 无法区分 | 会话名回填链路（见 `docs/dev/plans/2026-10-16-session-title-backfill.md`） | 非纯 UI 问题，但直接影响侧栏扫视；按该计划的口径处理 | ✅ 2026-12-13（见 §11） |

## 5. 环境备注（非 UI 问题）

本机 `localhost` 解析到 `::1`，而 dev 后端只绑 `127.0.0.1`，Vite 代理（`frontend/vite.config.ts` target `http://localhost:${backendPort}`）在本机出现 502，前端停在加载态。走查时临时加了 `::1:9777 → 127.0.0.1:9777` 转发才通。`./dev.sh start` 后前端若一直转圈，先查这一项（Node 的 happy-eyeballs 是否生效未确证）。

## 6. 推进建议

1. 先修 P0（U01–U04）：都是单点 CSS / 文案 / 分配算法小改动，收益最直接。
2. 再做 P1 审美（U05–U07）：token 层面一次改到位，避免各组件各调一次（已实施，见 §8）。
3. 交互项（U11–U15）按触达频率排：U11 > U13 > U14 > U12 > U15（已实施，见 §10）。
4. P2 随对应文件被触碰时顺带处理（U16–U20）。

实施后需回写：本文件状态与各项结论；涉及视觉规格变更的同步 `docs/visual-design/ui-style-guide.md`；有实质性用户可见改动按核心规则 2 写 `CHANGELOG.md`。

## 7. P0 实施记录（2026-12-13）

拍板结果：U01=B（文案改短）、U02=A（字标 15px）、U03=A（导航列加宽 + 高度）、U04=B（mtime 下限抬高、name 先收缩）。

| 项 | 实装 | 与走查建议的偏差与依据 |
|---|---|---|
| U01 | en `sidebar.ageNow` `just now`→`now`；zh 已是「刚刚」不动；槽宽保留 44px | 实测 `now` 21.6px、`刚刚` 24px、最宽的 `11个月` 38.4px 均 < 44px，无需加宽槽（加宽会挤占标题宽度） |
| U02 | `.logo-wordmark` 17→15px | 实测 `scrollWidth 139 = clientWidth 139`，1px 溢出消失；默认侧栏宽 256px 不动（272px 会让所有用户少 16px 主区） |
| U03 | `.settings-tabs` 92→**178px**（2026-12-13 审核由 162 上调）；弹窗高度 `33vh`→`min(560px, 60vh)`；弹窗宽度 `25vw`→**`min(max(25vw, 480px), calc((100vw - 16px)/zoom))`** | ① 162px 只够无滚动条时的 Silkscreen `NOTIFICATIONS`（实测内容宽 139px vs 需 138.5px，仅 0.5px 余量）；150% 缩放 + 矮窗口下列高溢出会出现纵向滚动条，162px 会重新省略标签。178px = 162 + 细滚动条（`scrollbar-width: thin`）+ `scrollbar-gutter: stable` + 经典滚动条回退余量，实测 150%/像素字体下无截断；② 导航列加宽必然挤窄内容区（1440 下弹窗 25vw=360px，导航 178px 后内容区只剩 ~184px，而三段式按钮组需 234px），故同时给弹窗宽度加 480px 下限，1440 实测内容区 288px、无横向溢出，1920 行为不变；宽度下限是**本地 px**（不除 uiZoom）；③ 审核发现 480 本地 px 在 uiZoom 200% 下是 960 视觉 px，769–975px 桌面窗口会被推出视口，故加 `min(..., 视口宽 - 2×GAP)` 上限（800×600 @200% 实测弹窗 784px、right=792<800） |
| U04 | `FM_COL_MIN.mtime` 80→**124px**（2026-12-13 审核由 116 上调）；收缩顺序 `size→mtime→name` 改为 `size→name→mtime` | td 文字 105.6px + 左内边距 8px + 左边框 1px = 114.6px；审核补测表头 `Last Modified` + 排序箭头 ≈ 123.3px，116px 下窄面板按 mtime 排序时表头仍裁 7px，故取 124px。让 name 承担缺口后 1440 默认面板下 mtime=127px（不省略）、name=90px（触底）。**走查列出的 `.fm-th-mtime { min-width }` 是死规则**——`<th>` 实际不带 `fm-th-*` 类，列宽只由 `colgroup` 决定，该规则已在审核修正中删除 |

副作用与审核修正（2026-12-13 子代理复查后处理）：
- 1440×900 下弹窗由 360×297 变为 480×540，占屏宽度 25%→33%（面积 8.25%→20%），换取内容区不横向滚动。
- **已修**：150% 缩放下 `left/top/bottom/maxHeight` 都是视觉 px，写进 zoom 容器时必须除 `zoomRatio`，此前只有 `maxHeight` 除了、位置被二次放大。
- **已修**：移动端 `width: isMobile ? undefined` 覆盖了分支内的 `calc(100vw / zoom)`，弹窗按内容撑开（390 视口下 460px）。现在移动端实测宽度=390，贴合视口。
- **已修**：480px 下限在高缩放下会超出视口，宽度加 `min(..., 视口宽 - 2×GAP)` 上限；极窄窗口（800×600 @200%）内容区改为横向可滚动（`.settings-content { overflow-x: auto }`），宁可滚动也不裁内容。
- `SettingsPopup` 宽度算式抽到 `Settings/settingsPopupGeometry.ts` 并有单测（1440/1920×100/150/200、800×200）。
- 死 CSS 清理：`.fm-th-name/.fm-th-mtime/.fm-th-size/.fm-td-mtime` 从未命中（`<th>` 不带类、时间单元格是 `fm-td-time`），已删除并改写注释。

## 8. P1 审美实施记录（U05–U07，2026-12-13）

| 项 | 实装 | 实测对比度（亮色 / 暗色） |
|---|---|---|
| U05 | `.sidebar-project-header .proj-path`：字号 10→**11px**、颜色 `--text-faint`→**`--text-secondary`** | 亮色 4.91:1（背景 `--bg-surface` #F0E1B0）/ 暗色 4.79:1（背景 `--bg-surface` #242832）；改前 2.25:1 |
| U06 | 新增 `--accent-text`（亮 `#1355B8`、暗 `#58A6FF`）与 `--accent-text-hover`（亮 `#0C418F`、暗 `#79C0FF`）；应用到 `.fm-breadcrumb a` / `.fm-bc-seg`（路径面包屑）、`.sidebar-session-more-toggle`（展开更多）、`.git-view-tab.active`（GIT 激活 tab）、`.git-count-badge`（计数徽标），U08 时顺手把 `.git-btn` / `.git-branch-btn` 文字与 AgentHistory 徽标也切到该 token | 亮色 5.30–5.92:1（`#1355B8` 在 `--bg-elevated` / `--bg-base` / accent-14 叠底上）；暗色沿用 `#58A6FF` 约 6.6:1；改前 `#58A6FF` 在羊皮纸上 1.92–2.15:1 |
| U07 | `Terminal.tsx` 空态第二行 `color: var(--text-dim)`→**`var(--text-secondary)`** | 亮色 5.45:1（`--bg-base`）/ 暗色 6.0:1（`--bg-base` #12141A）；改前 1.67:1 |

**偏差与依据**：走查建议的 `#1F6FEB` 实测在 `--bg-elevated` 上仅 3.53:1，仍不过 AA，故取更深的 `#1355B8`（4.9:1 以上）。`--accent` 仍用于描边 / 填充 / 图标（如面包屑根按钮边框、GIT tab 下边线），只把**文字色**切到新 token；未做全局 `--accent` 语义替换，避免改变非文字元素的视觉重量。

**边界**：U06 只覆盖走查证据点名的四处文字入口。2026-12-13 审核复查后，把同文件同面板剩余的文字色也一并收口：`.fm-th-sort:hover`、`.git-branch-item:hover`、`.git-commit-btn`（含 hover）、`.git-range-select:focus` 全部改用 `--accent-text` / `--accent-text-hover`（描边/背景仍为 `--accent`）。同批新增 `--danger-text`（亮色 `#A0452B`）用于项目卡路径「无效」态（原 `--danger` 仅 3.23:1），`.session-kind-option:focus-visible` 外框也改用 `--accent-text`（原 `--accent` 在羊皮纸上 1.92:1，低于非文本 3:1 审计阈值）。

## 9. P1 审美实施记录（U08–U10，2026-12-13）

### U08 硬角体系

- **类名**：26 处 `rounded` / `rounded-md` / `rounded-lg` 改为 `rounded-none`（RightPanel、OpenTerminalDialog/ConfirmDialog、ArchivedSessionsSection、DuplicateProjectsDialog、DeleteWorktreeDialog、Sidebar、RepairPathDialog、CreateProjectModal、ExternalSessionsSection、AgentSettings）。
- **inline 半径**（十余处，按文件重列）：CreateSessionModal 4→0、MobileNav 20/8→0、AgentSettings 6→0、Terminal 重连按钮 6→0、MobileKeyBar 5→0、RepairPathDialog 5/4→0、CreateProjectModal 5/4→0、UpdateBadge 行内代码 2→0、AgentHistory 输入框 / 徽标 2→0、ExternalSessions 徽标 4→0、GitDrawer 关闭按钮 5→0。
- **保留的例外**：浮层外壳 2px（`Modal` / `SettingsPopup` / `AgentHistoryPopup` / `ChatAttachDrawer` / `UpdateBadge` 弹层 / `TmuxCheatsheetPopup`）、状态圆点 `50%`（`Settings` / `ExternalSessionsSection` 的活动点）。
  - 勘误（2026-12-14）：FileEditor 滚动条拇指圆角已随滚动条统一规则改为 `0`，原「2px」例外作废。
- **focus-visible**：`CreateSessionModal` 的类型 / 引擎选项原有 inline `outline: none`，键盘用户无焦点回执；改为 `.session-kind-option` 类 + `:focus-visible { outline: 2px solid var(--accent-text); outline-offset: 2px }`（审核后由 `--accent` 改 `--accent-text`：前者在羊皮纸上仅 1.92:1）。

### U09 GIT 工具栏按钮语言

`.git-btn` 补 `2px 2px 0 var(--pixel-shadow)` 硬投影 + `:active` 位移 2px + disabled 去阴影，与 `.git-branch-btn` 同一按压口径；hover / active 文字色由 `--accent` 改为 `--accent-text`（羊皮纸可读性），分支按钮文字同样改用 `--accent-text`（描边仍为 `--accent`）。实测 FETCH/PULL/PUSH/STASH 与分支按钮均为 `box-shadow: 2px 2px 0 rgb(139,119,85)`、`border-radius: 0`。

### U10 标题栏会话名

- `.title-bar-session-name`：reader 12px、奶白 **0.92**（审核修正，0.72 仅 3.55:1；实测 4.72:1 / AA）、`max-width: 42%`、单行 ellipsis、`text-transform: none`，完整名放 `title` 属性。
- 名称走 `utils/sessionDisplayName` **单一真源**（`name → agent_title → 宿主默认名 → 未命名`）：Terminal 从 `activeExternalSession` / `findSessionById` / archived 兜底取会话记录后调 `sessionDisplayName`，选择器返回字符串（轮询不触发重渲染）；ChatView 复用已有 `activeSession` + `agents` + `sessionDisplayNameOf`。审核发现原实现直接读 `.name`，未手写名的会话（新建 ACP、FileManager 开终端）标题栏会空白。
- `ChatView.titlebar.test.tsx` 由 1 例扩到 3 例：有 `name`、仅 `agent_title`、两者都缺（显示「未命名」兜底），钉住名称与 `title` 属性。
- **勘误（2026-12-14）**：用户反馈「`◆ CHAT` + 会话名」并排显得丑。有活动会话时改为**会话名直接替换装饰标题**（Chat / Terminal 同口径，无会话空态或会话名暂不可用时保留 `◆ chat` / `◆ terminal`），`.title-bar-session-name` 的 `max-width` 随之由 42% 放宽到 60%；`ChatView.titlebar.test.tsx` 补 2 例（装饰被替换 / 无会话空态保留装饰），`Terminal.test.tsx` 补 2 例并扩展空态用例断言（空态保留装饰 / 外部会话名替换装饰 / 名称不可用回退装饰）。

**验证**：`tsc -b` 无错、`pnpm lint` 0 error、前端 1566 个测试通过；实机 1440×900 与 390×844 抽查：GIT 按钮硬投影 / 半径 0、移动底栏 nav 与按钮半径 0、新建会话弹窗无任何非零圆角、Tab 焦点框可见、聊天标题栏显示会话名。

## 10. P1 交互实施记录（U11–U15，2026-12-13）

### U11 移动端激活会话即切内容面板

`activateSession` 在 `isMobile` 时把 `activeTab` / `mobileLastTab` 一起置为 `terminal`，写 `omniterm_mobile_last_tab`；归档会话分支同样生效。桌面不触碰、不写存档。批量选择模式下 `SessionRow` 本就不调 `activateSession`（点击是切换勾选），因此不需要额外判断。实测 390×844：`setActiveTab('sessions')` 后点会话行 → `activeTab === 'terminal'`。

### U12 移动端「上次输入」卡片收紧

走查给的两个选项里选了「缩为一行小标签」：移动端 `top` 12→6px、padding `7px 12px`→`3px 8px`、字号 12→11px、maxWidth 88%→72%，卡片高度由 ~34px 降到 **25px**（桌面保持 30px 原样）。跳转让位用同一组常量（`CHAT_PROMPT_CARD_TOP_MOBILE_PX`），避免卡片位置与跳转目标错开 6px。

未采用「消息区顶部留等高 padding」：卡片只在特定滚动位置渲染，常量 padding 会永久吞掉小屏一行高度；条件 padding 会在出现/消失时把正文推上推下，比遮挡更干扰阅读。

### U13 应用级快捷键 + 「?」帮助

新增 `hooks/useGlobalShortcuts.ts`（`Layout` 挂载一次）与 `components/ShortcutsHelp/ShortcutsHelpPopup.tsx`（复用 `Modal`）：

| 键 | 动作 |
|---|---|
| Ctrl/Cmd+B | 开关侧栏（收起/展开，不整块隐藏） |
| Ctrl/Cmd+` | 开关右侧面板（文件/GIT） |
| Alt+↑ / Alt+↓ | 上一个 / 下一个会话 |
| ? | 打开/关闭快捷键帮助（其它浮层打开时不再叠层） |
| Esc | 关闭帮助（`Modal` 自带） |

**关键约束**：所有全局键在输入面（`input` / `textarea` / `contenteditable` / `.xterm`）内一律让位。`.xterm` 是硬性要求——Ctrl+B 是 tmux 的 prefix、Alt+方向在 readline 有语义。会话顺序由 `utils/sessionNav.ts` 的 `orderedSessionIds()` 统一供给，移动端状态栏滑动也改用它（原先各自 `projects.flatMap`）。

实测 1440×900：Ctrl+B 两次往返 `sidebarCollapsed` false→true→false；Ctrl+` 令 `fileManagerCollapsed` true；Alt+↓/↑ 在 6 个会话间前后移动；「?」浮层渲染出 6 行键位。注：CDP 的 `press "Shift+Slash"` 在 headless 下 `key` 为空串（工具键映射限制），故帮助浮层用合成 `KeyboardEvent({key:'?'})` 验证——真实浏览器 Shift+/ 产生的 `key` 就是 `?`，实现按 `key` 判断。

### U14 文件表行动作 hover 显隐（**已被 §14 取代**）

`index.css` 内 `@media (hover: hover) and (pointer: fine)`：桌面默认 `opacity: 0` + `pointer-events: none`（避免「看不见却能点」的隐形删除），`tr:hover` / `tr:focus-within` 时恢复；不可用入口（`fm-act-icon-disabled`）显形时仍保持 0.5 透明度与不可点。触屏（`hover: none`）不加隐藏，保持常驻。列宽与占位不变，显隐不引起行跳动。

> **勘误（2026-12-13）**：这一版只隐藏图标、没动 132px 操作列，用户实机反馈「鼠标不放上去就是空一块」——列还在、名称列仍被挤压。修订方案见 §14（桌面零宽 sticky 悬浮 + 右键/长按菜单）。

实测：当前 headless 环境 `matchMedia('(hover: hover) and (pointer: fine)')` 恒为 false（设备集只有手机/平板），触屏分支实测图标常驻；桌面分支通过注入等价规则验证选择器行为——未 hover 时 `opacity 0 / pointer-events none`、hover 后 `opacity 1 / pointer-events auto`。真实桌面浏览器由同一条媒体查询启用。

### U15 移动端中间 tab 语义

`MobileNav`：`findSessionById(sessions, activeSessionId)?.runtime_kind === 'acp'` 时中间 tab 换新 `IconChat`（对话气泡）且 `aria-label` 用新增的 `mobile.chat`，否则维持 `IconTerminal` / `mobile.terminal`；nav 加 `role="tablist"`（`aria-label` 用 `mobile.navLabel`），按钮加 `role="tab"` + `aria-selected`。实测 390×844：ACP 会话下中间 tab `aria-label="Chat"`、`aria-selected="true"`，图标 path 为气泡形状；三个 tab 的 `aria-selected` 与 `activeTab` 一致。

### 验证

`tsc -b --force` 无错、`pnpm lint` 0 error、前端全量测试通过（新增 `useGlobalShortcuts.test.tsx` 7 例、`MobileNav.test.tsx` 3 例、`appStore.test.ts` 补 3 例）。

### 审核修正（2026-12-13 子代理复查后）

- **会话顺序口径**：`orderedSessionIds` 原先按 `projects.flatMap(sessions)`，与侧栏「项目 → worktree → 会话」的实际渲染顺序不同（多 worktree 项目会跳过视觉相邻行）。改为按 `worktrees` 分组并复用 `sessionsForWorktree`（主 worktree 的孤儿会话追加末尾），签名变为 `(projects, worktrees, sessions)`；补 3 例单测（多 worktree + 孤儿、worktree 未加载回退、跨项目拼接）。
- **U11 范围收窄**：`activateSession` 新增 `{ switchTab?: boolean }`，只有点击入口（会话行 / 归档 / Agent 历史 / 新建会话 / 文件面板开终端）显式传 `true`；状态栏滑动不传，保持当前面板（在 files 面板对比两个会话文件时不会被拉走）。移动端归档会话仍只写内存 + tab 偏好，不写 `omniterm_active_session` / `workspaceSessionMemory`。
- **U15 补齐归档路径**：`MobileNav` 的 ACP 判定与 `SessionView` 同口径，`findSessionById(sessions) ?? archivedSessions.find(...)`；查看归档 ACP 会话时中间 tab 不再退回 Terminal。补归档用例。
- **U15 无障碍完整化**：三个面板加 `role="tabpanel"` + `id` + `aria-labelledby`，tab 加 `id` + `aria-controls`（原先只有 `role=tab` + `aria-selected`，没有对应 tabpanel）。
- **U13 叠层与按键健壮性**：`blocked`（只覆盖三个已知浮层）改为检测任意 `Modal` 根节点（`.fixed.inset-0.z-50`）——确认框/编辑框打开时不再叠帮助层；`helpOpen` 单独传入以允许再按 `?` 关闭。入口忽略 `e.repeat` 与 `e.isComposing`；反引号增加 `e.key` 兜底（AZERTY 等布局）。
- **U13 数据/渲染分离**：键位清单抽到 `ShortcutsHelp/data.ts`，组件只 map（新增快捷键改 data.ts + hook + 两份 locale）。
- **U14 级联修复**（§14 已整体重做，此条仅作历史）：`.fm-act-icon-disabled` 的基础规则在媒体块之后、同特异性会把 `opacity` 拉回 0.5，导致超限文件的禁用编辑图标在桌面常驻。媒体块内改用 `.fm-act-icon.fm-act-icon-disabled`（双类）压回 0，hover 行时仍按既有规则恢复 0.5。
- **U12 触控目标**：卡片视觉高度 25px 低于 44px 触控目标。`@media (pointer: coarse)` 下用 `::before` 把命中区上下各扩 10px（视觉不变、命中区约 45px），桌面不扩以免拦掉正文选区。
- **文档**：本文件 §7/§8/§9 的数据与计数修正见各节；`frontend-patterns` 的快捷键条目补 `select`、worktree 顺序、Modal 探测、平台差异；弹窗模板补 `480 * zoomRatio`、deps `[zoomRatio]`、`left/top/bottom` 除 zoom、移动端不要用 `undefined` 覆盖宽度；`frontend.md` 目录树补 `useGlobalShortcuts` 与 `ShortcutsHelp/`；`ui-style-guide` 更新 178px / 0.92 / 0.5px 字距 / 硬角例外。

**验证（第一轮复查后）**：`tsc -b --force` 无错；前端全量 1597 个测试通过（新增 `settingsPopupGeometry.test.ts`、`sessionNav` 补 3 例、`MobileNav` 补 3 例、`useGlobalShortcuts` 补 2 例、`ChatView.titlebar` 补 2 例）。实机 1440×900 @100%（弹窗 480×540、导航 178 无截断、内容区 288 无溢出）、1440×900 @150% + 像素字体（导航 178 无截断、rail 实测 sh=ch=325 无纵向滚动）、800×600 @200%（弹窗 784、right 792 < 800）、390×844（弹窗宽 390）、标题栏名称 0.92 / 4.72:1。

### 第二轮复查修正（T3，2026-12-13）

- **`?` 叠层回归（唯一 blocker）**：第一轮修复把「已有浮层」判据换成纯 `.fixed.inset-0.z-50`，只命中 `Modal`，设置 / tmux 速查 / Agent 历史三个锚定浮层失守。现改为 `blocked`（Layout 传三个面板状态）与 `[data-modal-root]`（`Modal` 根节点新增的稳定标记，不再依赖 Tailwind 类串）取并集；实测设置打开时按 `?` 不出现帮助层，关闭后可打开。测试补 blocked 与 data 标记两条。
- **移动端设置面板取舍（记录）**：390 宽下保留 178px 导航列，内容区 198px，三段式按钮组需横向滚动（`overflow-x: auto`）。隐藏导航会让 9 个分类不可达；保留导航的代价是窄屏横向滚动，按此记录，不再作为遗留。
- **导航列 176→178**：为不支持 `scrollbar-width: thin` 的浏览器预留经典滚动条（15px）回退余量，避免带滚动条时约 0.5px 的再次截断。
- **标题栏名称接线补测**：取值规则抽为 `titleBarSessionName()`（external 优先 → 会话记录 → `sessionDisplayName`），补 5 例（external / 无会话 / 手写名 / 仅 agent_title / 未命名），并删除 Terminal 中不可达的 archived 分支（ACP 归档由 ChatView 渲染）。
- **剩余 accent 文字**：`.git-log-filter-chip`、`.git-status-R/C`、`.git-range-select:focus` 的边框也切到 `--accent-text`；标题栏名称色提为 `--title-bar-session-text` token。
- **tab 语义**：非当前面板补 `aria-hidden`，nav 补左右方向键移动（焦点跟到新 tab）。仍未实现 roving tabindex（非阻塞）。
- **文档收尾**：`--danger-text` 进 token 表；焦点框措辞改 `--accent-text`；CHANGELOG 硬角计数 26/17；移动端内容区 padding 对齐代码 14px。

**验证（第二轮复查后）**：`tsc -b --force` 无错；实机复核导航 178（1440 内容区 288 无溢出、`?` 叠层与 tab 方向键生效、移动端内容区可横向滚动）。

## 11. P2 实施记录（U16–U20，2026-12-13）

| 项 | 实装 | 依据/边界 |
|---|---|---|
| U16 | 新建会话弹窗四处用户可见中文改 i18n（`sidebar.sessionTypeTerminalLabel/TerminalHint/AcpHint/EngineLabel`）；toast 改 `sessionDisplayName(newSession, agents, unnamed)` | 原 toast 报「未命名」而侧栏显示 tmux 名，用户按 toast 找不到会话；现在两处同一真源。英文界面实测显示 `Terminal` / `Command-line terminal · tmux` / `ACP protocol AI session` / `Engine`，不再中英混排 |
| U17 | 终端会话（tmux/pty）加 `>_` 引擎徽标（与 ACP 的 `A` 同槽同底色）；静止会话的状态点改为 `visibility: hidden` 占位 | 走查记的 `PixelSprites.status-stopped` 未被任何组件引用，实际「灰色小方块」是会话行 6px 状态点：未运行时 `--text-faint` 灰点形似未勾选 checkbox。现在只有 attention/waiting/running 才显形；补 3 例单测（A / >_ / pty、静止隐藏、运行显示） |
| U18 | `--bg-code-inline` 亮色 `#E4D199`→`#EADFC4`（只比 surface 略深）；`--reader-font` 与 `READER_FONT` 同步补 `Noto Sans Mono CJK SC` / `Sarasa Mono SC` / `Source Han Mono SC` | 句号「。」在 JetBrains Mono 缺字形时回退到通用 monospace，渲染成居中小圆点；CJK 等宽字体排在 `monospace` 之前后由中文字体提供正确字形。实测行内代码底色 `rgb(234,223,196)`、computed fontFamily 含 CJK 字体 |
| U19 | `entries.length === 0 && !commitBoxOpen` 时提交区折叠为一行 `.git-clean-bar`（「✓ 工作区干净」+「提交…」按钮）；有变更自动展开，手动展开后保持 | 干净时原提交区仍占面板约 1/4 高（textarea rows=3 + AMEND + 两个 disabled 按钮）。补 2 例单测：干净态只有 clean bar、点「提交…」展开提交区 |
| U20 | `defaultSessionName` 精度 `MMdd-HHmm` → `MMdd-HHmmss`（秒级） | 同分钟创建的同 agent 会话会得到完全相同的显示名（实测三个 `Pi ACP_0829-0027`）。加秒后重名概率降到「同一秒批量创建」；不改 schema 判据（`name` 非空即手写）、不改优先级、仍展示期现算不落库。历史会话也会显示秒级后缀（名字来自 `created_at`，不是落库字符串）。勘误见 `docs/dev/plans/2026-10-16-session-title-backfill.md` §1.1；补 1 例「同分钟不同秒不重名」单测 |

**验证**：`tsc -b --force` 无错；`pnpm test` 全量通过（新增 SessionRow 2 例、GitPanel.commit 2 例、sessionDisplayName 1 例；CreateSessionModal 的「终端」断言随文案 i18n 改为按 `i18n.t` 取值）。实机 1440×900：侧栏 ACP 行徽标 `A`、静止状态点隐藏、行内代码底色与 CJK 字体栈生效、新建会话弹窗英文文案完整。

## 12. P2 审核修正（2026-12-13，独立子代理首轮审查后）

审查结论 **request changes**：1 条 major（U17 回归）+ 7 条 minor + 2 条 nit。逐条处理：

| 级别 | 问题 | 处理 |
|---|---|---|
| major | U17 重构把 ACP 徽标颜色收敛成常量，`A` 恒为灰，丢掉「绿=进程驻留 / 灰=已释放」语义（与 `docs/architecture/backend.md` 记载的 DEAD 指示相反） | ACP 分支恢复动态色（`acp_process_alive` 决定绿/灰）；终端徽标改中性色（不再把「绿=存活」套到 tmux/pty）。三色的最终取值见 §13（复查后改为主题无关常量）。补 2 例测试钉住颜色与 title（含 alive=true/false），并修掉测试写法陷阱：同一 root 连续 `render` 会复用 DOM 节点，属性必须在下一次 render 前读出 |
| minor | U18 底色改过头：`#EADFC4` 与气泡 surface 只剩 1.016:1，行内代码基本不可辨 | 取中间档 `#E8D7AE`（vs surface 1.091 / elevated 1.083 / base 1.211；旧值 1.160/1.152/1.288）。实机三档色板比对（`/tmp/u18-swatch.png`）：旧档偏重、中档可辨且不显脏、过浅档与正文同色——中档是唯一同时满足「可区分」与「不像被选中」的取值 |
| minor | U19 干净态两条同文案，且新 key `git.treeClean` 与既有 `git.cleanWorktree` 逐字重复 | 折叠条改用独立 key `git.noChangesToCommit`（「没有可提交的更改」/「No changes to commit」），与文件区空态的「工作区干净」区分；删除重复 key |
| minor | `commitBoxOpen` 未随 bind 变化重置（GitPanel 单实例、切换会话会残留展开态） | 在 bind 重置 effect 里补 `setCommitBoxOpen(false)`，与其余 per-repo 状态一致 |
| minor | U20 文档仍写「与历史逐字相同」/ 旧分钟格式 | `title-backfill` D2 改为「同源，2026-12-13 起加秒，历史名会多出秒位」；`sessionDisplayName.ts` 头部注释同步；`frontend.md` / `backend.md` 已为 `MMdd-HHmmss` |
| minor | `ui-style-guide` 字体栈未同步 | §2 Font Layers 的 `.font-reader` 与 §2 CSS Variables 的 `--reader-font` 补三个 CJK 字体并注明「依赖宿主安装，未随包分发」 |
| minor | §4 表 U20 行多一个状态单元格 | 已删（现为 5 列） |
| minor | U18 字形修复依赖宿主字体，「computed fontFamily 含 CJK 字体」不足以证明生效 | 按「实证 + 如实披露边界」处置，见下方实证段；未随包分发字体（成本另评估） |
| nit | 未知 `runtime_kind` 被标成 tmux | 改显式三分支：pty / tmux / 其它 → 中性 title `sidebar.sessionTypeLabel`；补测试 |
| nit | 状态点 `--text-faint` 兜底成死分支、`activity-pulse` 仍挂给隐藏点 | 注释标明该档只为类型完整；`activity-pulse` 改为与 `showDot` 取交集 |

**U18 字形修复的实证（回应「computed fontFamily 不证明字体可用」）**：

- `document.fonts.check()` **不可用作证据**——实测对不存在的字体名（`Totally Not A Font XYZ`）同样返回 `true`。
- 宿主字体实查（`fc-list`）：本机装有 `Noto Sans Mono CJK SC`，未装 `Sarasa Mono SC` / `Source Han Mono SC`。
- Canvas 字形比对（20px、同一 `。`）：旧栈 bbox `x10–14 / y14–19`（居中小圆点，即走查现象）；新栈 bbox `x5–11 / y20–25`（左下角全角句号）。**修复在本机确实生效**。
- 边界：未装任一 CJK 等宽字体的宿主上行为与改动前一致（仍回退 `monospace`）；如需跨平台确定性须随包分发子集，本轮未做。

**补充测试**：CreateSessionModal 补 3 例 toast 名称（未填名 tmux 名 / 未填名 ACP 秒级默认名 / 手写名）+ 1 例「四个会话类型 key 在 en、zh 都有真实译文」（原断言与组件同走 `i18n.t`，key 缺失时会一起回退成 key 而假绿）；`sessionDisplayName` 补 1 例「同一秒仍会重名」的已知边界。

**验证**：`tsc -b --force` 无错；`pnpm lint` 0 error；前端全量测试通过（SessionRow 20 例、CreateSessionModal 22 例、sessionDisplayName 17 例）。实机 1440×900：三档行内代码色板、句号字形、ACP 徽标颜色。

## 13. P2 复查结论与收尾（2026-12-13，同一审查者 T3）

**复查结论：approve with comments**——首轮 1 条 major 与 9 条 minor/nit 全部修复（其中「CJK 字体未随包分发」按「实证 + 如实披露边界」处置，`fc-list` 部分由审查者独立复核），修复未引入功能性回归。复查另提 2 条 minor + 3 条 nit，均已处理：

| 级别 | 问题 | 处理 |
|---|---|---|
| minor | 「两套 locale 都有真实译文」断言挡不住 zh 单边缺 key（`fallbackLng: 'en'` 会让只有 zh 缺的 key 静默回退英文） | 改为直接 `import` 两份 `translation.json`，断言四个 key 各自非空——不再经过 i18n 的 fallback |
| minor | §12 计数与章节引用不准（写 5 条 minor 实为 7 条；`--reader-font` 写成 §1.3，实为 §2 CSS Variables） | 计数改 1 major + 7 minor + 2 nit，并把第 7 条（CJK 字体验证方式）补成表行；章节引用改为 §2 Font Layers / §2 CSS Variables |
| nit | 暗色主题下「已释放」ACP 徽标对比度仅 1.59:1（`--text-faint #484F58` on `--wood-shadow`） | **已修**：徽标三色改为主题无关常量——驻留 `#7EE787` 8.59:1、终端 `#C9B88A` 6.73:1、已释放 `#B8A68A` 5.57:1。底色恒为 `--wood-shadow`（两套主题同值），前景色本就不该随主题翻转 |
| nit | 终端徽标 `#EADFC4`（9.97:1）比驻留 ACP 的绿（8.59:1）更亮，层级反了 | **已修**：终端改 `#C9B88A`（6.73:1），亮度层级变为「驻留 > 终端 > 已释放」 |
| nit | 徽标 `#EADFC4` 与行内代码 `#E8D7AE` 数值接近、易漂移 | 终端色改 `#C9B88A` 后不再相近；三个常量集中在 `SessionRow.tsx` 顶部并在 `ui-style-guide` §4.1 落成带对比度的三档色表（改色须同步核算） |

**验证**：`tsc -b --force` 无错；`pnpm lint` 0 error；前端全量测试通过（SessionRow 20 例、CreateSessionModal 22 例含新增 JSON 直读断言）。

## 14. U14 修订：行内动作改为「桌面悬浮 + 右键/长按菜单」（2026-12-13）

> **勘误（2026-12-19）**：下表中「触屏保持常驻操作列」分支已被用户实机反馈推翻——长按菜单已在同次修订中补齐，「文件行没有长按菜单可兜底」的前提不再成立；现全端统一零宽悬浮，触屏靠长按菜单，详见文末「用户实机反馈：移动端仍常驻操作列」。

**起因**：§10 的首版只把图标设成 hover 才显示、列宽不动，用户实机反馈「鼠标不放上去就是空一块」——图标隐藏了但 132px 操作列还在，既留空白又继续挤压名称列（默认 419px 面板下名称列已被压到 90px 下限）。

**方案（用户拍板 C，并要求补右键/长按菜单）**：

| 面 | 行为 |
|---|---|
| 桌面（`hover: hover` + `pointer: fine`） | 操作列变成**零宽 sticky** 单元格：宽度全部让给名称列（实测 name 90→169px），图标组绝对定位浮在行右缘，`tr:hover` / `tr:focus-within` 显形；横向滚动时仍钉在可视区右缘（259px 面板下 scrollLeft 0 与 25 两端 grpRight 均为 1430） |
| 触屏（无 hover） | 保持常驻操作列（132px、图标常驻）——触屏没有 hover，悬浮等于不可达；文件行也没有长按/右键菜单可兜底（只有单击选中、双击进目录）。混合设备按**主指针**判定：主指针是鼠标 → 桌面分支（触屏仍有长按菜单兜底），主指针是触摸 → 触屏分支 |
| 两端 | 右键（桌面）/ 长按 500ms（触屏）弹同一菜单：复制绝对路径 / 编辑内容 / 重命名 / 删除；目录与超限文件不出「编辑」项 |

**实现要点**：

- `useHoverCapable()`（`hooks/useMediaQuery.ts`）是**唯一判据**：样式挂 `.fm-actions-overlay` 类、列宽算式传 `actionsW=0`，不再用 `@media` 各判一次——两处判据漂移会让算式与渲染错位。
- `fitFileTableColumns(containerW, extra, actionsW)` 新增第三参（默认 `FM_COL.actions`）；桌面传 0，最小无溢出容器由 416 降到 284。
- 图标入口改 `<button>`（键盘可聚焦，`tr:focus-within` 才真有意义；实测 `:focus-visible` 外框 `2px solid rgb(19,85,184)`）；不可用入口仍是 `span` + `aria-disabled`。
- `startRename(targetPath?)` 改显式路径：原先读 `selected`（上一帧闭包），未选中行点重命名会静默 bail（既有缺陷，顺手修掉）。
- 长按后的点击抑制用事件自带 `timeStamp` 比对，避免在渲染作用域调 `Date.now()` 触发 `react-hooks/purity`。
- 悬浮层 hover 色由 `--accent` / `--danger` 改 `--accent-text` / `--danger-text`（羊皮纸上 1.9–3.2:1，不过 AA）。

**边界**：

- 悬浮层 hover 时会盖住该行的 SIZE 列——这是换取「无空白列 + 名称列变宽」的有意取舍。
- 超限文件的「编辑」不进菜单，原因仍由图标列禁用态 tooltip 承担（菜单里塞一条不可点的长文案只会把菜单撑宽）。
- 长按手势未做单测（jsdom 无 `TouchEvent` 构造器），已实机验证（合成 touchstart + 900ms → 菜单出现）。

**验证**：`tsc -b --force` 无错、`pnpm lint` 0 error；新增 `FileManager.rowActions.test.tsx` 6 例（button 化、触屏/桌面分流与 colgroup 宽度、右键文件行 4 项、目录行 3 项、菜单重命名进入编辑态、删除项 danger）+ `fileTableLayout` 2 例（`actionsW=0`）。实机 1440×900：静止无操作列、hover 悬浮、键盘焦点、右键菜单、259px 面板横向滚动两端贴右缘；390×844：常驻列 + 长按菜单。

## 15. U14 修订的审核修正（2026-12-13，独立子代理首轮审查后）

审查结论 **request changes**：3 条 major + 5 条 minor + 2 条 nit。逐条处理：

| 级别 | 问题 | 处理 |
|---|---|---|
| major | 悬浮模式**行高塌陷**：图标组绝对定位后行高不再由 24px 图标撑起（实机量到 20px），而虚拟滚动 spacer 按 `FM_ROW_HEIGHT=24` 算 → 大目录错位 / 露白 | `.fm-actions-overlay tbody tr { height: 24px }` 显式锁行高；实机复测悬浮与触屏均为 24。同步 `fileListWindow.ts` 与 `index.css` 的行高注释（两处互指） |
| major | 长按点击抑制窗口**从 touchstart 起算**：按住超过 ~700ms 再松手不再抑制，补发的 click 会误开抽屉 / 误进目录 | 改记「触发时刻」。本组件里 `Date.now()` 会被 `react-hooks/purity` 判为渲染期副作用，故用 `touchstart.timeStamp + ROW_LONG_PRESS_MS`（hook 定时器自 touchstart 起算）换算，与 click 的 `timeStamp` 同一时间轴；`click` 与 `dblclick` 都过闸。实机验证：长按弹菜单后补发的 click 不再导航（面包屑未变） |
| major | 触屏长按与 `useFileDrag` 的 **300ms 触摸长按起拖**竞争：按在文件图标上会「拖拽预览 + 菜单」同屏，松手可能把文件拖进目录 | `useLongPress({ disabled: isFileDragActive })` + 回调内再判一次 |
| minor | `startRename` 回退分支成死代码、键盘 `r` 分支复制粘贴 | 参数改必填；键盘分支改调 `startRename(path)` |
| minor | 死选择器 `.fm-table-fit-th-actions` | 删除 |
| minor | 悬浮块底色与行底色不一致；悬浮层 / 选中行上 `--text-faint` 对比度不足 | 底色改 `color-mix` 跟行走（hover 10% / 选中 14%，等价不透明色）；悬浮层静止图标色改 `--text-secondary`；触屏 sticky 操作列在选中行上补不透明底色 |
| minor | 禁用入口的 `aria-label` / `aria-disabled` 在无 role 的 `span` 上无效 | 改 `role="img"` + `aria-label`（去掉无效的 `aria-disabled`） |
| minor | 右键不改变选中态，菜单目标与高亮可能不一致 | 右键未选中的行先收敛选中；菜单条目不再各自 `setSelected` |
| nit | 复制按钮 `title`（路径）与 `aria-label`（动作名）不一致 | `title` 改「动作名 + 换行 + 路径」 |
| nit | 混合设备描述与判据语义不符 | 注释与文档改为「按主指针判定」 |

另外采纳的建议：菜单在列表刷新后关闭（条目闭包持有旧路径）、行内改名进行中不弹菜单、`frontend-patterns` 补「菜单第二实例 + 零宽 sticky 悬浮」pattern、`ui-style-guide` §6.3.2 补行高锁与配色。

**验证（修正后）**：`tsc -b --force` 无错、`pnpm lint` 0 error；`FileManager.rowActions` 扩到 8 例（新增「右键收敛选中」「编辑态不弹菜单」）。实机 1440×900：悬浮模式行高 24（修正前 20）、cols=[169,140,100,0]、hover 组底色 `color(srgb 0.899 0.898 0.862)`（不透明、跟行走）、图标色 `rgb(107,93,69)`、右键收敛选中且菜单 4 项；390×844：行高 24、常驻列、长按弹菜单后补发的 click 不再导航。

### 复查后收尾（同一审查者 T3，2026-12-13）

复查结论 **approve with comments**：3 条 major 全部真修复（行高锁 + 注释互指、触发时刻换算且 click/dblclick 双闸、拖拽互斥），另提 3 条 minor，均已处理：

| 级别 | 问题 | 处理 |
|---|---|---|
| minor | **本次修复引入的回归**：`.fm-table.fm-actions-overlay .fm-act-icon { color: --text-secondary }`（0,3,0）压过 `.fm-act-icon:hover`（0,2,0），桌面悬浮模式下 hover 不再变色、删除图标的危险色失效 | 用 `:where(.fm-table.fm-actions-overlay)` 把该规则特异性压到 (0,1,0)，hover / danger / 禁用退让色恢复优先。实机复测：hover 图标 `rgb(19,85,184)`（`--accent-text`）+ 底 `rgba(88,166,255,0.1)`；删除图标 hover `rgb(160,69,43)`（`--danger-text`）+ 底 `rgba(200,90,58,0.12)` |
| minor | 选中行 + 键盘聚焦时悬浮块底色与行不一致（`focus-within` 规则特异性高于选中规则） | 选中规则补 `:focus-within` 变体；实机复测选中行聚焦时组底色为 14% 档（`color(srgb 0.875 0.887 0.868)`），与行底 `--accent-14` 一致 |
| minor | 长按路径不收敛选中（右键有、长按没有） | 收敛逻辑下沉进 `openRowMenu`，右键与长按共用；右键已选中的行仍保持多选 |
| nit | 编辑态下 `onContextMenu` 先 `preventDefault` 再 guard，吞掉了改名输入框里的原生右键菜单（无法右键粘贴） | guard 前移：编辑态不拦原生菜单 |
| nit | 禁用入口注释写「不吃点击」与实现（JS stopPropagation 吞点击）不符 | 注释改为如实描述，并写明为什么不用 `pointer-events: none`（会让 title tooltip 一起失效） |

**未处理的既有问题（计划之外，仅记录）**：`useLongPress` 在 `disabled` 时提前 return、未 `clear()` 旧定时器（多指场景可能被回调判据兜住，无实际后果）；`isLongPressEcho` 对 `timeStamp` 早于触发时刻的合成事件会误抑制（仅测试/合成事件场景）；行高 24px 在 CSS 与 `FM_ROW_HEIGHT` 两处硬编码、靠注释同步（与既有 `FM_SCROLLBAR_W` 同形态）。

### 用户实机反馈：悬浮层上移半行（2026-12-13，已修）

用户截图显示 hover 时图标组画在**上一行**的位置。实测：`.fm-td-actions-cell` 高度为 **0**，组相对行中心偏移 **−12px**。

根因：基础样式的 `display: flex` 让这个单元格变成「匿名 table-cell 里的 flex 盒」，内容（悬浮组）绝对定位后它的高度塌成 0，`top: 50%` 失去参照。修法是悬浮模式下把该单元格改回 `display: table-cell`（高度 = 行高，才是正确的包含块），触屏常驻列仍用 flex 居中不受影响。

实测（修正后）：cell `display: table-cell` / 高 24 / 宽 0，组相对行中心偏移 **0**，仍贴滚动容器右缘（1430 / 1440）；390×844 触屏列宽 132、行高 24、图标常驻，均未受影响。

### 用户反馈：边缘硬分界线改淡出（2026-12-13，已改）

悬浮块原先用 `border-left: 1px solid var(--border-subtle)` 画一条竖直硬分界线，与「浮在行上」的形态冲突。改为：

- 去掉 `border-left`；组本身保留不透明底色（保证图标可读）。
- 左侧 28px 羽化带：`.fm-act-group::before`（`right: 100%`，贴组左缘向左展开）+ `background-color: inherit`（自动跟随静止 / hover / 选中三态底色）+ `mask-image: linear-gradient(to left, #000, transparent)`；`pointer-events: none` 不拦底下点击与选区。
- 显隐仍是 `opacity` 淡入淡出（0.12s → 0.15s）。

实机（1440×900，hover 行）：`border-left` 计算值 0px；`::before` 宽 28px、底色与组一致（`color(srgb 0.899 0.898 0.862)`）、mask 生效；截图复核无硬线、被遮住的 SIZE 列内容在羽化区自然透出。

### 用户实机反馈：移动端仍常驻操作列（2026-12-19，已修）

用户截图（Android Chrome 390×844 等效宽）显示文件表每行仍带完整「操作」列（复制 / 编辑 / 重命名 / 删除 3–4 枚图标与「操作」表头），名称/时间列被挤窄、时间被裁成 `2026-06-`。

根因：§14 按 `useHoverCapable()` 分叉，触屏走「常驻 132px 操作列」分支；该分支的理由写的是「文件行也没有长按/右键菜单可兜底，只有单击选中、双击进目录」——但同一次修订已经补了长按 500ms 菜单，前提失效，触碰端常驻列变成纯冗余并挤压正文列。

修法（统一零宽悬浮，不再按指针能力分叉）：

- 删除 `useHoverCapable` 与 `FM_COL.actions` / `fitFileTableColumns` 的 `actionsW` 参数：操作列 `<col>` 恒为 0，`fit` 算式不再为操作列扣 132px（390px 容器下 name/mtime/size = 140/140/100，全部不压缩；最小无溢出容器从 416 降到 284px）。
- `.fm-actions-overlay` 条件类与触屏常驻列 CSS 分支一并删除，零宽 sticky 单元格、绝对定位图标组、行高锁与 `color-mix` 行底色规则合并为 `.fm-table` 基础样式。
- hover 显形规则包进 `@media (hover: hover)`（触屏点按后 `:hover` 会粘滞，否则点过的行会浮出可点操作层；`tr:focus-within` 保留在外层供键盘/读屏焦点显形）。
- 触屏动作入口继续靠行级长按 500ms 菜单（与右键共用 `openRowMenu`，菜单内四项完整可用）；图标 `<button>` 仍保留在 DOM 中供键盘/读屏（`tr:focus-within` 显形）。

**验证**：`pnpm exec tsc -b --force`、`pnpm lint`、`pnpm test`（`FileManager.rowActions` 8 例 + `fileTableLayout` 更新期望 + `FileTableFit`）通过；未在真机复测视觉（需用户刷新 dev 服务后确认移动端无「操作」列）。
