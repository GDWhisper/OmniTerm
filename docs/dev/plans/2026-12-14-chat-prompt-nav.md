# ACP 提问导航：桌面右侧书签栏 / 移动端把手

> 状态：**已实施（2026-12-14）**
> 触发条件：修改 `frontend/src/components/Chat/ChatPromptRail.tsx`、`ChatPromptHandle.tsx`、`usePromptNav.ts`、`frontend/src/utils/promptNavMode.ts`、`ChatView.tsx` 的提问导航分支、`Settings.tsx` 的「提问导航」三态选择前**必读**
> 关联：`docs/visual-design/ui-style-guide.md` §7.15 / §7.16、`docs/architecture/frontend-patterns.md`「提问导航」、`docs/dev/plans/backlog/2026-12-12-frontend-ui-review.md` U12、`CHANGELOG.md`

## 背景

ACP 聊天原先只有「上次输入」顶部悬浮卡片：它只服务**最近一条**已送达用户输入，且只在气泡升出视口顶部时出现。多轮会话里用户想回到更早的某条提问，只能手动滚动。

需求（2026-12-14 与维护者对齐）：

- 右侧提供用户消息入口，点击跳回对应气泡并闪烁；
- 与顶部「上次输入」卡片在设置中**二选一 / 关闭**，后续默认用新功能；
- 移动端要 mini，避免占用过多消息显示空间；
- 视觉与 OmniTerm 现有像素硬角 / 硬投影 / 纸色 token 一致。

## 设计决策

### D1：桌面完整书签栏，移动端 S2 短把手

- 桌面：消息列右侧预留 **44px**，栏体内每条已送达用户消息一枚编号书签；默认只显示编号，hover / 键盘聚焦向左展开预览；超过 50 条时栏内滚动，active 自动滚入可视区。
- 移动端：**S2 18×54px 侧边短把手**（三条点 + 数量），不预留消息列宽度；点按展开 **248px** 列表，行高约 44px，点行跳转并收起。
- 否决项：移动端 S1（14px 短把手，图标/数量太挤）与 S3（14px 全高刻度栏，用户最终选 S2）；桌面 hover 预览与移动端展开列表由同一份数据派生，不各造一套。

### D2：设置三态互斥，默认书签栏

`promptNavMode: 'rail' | 'card' | 'off'`，唯一真源在 `frontend/src/utils/promptNavMode.ts`。

- `rail`：书签栏（桌面）/ 把手 + 列表（移动端）——**新默认**；
- `card`：保留旧「上次输入」顶部卡片，只服务最近一条；
- `off`：都不渲染。

迁移：旧键 `omniterm_last_prompt_card`：

| 旧存档 | 新形态 |
|---|---|
| 无 | `rail` |
| `'true'` | `rail`（新默认） |
| `'false'` | `off`（尊重显式关闭） |
| 非法新值 | `rail` |

设置面板用与「思考收起态」同款分段按钮行（`btnBase` / `btnActive`），三态互斥；`persistPromptNavMode` 写入新键并删除旧键。

### D3：共用数据层 + 50 条显式上限

`usePromptNav` 统一派生：

- 过滤 `role === 'user' && !undelivered`；
- 预览 `text` 压平空白，纯附件用 `chat.lastPromptAttachment`；
- 只保留**最近 50 条**，返回 `hiddenCount`；栏头显示 `+N`，移动端列表底部显示「仅显示最近 50 条，更早的提问请用搜索」——不静默截断（§P1）；
- active = 消息区顶部往下 **35%** 视线处最后一条用户消息；没有则指向第一条。

### D4：跳转复用既有高亮通道

点击书签 / 列表行：

1. 目标气泡滚到消息区顶缘下方 `CHAT_PROMPT_JUMP_TOP_PX = 12px`（顶部对齐，保留其后的回复上下文）；
2. 复用 `flashMessage`（accent ring 1.5s），不新造高亮通道；
3. 点击桌面书签时先收起 hover 预览，避免预览盖住刚滚到顶部的目标。

### D5：桌面预留槽 vs 移动端覆盖

- 桌面：`OverlayScroll` content 加 `paddingRight: 44`，书签栏绝对定位在预留带内（`right: scrollbarGutter`），**不压气泡**；回底按钮与搜索条同步让位。
- 移动端：把手绝对定位在消息区右缘，不预留宽度，会轻微压住气泡右缘约 8px；`::before` 把命中区向左侧扩 10px（约 28px）。这是换取「几乎为零的常驻占用」的有意取舍。

### D6：顶部卡片保留为 `card` 形态

旧卡片的显隐、跳转让位与淡出逻辑全部保留，只在 `promptNavMode === 'card'` 时渲染/测量；`rail` / `off` 下不做无谓测量。**不删旧代码**，用户可随时切回。

## 实施落点

