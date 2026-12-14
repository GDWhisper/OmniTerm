# Agent Edit Manual

为有**特殊维护约定**的组件提供文件级索引——agent 接到具体修改任务时，
能快速定位要改的文件、避免漏改。

> **Agent 触发条件**：接到「加命令 / 改配置 / 修 bug / 加翻译」等具体修改
> 任务时，**先在本表搜目标组件**，列出涉及的所有文件再动手。
>
> 「一般组件」（无特殊约定）**不收录**——按 `docs/architecture/frontend.md`
> 的 Source Tree 走即可。

## 已收录组件

| 组件 | 收录原因 |
|------|---------|
| [Settings](#settings) | Sidebar 弹出面板模板，移动/桌面双布局，i18n 多 section |
| [TmuxCheatsheet](#tmuxcheatsheet) | 数据/视图分离 (data.ts + 两个 translation.json) |
| [OmniTermLogo](#omnitermlogo) | 像素精灵单一真源 + 派生资产靠生成脚本，漏跑会与 favicon/PWA 图标脱节 |
| [FileDrawer / FileEditor](#filedrawer--fileeditor) | 抽屉文件编辑器：模式意图语义 + CodeMirror 视图生命周期 + 内建搜索（改任一项前必读） |
| [Sidebar 项目卡片](#sidebar-项目卡片) | 拖拽排序联改前端 5 处 + 后端 3 处（迁移/路由/store），指针状态机有隐性约束 |
| [ChatView 滚动与浏览位置记忆](#chatview-滚动与浏览位置记忆) | 滚动状态机 + 跨会话不重挂载的位置记忆，改动联改 4 个文件 |

> 看到没有收录的组件？如果它符合下方「收录标准」，按其格式追加 entry。

## 收录标准

组件满足以下任一条件时进表：

- 数据/视图分离（数据在 `data.ts` / JSON，组件只渲染）
- 修改要联改多个文件（i18n、store、backend 路由等）
- 有不直观的状态机、生命周期约定
- 维护指引只在某个文件顶部 JSDoc 里，不进表 agent 会漏

不符合的不要进——保持本表「**有约定才收录**」的纯粹性。

---

## Settings

Sidebar 底部齿轮按钮 → 弹出设置面板。**移动端双层容器修复已落地：外层 `overflow:hidden` + 显式 `height` 裁切 `borderRadius` 圆弧，内层 `overflowY:auto` 滚动。**

- `frontend/src/components/Settings/Settings.tsx` — **纯内容**：theme / language / fontSize / 开关 / 会话 section（`PermissionTimeoutSection` 权限超时三态模式行 + 秒制时长滑块 + `SessionTimeoutSection` 三个分钟 `DisconnectSlider`）。改这里动设置项
- `frontend/src/components/Settings/AgentSettings.tsx` + `frontend/src/components/Settings/presets.ts` — **agent 预设**：增/改预设只动 `presets.ts`（维护指引见其文件头 JSDoc），`AgentSettings.tsx` 一般不改；同时改两个 translation.json 的 `settings.agents.preset.*` key
- `frontend/src/components/Settings/SettingsPopup.tsx` — **弹出层骨架**：定位、滚动、关闭逻辑。一般不改；改这里意味着动弹出行为。从 `../constants/popup` import 定位常量
- `frontend/src/components/constants/popup.ts` — 移动端定位常量（`MOBILE_NAV_HEIGHT`、`SIDEBAR_BOTTOM_BAR_HEIGHT`、`MOBILE_STATUS_BAR_RESERVE`、`GAP`），SettingsPopup 与 TmuxCheatsheetPopup 共享
- `frontend/src/stores/appStore.ts` — `settingsOpen` + `toggleSettings()`（与 `tmuxCheatsheetOpen` 互斥）
- `frontend/src/components/Layout/Layout.tsx` — 触发按钮 `data-toggle="settings"` + Desktop/Mobile 双路径条件渲染 `<SettingsPopup />`
- `frontend/src/locales/{en,zh}/translation.json` — 改这里：增/删/改 `settings.*` i18n key

**加一个设置项的标准路径**：`Settings.tsx` 加 section（参考现有 `theme` / `fontSize` / `autoCopySelect` 结构）+ 两个 translation.json 加 key。如需新 store 状态 → `appStore.ts`。断连/回收类分钟滑块复用 `DisconnectSlider`（值域 1..60、`WARNING_THRESHOLD_MIN=30` 触发内存警告，见 `Settings.tsx` 顶部常量）；非分钟粒度的滑块（如权限超时的 30 秒步进 + 「总是」档）用同一组件的 `min`/`max`/`step`/`renderValue` 覆盖，并把单位口径收进 `utils/` 里的纯函数——时长文案目前真源是 `utils/permTimeout.ts`（面板与聊天告知消息共用，改档位只改它）；若需后端持久化（如 ACP 空闲回收走 `api.setAcpIdleRecycle`）→ `client.ts` 加 API 函数 + 后端 `src/api/settings.rs` 加路由（挂 `require_auth_mw` 保护组）。

**默认终端引擎（`DefaultEngineSection`）是跨文件设置，改它先看真源**：值定义/解析/回落全在 `frontend/src/utils/terminalEngine.ts`（无 React）+ `frontend/src/hooks/useTerminalEngine.ts`（store × 宿主可用性），消费方为 `Settings.tsx`、`Sidebar/CreateSessionModal.tsx`、`FileManager/FileManager.tsx`、`FileManager/OpenTerminalDialog.tsx`、`FileManager/OpenTerminalConfirmDialog.tsx` 五处。新增引擎选项只改 `TERMINAL_ENGINES`；**切勿在组件里再写一份 `multiplexerAvailable` 判定或硬编码 `'pty'`**（历史上「在此打开终端」写死 pty 就是脱离默认值的成因），引擎展示名统一走 `terminalEngineLabel`，视觉规格见 `docs/visual-design/ui-style-guide.md` §8。

**等待动画（`ThinkingEffectSection`）同样走注册表真源**：ACP 等待指示器（消息流底部状态行）的特效定义 / 白名单 / 存档键 / 帧生成器全在 `frontend/src/utils/thinkingEffects.ts`（选项数组顺序即设置面板按钮顺序），渲染组件为 `frontend/src/components/Chat/ThinkingIndicator.tsx`；新增一个特效只改注册表 + 两个 translation.json 的 `settings.thinkingEffect.<id>` 展示名 key，store / 设置面板 / 组件零改动。总开关关闭 = 指示器整体不渲染；与「像素动效」开关互不联动，勿把两者合并。

**复制为新弹窗**：见 `docs/architecture/frontend-patterns.md`：
- 简单单 section 走「Sidebar 底部按钮弹出面板」契约
- 多分类 / 固定尺寸的游戏风格面板走「状态栏游戏风格面板模板」（以 Settings 为 reference）

---

## TmuxCheatsheet

Sidebar 底部书本图标按钮 → 弹出 tmux 速查面板。**已完成数据/视图分离**。

- `frontend/src/components/TmuxCheatsheet/data.ts` — **改这里**：增/删/改命令 (`SECTIONS` 数组)。维护指引见本文件顶部 JSDoc
- `frontend/src/components/TmuxCheatsheet/TmuxCheatsheet.tsx` — 一般不改；改这里意味着动渲染层
- `frontend/src/components/TmuxCheatsheet/TmuxCheatsheetPopup.tsx` — 一般不改；改这里意味着动弹出层行为（位置、Esc/外部点击、视口翻转）
- `frontend/src/locales/en/translation.json` — 改这里：增/删/改英文 i18n key（`tmuxCheatsheet.*` 命名空间）
- `frontend/src/locales/zh/translation.json` — 改这里：增/删/改中文 i18n key

**加一条命令的标准路径**：`data.ts` 的 `SECTIONS` 数组加项 + 两个 translation.json 各加一条 `tmuxCheatsheet.<key>`。

---

## OmniTermLogo

侧栏顶部 CRT 像素精灵（同一图形也用于浏览器 favicon 与 PWA 桌面图标）。**像素数据是单一真源，派生资产由脚本生成。**

- `frontend/src/components/PixelUI/omnitermSprite.ts` — **改这里**：像素真源（`OMNITERM_SPRITE` 数组 + `LOGO_COLORS` 调色板），唯一需要手改的文件
- `frontend/src/components/PixelUI/OmniTermLogo.tsx` — 一般不改；从真源 `map` 出 `<rect>` 的数据驱动渲染层
- `frontend/public/favicon.svg`、`icon-192.png`、`icon-512.png` — **产物，勿手改**；由生成脚本覆盖
- `scripts/gen-logo-icons.mjs` — 生成 / 校验脚本（`--check` 供 CI 用，零依赖）

**改 logo 的唯一路径**：编辑 `omnitermSprite.ts` → `node scripts/gen-logo-icons.mjs`（重写 favicon 与两个 PWA 图标）→ 与 `.ts` 一起提交。约束：`omnitermSprite.ts` 不得使用 enum/namespace 等不可剥离语法（生成脚本靠 Node type stripping 直接 import 它）。

---

## FileDrawer / FileEditor

右侧文件管理器的底部抽屉：单击行预览、双击行进目录、行内「编辑」按钮以编辑态打开。**模式意图、CodeMirror 视图生命周期与内建搜索三处有不直观约定。**

- `frontend/src/components/FileManager/FileDrawer.tsx` — **抽屉骨架与模式**：`initialMode` 是「打开意图」而非受控 state（换文件回本次意图、不无条件回 view）；SSE 外部改动 500ms 去抖里读 `modeRef`（编辑态只标记不刷新，否则吞掉未保存编辑）；越界保存先挂起弹确认再带 `allowEscape=true` 重发。顶栏搜索按钮只在 `editorVisible`（源码/编辑态）时渲染，编辑器卸载即收起面板
- `frontend/src/components/FileManager/FileEditor.tsx` — **CodeMirror 接线**：视图只建/毁一次（文件变更才毁），模式切换走 compartment 原地 reconfigure 并恢复滚动；StrictMode 同文件重跑不毁视图；外部内容变更经 `content` prop 全量 diff 同步。搜索面板（受控 `searchOpen`）+ Ctrl/Cmd+F 容器捕获拦截 + 装饰 StateField 都在此，契约见 frontend-patterns「抽屉文件编辑器内搜索」
- `frontend/src/components/FileManager/fileSearch.ts` — **改这里**：搜索匹配纯函数（正则非法 / 零长匹配 / `MAX_SEARCH_MATCHES` 截断三条边界）。改匹配语义只动此文件 + `fileSearch.test.ts`
- `frontend/src/components/FileManager/icons.tsx` — 顶栏/面板图标库（`IconSearch` / `IconArrowUp` / `IconArrowDown` / `IconX` 已被搜索面板复用）
- `frontend/src/index.css` — `.fm-editor-search*` 面板样式（浮层本体走 `.pixel-float`）
- `frontend/src/locales/{en,zh}/translation.json` — `drawer.search*` i18n key

**加一个编辑器内搜索能力的标准路径**：`fileSearch.ts` 扩展匹配语义 → `FileEditor.tsx` 面板加控件 → 两个 translation.json 加 key。**不要引 `@codemirror/search`**（见 frontend-patterns 该条约定的取舍记录）。


---

## Sidebar 项目卡片

侧栏项目列表：卡片展开/折叠、右键菜单、**拖拽换序**（顺序跨刷新持久化）。拖拽契约的完整 ADR 在 `docs/architecture/frontend-patterns.md`「列表拖拽排序」，视觉规格在 `docs/visual-design/ui-style-guide.md` §7.7——改任一项前必读。

- `frontend/src/components/Sidebar/Sidebar.tsx` — **拖拽状态机在此**：鼠标/笔移动超 4px 立即起拖、触摸长按 500ms（`PROJ_LONG_PRESS_MS`，与列表滚动消歧）；过滤 `button` 与头部动作 button；`projDrag`（渲染态）/ `projDragRef`（事件态 + 长按计时器）/ `dragSourceRef`（隐藏的源卡）/ `dragGhostRef`（跟随浮层，挂侧栏根节点、不随列表滚动；transform 直写，松手/取消/卸载须移除浮层并恢复源卡可见性）多轨；`elementFromPoint` 定位目标卡（触摸隐式 capture 下 `e.target` 不可用；jsdom 无布局，测试靠 `getBoundingClientRect` stub）；手动滚动用 document 捕获监听重算插入点，边缘自动滚动用 rAF 循环；松手调 `commitProjectReorder`（乐观重排 + PUT + 失败回滚）；补发 click 仅在「真拽到过别的卡」时抑制（`projPressAtRef`），原地按下松手 / 触摸长按原样松手必须放行 click
- `frontend/src/components/Sidebar/ProjectCard.tsx` — 头部 `onPointerDown` 接线 + `lifted` prop（拽起态：投影/描边/z-index；实际跟随视觉在克隆浮层上，源卡同时挂 class 但已 `visibility: hidden`）；卡片根 `data-proj-id` 是滚动定位与拖拽命中的共同锚；**无独立手柄**（刻意去掉，勿加回）
- `frontend/src/utils/projectReorder.ts` — **顺序计算纯函数**（`computeProjectReorder`）：本地重排、落盘载荷、失败回滚共用；改插入语义只动此文件 + 其 `.test.ts`
- `frontend/src/utils/edgeAutoScroll.ts` — **边缘自动滚动判定**（Shared）：指针进入滚动容器上/下触发带即按帧滚动，到边界返回 false；Sidebar 48px/10px、FileManager 40px/8px 由调用方传参。改判定语义只动此文件 + 其 `.test.ts`
- `frontend/src/index.css` — `.sidebar-project-lifted`（6px 硬影 / accent 描边 / z-index / `pointer-events: none` 是命中判定前提；transition 不含 transform——跟随指针零延迟）/ `.sidebar-project-drop-line`
- `frontend/src/api/client.ts` — `reorderProjects(ids)` → `PUT /projects/order`；`Project.position` 字段
- `migrations/20261011_add_project_position.sql` + `src/api/projects.rs` + `src/models/project.rs` — 后端排序列、`reorder_projects`（全量 id 集合校验 + 单事务）、`list_projects` 排序口径 `position ASC, created_at DESC`；新建项目 `MIN(position)-1` 置顶

**改拖拽行为的标准路径**：插入判定/顺序 → `projectReorder.ts`；手势与视觉反馈 → `Sidebar.tsx` + `index.css`；持久化契约 → `src/api/projects.rs`（前后端必须同步：前端发全量 id，后端按集合一致性校验）。**不要改用 HTML5 DnD**（触摸设备不派发，见 frontend-patterns 该条约定的取舍记录）；**不要加回独立手柄**（常驻视觉噪音，长按起拖是维护者拍板的交互）。

## FileManager → ChatInput @ 拖拽

文件管理器行图标拖到 ACP 输入框时插入 `@工作区相对路径`（不是移动文件、不是附件）。

- `frontend/src/components/FileManager/useFileDrag.ts` — 手势与投放判定：Pointer Events
  状态机、`onDropAtMention`、`elementsFromPoint` 先判 mention 再判 `data-drop-path`、松手后
  一次性 click 抑制。
- `frontend/src/components/FileManager/FileManager.tsx` — `handleDropToChat`：用完整 `files`
  数组过滤 `File`/`SymlinkFile`，目录/未知路径 toast；把绝对路径写入
  `useChatStore.getState().requestMention(...)`。
- `frontend/src/stores/chatStore.ts` — 顶层 `pendingMention` + `requestMention` +
  **原子** `consumeMention(sessionId)`（防 StrictMode 重复插入）；不要复用 `pendingInsert`
  （整段替换语义）。
- `frontend/src/components/Chat/ChatInput.tsx` — `workspacePath` prop、最后光标跟踪、
  `insertMentionPaths`（相对化/过滤/8 条上限/`@token` 替换/追加末尾）、投放区标记
  `data-at-mention-drop`。
- `frontend/src/utils/path.ts` — `relativeToWorkspace`；`frontend/src/utils/atReference.ts` —
  `insertAtReferences` / `isAtReferenceSafePath` / `MAX_AT_REFERENCES`。
- `frontend/src/index.css` — `body.fm-dragging .chat-input[data-at-mention-drop]` 投放态；
  两个 `translation.json` 的 `chat.input.atDropSkipped`。
- 测试：`useFileDrag.mention.test.tsx`（stub `document.elementFromPoint` + PointerEvent）、
  `ChatInput.test.tsx` 的 mention describe、`atReference/path` 纯函数测试。

**不要**改回 HTML5 DnD；**不要**放行工作区外/含空白或 `@` 的路径（后端会静默跳过）；
**不要**把目录当作可引用项。

## ChatView 滚动与浏览位置记忆

改 ACP 聊天的滚动 / 贴底 / 浏览位置行为前必读。完整约定在 `docs/architecture/frontend.md`「ACP Chat View」节的「贴底跟随」与「浏览位置临时记忆」两条，这里只列文件与最易踩的点：

- `frontend/src/components/Chat/ChatView.tsx` — 滚动状态机本体。两个 `useLayoutEffect` **有声明序依赖**：装恢复令牌的 effect 必须声明在贴底 effect 之前（同一提交按声明序执行，passive effect 赶不上贴底 effect 对本会话的第一次执行）；往里新增「让滚动内容变高/变矮」的条件渲染必须同步进贴底 effect 的 deps（否则无 scroll 事件静默失跟）
- `frontend/src/utils/chatScrollMemory.ts` — 浏览位置临时记忆（模块作用域有界 Map，刷新即清）。保存走 `handleScroll` 写穿、清除走四个用户置底入口 + `useAcpChat` 的 replay 重建；**勿**改成切会话 cleanup 补存（DOM 已提交为新会话内容，读到的是夹紧后的错值），**勿**改用 sessionStorage（跨刷新存活与需求相反）
- `frontend/src/hooks/useAcpChat.ts` — `replay_start` 的 `!suppressReplay` 分支里清记忆（内容从空白重建；suppress 的连接即重放不清）
- `frontend/src/components/Chat/ChatView.testUtils.ts` — `resetChatViewStores()` 负责清记忆表（模块级状态跨用例残留，新测试文件依赖它隔离）

**提问导航（2026-12-14，完整决策见 `docs/dev/plans/2026-12-14-chat-prompt-nav.md`）**：桌面右侧书签栏 / 移动端 18×54 把手 + 列表 / 旧顶部卡片三态互斥，改任一项前联读：

- `frontend/src/utils/promptNavMode.ts` — `rail | card | off` 联合类型、选项数组、localStorage 键与旧布尔键迁移；**新增形态只改这里 + 两份 locale**，勿在组件里写字符串白名单
- `frontend/src/components/Chat/usePromptNav.ts` — 共用数据层：过滤 `role==='user' && !undelivered`、单行预览、`MAX_PROMPT_NAV_ITEMS=50` + `hiddenCount`、35% 视线 active、滚动/ResizeObserver（rAF 节流）
- `frontend/src/components/Chat/ChatPromptRail.tsx` — 桌面 44px 栏；书签编号 / hover 预览 / active 自动滚入；`CHAT_PROMPT_RAIL_WIDTH_PX` 导出给 ChatView
- `frontend/src/components/Chat/ChatPromptHandle.tsx` — 移动端 S2 18×54 把手 + 248px 列表；遮罩 / Esc / 外部点击关闭，点行跳转并收起
- `frontend/src/components/Chat/ChatView.tsx` — 三态分支；**书签栏显示时 content 加 `paddingRight: 44`**，回底按钮 `right = 44 + 滚动条槽宽`、搜索条 `right = 8 + 44 + 滚动条槽宽`，改栏宽必须同步这三处；移动端把手不预留宽度
- `frontend/src/components/Settings/Settings.tsx` — Settings → 会话的三态分段按钮（顺序与 `PROMPT_NAV_MODES` 同源）
- `frontend/src/stores/appStore.ts` — `promptNavMode` + `setPromptNavMode`（持久化走 utils，不在 store 里另写键）
- 跳转复用 `flashMessage`；顶部卡片只在 `card` 形态渲染，`rail/off` 下不做卡片测量但 ResizeObserver 仍要维护滚动条槽宽与贴底重钉