| 文件 | 内容 |
|---|---|
| `frontend/src/utils/promptNavMode.ts` | 三态类型、选项数组、存取键、旧布尔键迁移、持久化 |
| `frontend/src/components/Chat/usePromptNav.ts` | 书签派生、50 条上限、预览 200 字符上限、`hiddenCount`、35% 视线 active、滚动 / ResizeObserver 监听；`card`/`off` 下跳过派生 |
| `frontend/src/components/Chat/ChatPromptRail.tsx` | 桌面 44px 书签栏、编号书签、hover/focus 预览、active 自动滚入、`+N` |
| `frontend/src/components/Chat/ChatPromptHandle.tsx` | 移动端 18×54 把手、248px 列表、遮罩 / Esc / 外部点击关闭、行跳转、打开时焦点落 active（缺失退第一行） |
| `frontend/src/components/Chat/ChatView.tsx` | `promptNavMode` 分支、内容面 `paddingRight`、跳转、回底 / 搜索条让位 |
| `frontend/src/components/Settings/Settings.tsx` | 设置 → 会话：三态分段按钮 |
| `frontend/src/stores/appStore.ts` | `promptNavMode` 状态 + `setPromptNavMode` |
| `frontend/src/index.css` | `.chat-prompt-rail*` / `.chat-prompt-handle*` / `.chat-prompt-menu*` |
| 两份 `translation.json` | 设置三项 + `chat.promptNav.*` |

## 验证

- [x] `pnpm exec tsc -b` 通过
- [x] `pnpm lint` 0 error（仅既有 hook 依赖 warning）
- [x] `pnpm test` 全量 1712 例通过；其中提问导航新增 36 例（`usePromptNav` 7 / `ChatPromptRail` 5 / `ChatPromptHandle` 6 / `ChatView.promptnav` 8 / `promptNavMode` 10），另有 `ChatSearchBar` 让位限宽 1 例、`ChatView.search` 搜索跳转 zoom 1 例，Settings / appStore / lastprompt 更新用例同步通过。
- [x] 实机 1440×900：书签栏 44px、hover 预览 236px、点击跳转 + accent ring + active 切换、内容列让位
- [x] 实机移动态（viewport 390×844）：18×54 把手、点按展开 248px 列表、active 行 `aria-current`、点行跳转并收起；遮罩 `mousedown` 不关闭、`click` 关闭（mousedown 守卫生效）
- [x] 实机亮/暗主题：active 书签字色两套均为 `--accent-ink` `rgb(18,20,26)`（`#12141A`）
- [ ] 长会话上拉分页后的书签补齐与 50 条上限：逻辑由 `usePromptNav`（上限 / hiddenCount）与 `ChatPromptRail`（`+N`）单测覆盖，未做长会话实机回归

## 已知边界

- 已送达用户提问**少于 2 条**时不渲染书签栏 / 移动把手（单条无需导航）；`card` 形态沿用旧卡片逻辑，不设该门槛。
- 书签只覆盖**当前已加载窗口**（分页加载后自动补齐），不请求完整会话历史；更早的提问仍走会话内搜索。
- 编号是**当前书签列表内序号**，不是会话全局序号；上拉加载更早页后编号会整体后移。
- 移动端把手视觉上压住气泡右缘约 8px，但 `::before` 命中区左扩 10px（约 28px）后实际覆盖气泡右缘约 16px——气泡边缘的长按/点按可能被把手截获（S2 的刻意取舍）；列表展开时遮住右侧内容，关闭后消失。
- 桌面预览是 hover/focus 浮层，触屏桌面布局没有 hover；触屏场景应使用移动布局或点击书签直接跳转。

## 勘误

- **2026-12-14 实施后视觉调整**：桌面书签栏栏体由 `--bg-elevated` 实底改为**透明底**，仅保留左缘 1px `--border-subtle` 分隔线；书签自身的 pixel 卡片底（`--bg-elevated` + 边框 + 硬投影）不变。原因是 44px 宽的整条实底在实机上读作一列独立面板，与消息区割裂；透明后书签直接浮在页面背景上。移动端把手是独立按钮，底色保留。
- **2026-12-14 移动端把手位置上移**：`.chat-prompt-handle` 的 `top` 由 `36%` 改为 `12px`（贴右上角），原位置在消息区垂直中部偏上、视觉过于突兀；展开列表仍为 `top: 90px; right: 26px`，位于把手下方向下展开。

## 文档闭环

- `docs/visual-design/ui-style-guide.md`：§7.15 / §7.16 视觉规格
- `docs/architecture/frontend.md`：Source Tree + ACP Chat View 子节
- `docs/architecture/frontend-patterns.md`：「提问导航」契约
- `docs/workflows/agent-edit-manual.md`：ChatView 条目补文件与联改点
- `CHANGELOG.md`：`[Unreleased] Changed` 一条
