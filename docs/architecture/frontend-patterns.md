# Frontend Patterns

记录 OmniTerm 前端开发中复用的设计模式与约定。每个 pattern 是
「数据如何从代码外部流入组件」「组件如何对外暴露接口」的契约。

新增组件或拆分数据前先扫一眼本文档，避免重复发明。

> **相关文档**：[`docs/visual-design/ui-style-guide.md`](../visual-design/ui-style-guide.md) 记录了
> 面板/弹窗的**视觉规格**（尺寸 token、颜色、态）。本文档只管**代码架构**
> （文件结构、hook、子组件拆分、复制清单）。两边互不重复。

## 可滚动区域统一 OverlayScroll (scrollable-area convention)

**适用场景**：任何会出现**纵向滚动**的区域——sidebar 弹出面板、游戏风格
面板的内容区、下拉 / 自动补全菜单（如 `ChatInput` 斜杠命令框、
`ConfigToolbar` 选项菜单）等。**不分面板还是小菜单，一律走此约定**。

**约定**：

- 一律包一层 `<OverlayScroll>`（`frontend/src/components/Common/OverlayScroll.tsx`）：
  保留原生滚动条并主题化（窄、pixel 直角、可拖动），gutter 在首次渲染即预留
  6px、thumb 平时透明、hover/focus 进容器才显现，滚动槽（track）**始终透明**
  不铺底色，不挤压/reflow 其他内容
- **禁止**手写 `overflow-y: auto` + 原生滚动条样式
- 尺寸由外层 `style` 给定，两种模式：
  - **填满型**（面板内容区）：flex 父容器里 `style={{ flex: 1, minHeight: 0 }}`
  - **shrink-to-fit 菜单**（下拉 / 补全框）：`contentStyle={{ flex: '0 0 auto', maxHeight: … }}`，
    内容少时自适应高度、超出 maxHeight 才滚动（详见组件 docstring）
- **唯一例外**：需要**横向**滚动的容器（如 FileManager 表格的真实滚动元素
  `.fm-table-scroll`，外层 `.fm-table-wrap` 是 `overflow: hidden` 不滚动）
  ——OverlayScroll 只支持纵向，这类保留主题化原生滚动条；其视觉由 `index.css`
  「常显主题化滚动条」一组共用规则统一（8px 常显、槽底透明；CodeMirror 的
  `.omni-code-editor .cm-scroller` 也在这组选择器里，勿在组件内另写一份）。
  既有的裸原生滚动容器（`.settings-tabs` / `.chat-search-results` /
  `.todo-column-body` / `.audit-list`）暂未包 `<OverlayScroll>`，视觉已并入同一组
  规则；组件内联 `overflow: auto` 的滚动块挂 `.native-scrollbar` 类即加入该组
  （如聊天内联 diff、Markdown 代码块 / 表格横向滚动、文件图片预览）。
  Modal 内的纵向列表可直接挂 `.overlay-scroll-content`（`DuplicateProjectsDialog`
  即此形态；已被 `<OverlayScroll>` 包裹的内容无需重复挂类）。新增滚动区不再照此扩列，仍按上面的
  OverlayScroll 约定实现
- **原生表单元素（textarea 等）**：无法被 `<OverlayScroll>` 的 div 包裹，直接在
  元素上挂 `.overlay-scroll-content` 类即可获得同一主题化滚动条
  （窄、pixel 直角、hover/focus 才显现），禁止裸用浏览器默认滚动条

**已有案例**：

- `Settings.tsx` / `TmuxCheatsheetPopup.tsx` — 面板内容区（填满型 `flex: 1`）
- `ConfigToolbar.tsx` / `ChatInput.tsx` — 下拉菜单（shrink-to-fit `maxHeight`）
- `ChatMessage.tsx`（thinking 块 / 工具内容预览）— 消息块内滚动（shrink-to-fit `maxHeight`；流式内容锚定配套 `useStickScroll`，见 `frontend/src/hooks/useStickScroll.ts`）

## 底部抽屉骨架 (drawer-shell convention)

**适用场景**：底部滑出式抽屉（文件预览/编辑、diff 查看）——外层容器 + 木纹标题栏 + 高度拖拽条。

**约定**：

- 统一用 `<DrawerShell>`（`frontend/src/components/Common/DrawerShell.tsx`）：
  - props：`height`（受控）、`onHeightChange`（逐帧更新受控高度）、`onHeightCommit`（拖拽松手一次，调用方在此落盘）、`title`（`.panel-title-bar` 文案，调用方负责 i18n）、`children`
  - 内部：外层容器（flex column + `--bg-elevated` + borderTop）+ `.panel-title-bar` + 高度拖拽条（`.drawer-drag-bar`/`.drawer-drag-grip`，index.css：视觉 6px，命中区经 padding + 负边距扩到 22px 供触摸）
  - 拖拽逻辑在 `useDrawerResize`（`frontend/src/hooks/useDrawerResize.ts`）：Pointer Events（pointerdown/move/up/cancel，兼容鼠标与触摸；mouse 事件在触摸设备不派发，禁止退回）+ `touch-action: none`；高度钳制走 `clampDrawerHeight`（`utils/drawer.ts`，[120, innerHeight-60] 单一真源）
- 调用方提供：header 行（标题 + 操作按钮）、内容区（`flex: 1, minHeight: 0`）、可选状态栏
- 高度持久化由调用方做（FileDrawer → FileManager `omniterm_drawer_height`；GitDrawer → GitPanel `omniterm_git_drawer_height`），hook 只做纯拖拽状态机。**只在 `onHeightCommit` 里写 storage**——用 useEffect 监听高度会在一次拖拽里逐帧落盘
- **默认高度**：无历史记录时取视口高度 50%（`getInitialDrawerHeight`，`frontend/src/utils/drawer.ts`，与拖拽钳制同范围）——点开文件默认占文件管理器一半
- 禁止复制拖拽逻辑/外层容器样式——新抽屉一律基于 DrawerShell

**左上角角标（corner-grip convention）**：抽屉顶边高度条与面板左缘宽度条的交点处有一个角标，一次拖拽同时改文件管理器宽度与抽屉高度。

- 视觉：`.drawer-corner-grip`（index.css，内嵌两条平行 `/` 斜线 SVG（//）+ `cursor: nwse-resize`，描边色取浅色（深木纹标题栏上的高对比），hover 变最亮；14×14 命中区——刚好占满标题栏内左上角、`//` 顶到边框）
- **物理位置**：角标不在 `.drawer-drag-bar` 内部——是 `DrawerShell` 根 div 的绝对定位子元素（`top: 0; left: 0`），锚在标题栏最左上角。深棕木纹背景上浅色描边对比度高、清晰可见；不与 `.drawer-drag-grip` 灰色背景条视觉重叠（角标底 ≤ 标题栏底之上 ≥3px，bar.padding 上扩到标题栏底部以上 10px）。`z-index: 4` 高于 bar(2)
- **不要放回 bar 内部**：22px 高度条已被 `.drawer-drag-grip` 整条浅灰背景占满，角标塞进去必然被压住、几乎看不见；本约定即在解此问题
- **标题栏让位**：角标启用时（`corner.enabled`），DrawerShell 根 div 加 `has-drawer-corner-grip` 类，`.has-drawer-corner-grip > .panel-title-bar` 把 `padding-left` 撑到 26px（原 10px + 14px 角标区 + 2px 间距），`◆`/标题不再挤在角标上
- 方向语义与两个独立拖拽条一致：向左 = 面板变宽，向上 = 抽屉变高；宽度钳制走 `clampFileManagerWidth`（`utils/layout.ts`，[240, innerWidth/2]），与 Layout 竖向拖拽条共用同一真源
- 拖拽中**直改 `fileManagerEl` 的 DOM 宽度**（元素由 Layout 挂载时注册进 `appStore`），松手才 `setFileManagerWidth` + 写 localStorage：角标与竖向条分处不同组件树，逐帧更新 store 会让整棵布局（含终端/聊天）重渲染
- 拖拽期间置 `appStore.isResizing`，让面板宽度关掉 `transition`（否则补间滞后于指针）
- 移动端不渲染：走 `MobileLayout` 没有可拖的面板宽度（竖向拖拽条同样不渲染），判定见 `useDrawerCornerResize` 的 `enabled`

**已有案例**：FileDrawer（文件查看/编辑）、GitDrawer（diff/commit 查看）

## 抽屉文件编辑器内搜索 (in-editor-search convention)

**适用场景**：CodeMirror 编辑器（`FileEditor.tsx`）内查找文本。浏览器内置
查找（Ctrl/Cmd+F）在 CM 的 contenteditable 上体验残缺：整页搜索、不认折行、
焦点会跑到终端里去。本项目用自建面板替代，**不引入 `@codemirror/search`**
（新外部依赖须维护者拍板；所需能力约 200 行可控代码，且主题里
`.cm-searchMatch` / `.cm-searchMatch-selected` 两档配色早已备好可直接复用）。

**契约**（实现见 `FileEditor.tsx` + `fileSearch.ts` + `FileDrawer.tsx` 顶栏按钮）：

- **开合状态受控在抽屉层**：`FileDrawer` 持 `searchOpen`，顶栏搜索按钮
  （`editorVisible` 时才渲染）与 `FileEditor` 的 `searchOpen` /
  `onSearchOpenChange` 对接；查询串、大小写/正则开关、当前匹配下标自持在
  `FileEditor`（卸载即重置）。编辑器不可见时（切 markdown/html 预览、图片、
  加载中、出错、换文件）必须收起——否则再切回来是对着新挂载的编辑器弹空面板。
- **Ctrl/Cmd+F 在编辑器容器的捕获阶段拦截**（`addEventListener('keydown', …,
  true)`）：焦点在编辑器或面板输入框里都能拦到；`preventDefault` 必须调，
  否则浏览器查找条照样弹出。已开着时聚焦并全选输入框，不切换成关闭。
- **匹配计算是纯函数**（`fileSearch.ts`）：正则必须带 `g`（否则 exec 死循环）、
  零长匹配手动前移 `lastIndex`、非法正则返回 `invalid` 而非抛错、匹配数
  `MAX_SEARCH_MATCHES`（10000）截断（§P1 装饰集合无界增长）。
- **装饰经 StateField + StateEffect 灌入**：匹配区间在 React 侧算好，
  `Decoration.mark({ class: 'cm-searchMatch' })` 整体替换；文档变更（打字）
  经 updateListener 自增 `docVersion` 触发重算。滚动定位在「匹配导航与查询
  参数变化」时做：查询参数变化（查询逐键收窄）会清掉 `scrolledIndexRef`
  强制重定位，视口跟随收窄后的首个匹配——与浏览器内置查找同行为
  （2026-10-16 前守卫会误拦，搜到结果视口不跳）；仅文档编辑触发的重算不重置，
  不抢用户在编辑器里的光标。定位同时把编辑器选区同步到匹配区间
  （Esc 退出搜索后光标即站在目标上）。
- **面板是浮层**：`.pixel-float`（§6.1）+ `.fm-editor-search-*`（index.css），
  覆盖在编辑器右上角；工具栏按钮 `onMouseDown` preventDefault 不抢输入框焦点
  （Tab 仍可达）。Enter / Shift+Enter / ↓ / ↑ 翻匹配，Esc 收起并聚焦回编辑器
  （编辑器侧 keymap 同步一份，焦点在编辑器里时也能关）；输入法组合态
  （`isComposing`）的按键不拦截，归 IME 消费（候选词确认/选择不被导航打断）。
- **只覆盖源码/编辑态**：markdown / html 预览是 DOM 文本，浏览器自带查找
  照常可用，不重复造轮子。

**已有案例**：FileDrawer 顶栏搜索按钮 + FileEditor 搜索面板（2026-10-09）。

**收益**：编辑器内查找有匹配计数、正则、大小写开关；不引新依赖。

**代价**：匹配重算挂在 React effect 上，超大文件首次查询有一次全文档扫描
（`indexOf` / 正则，MB 级文件毫秒档）；无替换（replace）能力。

## 应用级键盘快捷键 (global-shortcuts convention)

**适用场景**：作用于整个应用的组合键（切会话、开关侧栏/右面板、帮助浮层）。
**不适用**：面板内快捷键（聊天 Shift+Tab、编辑器 Ctrl+F），它们绑在各自容器上。

**契约**（实现见 `frontend/src/hooks/useGlobalShortcuts.ts`，在 `Layout` 挂载一次）：

- **输入面一律让位**：`isInputSurface()` 判定 → `input` / `textarea` /
  `select` / `contenteditable` / `.xterm` 内不接管任何全局键。`.xterm` 是硬性
  要求而非保守：Ctrl+B 是 tmux 的 prefix、Alt+方向在 readline 里有语义，
  抢走会直接破坏终端输入。新增快捷键前先确认它不会与 tmux / readline 的
  常用键冲突。`repeat` 与 `isComposing` 在入口一并忽略（长按不连续 toggle）。
- **会话顺序单一真源**：`utils/sessionNav.ts` 的
  `orderedSessionIds(projects, worktrees, sessions)` 供 Alt+↑/↓、移动端状态栏
  滑动共用。顺序**按 worktree 分组**（与 `ProjectCard` → `sessionsForWorktree`
  同源，主 worktree 的孤儿会话追加在末尾），不能用手写
  `projects.flatMap(sessions)` ——多 worktree 项目下会跳过视觉相邻行。
- **事件里读 `useAppStore.getState()`**，不在 effect 依赖里铺 projects /
  sessions —— 监听器只注册一次，避免每次会话列表变化都重挂。
- **帮助浮层「?」**：状态在 `Layout` 本地（`shortcutsHelpOpen`），再通过
  `helpOpen` 传回 hook；`?` 只在没有其它 `Modal`（`.fixed.inset-0.z-50`）时
  打开，避免一次 Esc 连关两层。键位清单在 `components/ShortcutsHelp/data.ts`，
  新增快捷键要同步改 data.ts + hook + 两份 locale，否则「?」清单会骗人。
- **平台差异**（不要当成「各平台都一样」）：macOS 的 Cmd+反引号 被系统
  「循环窗口」占用，通常到不了页面；AZERTY 的反引号是 AltGr 组合
  （`e.altKey` 会提前返回）；Firefox 的 Ctrl+B 是书签侧栏，靠
  `preventDefault` 才能拦住。代码已用物理键码 `Backquote` 或 `e.key`
  等于反引号字符 做布局兜底，其余差异在帮助浮层与文档中如实呈现。

**已有案例**：U13（2026-12-13）。

## 外部 HTML 沙箱预览 (sandboxed-html-preview convention)

**适用场景**：渲染**不受信的外部 HTML**（agent 写进工作区的文件、用户上传的
页面）——典型如 agent 生成对比页/报告，用户在远程开发机上无法本地打开。

**契约**（实现见 `frontend/src/components/FileManager/HtmlPreview.tsx` +
`filePreviewShared.ts` 的 `rewriteHtmlForPreview`）：

- **iframe srcdoc + `sandbox="allow-scripts"`，永不给 `allow-same-origin`**。
  内容因此运行在 opaque origin：读不到 OmniTerm 的 localStorage（含 token）、
  cookie、父页 DOM，也发不出同源 XHR/fetch。给 `allow-scripts` 是因为页面
  自身脚本是渲染语义的一部分；`allow-forms` / `allow-popups` /
  `allow-top-navigation` 一律不给。
- **不做「新标签页打开」入口**：顶层导航没有 opaque origin 保护，页面脚本
  将获得与应用同源的完整权限（这是本约定最容易被「加个便利按钮」破坏的一条）。
- **相对引用必须改写**：srcdoc 没有自己的 base URL，`./app.css` 会打到
  OmniTerm 路由上 404。`rewriteHtmlForPreview` 用 DOMParser 把
  `src`/`href` 的相对值解析成绝对文件路径，换成 `/api/v1/files/download`
  的 **inline 模式** URL（`inline=true`：真实 MIME、无 attachment——
  附件模式下浏览器按 MIME 拒载样式表与脚本），判据与 markdown 内嵌图片
  同一保守集合（外链/协议相对/锚点/绝对路径/`..` 一律不碰）；`<base>`
  一律剥掉。
- **渲染容量上限**：`MAX_HTML_PREVIEW_BYTES`（2 MiB，字节维度——压缩产物
  可单行无限长，§P1），超限在抽屉顶栏提示并退回源码视图。
- **出入都在 FileDrawer**：view 模式渲染 / edit 模式源码 / SSE 去抖刷新，
  与 markdown 预览同一套 mode 语义，不为 HTML 单开状态机。

**已有案例**：FileDrawer 的 `.html`/`.htm` 预览分支（2026-10-06，远程开发
「agent 生成的 html 打不开」缺口）。

## 数据/渲染分离 (data.ts convention)

**适用场景**：组件需要渲染一份**纯静态或低频变更**的展示数据
（命令表、配置模板、术语对照表、快捷键清单等），且后续 Agent 或
开发者可能频繁增删条目。

**约定**：

- 数据放在同目录下的 `data.ts`，导出**类型化常量**
  （如 `export const SECTIONS: CheatsheetSection[]`）
- 数据条目中**可读部分**用 i18n key 引用
  （`titleKey` / `labelKey` / `hintKey`），ASCII 字面量
  （如 tmux 快捷键本身）直接放数据里
- 组件文件只负责 `useTranslation()` 渲染，**不内联数据**
- `data.ts` 顶部 JSDoc 写明「加/改数据改本文件 + 两个
  `frontend/src/locales/{en,zh}/translation.json`」

**已有案例**：

- `frontend/src/components/TmuxCheatsheet/data.ts` — tmux 速查命令表
  （拆自 `TmuxCheatsheet.tsx`，4 个 sections / 17 个 items）

**收益**：

- Agent 改命令不用动 `.tsx`，零 React 上下文
- TS 类型校验（`titleKey: string` 等）保证结构合法
- 后续如需按模式切换（例：tmux vs modern keybinding），
  在 data.ts 加第二份常量 + 组件里 `SECTIONS_MAP[mode]` 即可

**代价**：

- i18n key 写错不会编译失败，UI 上会显示原始 key 兜底
  （build-time i18n key 校验是未来工作）
- `cmd` 字符串目前是英文硬编码；如需本地化按键需额外搬进 i18n

## 动作注册表 (action-registry convention)

**适用场景**：消息/卡片上的一组**动作**需要被多套触发形态共用——桌面 hover
动作条、移动长按菜单、未来可能的键盘菜单等。动作数 ≥3 且有两套以上触发时
**必须**用注册表，否则每加一个动作都要在每套触发 × 每条渲染分支下各写一遍。

**约定**（实现见 `frontend/src/components/Chat/messageActions.ts` +
`MessageActionBar.tsx`，计划 `docs/dev/plans/archive/2026-08-11-chat-bubble-actions.md`）：

- 注册表是模块级常量数组 `MessageAction[]`，字段：`id` / `Icon` / `labelKey` /
  `visible(ctx)` / `run(ctx)`。**动作唯一真源在此**，新增动作只改这一个文件
- `ctx: MessageActionContext` 携带 `message` / `isLastAssistant` / `handlers` /
  `agentName`。`handlers` 是**稳定引用**的聚合对象（外部回调 useCallback +
  内部状态入口 useCallback，整体 useMemo），保证 memo 组件的浅比较不失效
- `MessageActionBar` 只做两件事：按 `visible` 过滤渲染 + 把 `run` 绑定到按钮；
  桌面 hover 动作条（`.chat-msg-actions`）与移动长按菜单共用同一数组
- **visible 边界**必须在此处一次性写全（system 无动作 / undelivered 不编辑 /
  streaming 不复制 / assistant 无 text 块不可复制引用 / editing 态整体隐藏 /
  inputDisabled 时编辑与重新生成隐藏），迁移或加动作时逐条对照
- `Icon` 类型用 `ReactElement`（React 19 已移除全局 `JSX` 命名空间），图标
  一律取自 `components/FileManager/icons.tsx` 线性图标库（ui-style-guide §13）

**已有案例**：

- `frontend/src/components/Chat/messageActions.ts` — ACP 聊天气泡动作
  （copy / quote / edit / regenerate / copyMarkdown）

**收益**：新增同类动作 = 一行数据 + 一个 locale key；两套触发零改动。
**代价**：`visible` 的边界条件集中后，迁移旧内联动作时若漏掉一条会回归
（注册表文件的 JSDoc 已列边界清单，验收测试覆盖 memo 契约不被破坏）。

## 导出类工具的两级载体 (export-tool convention)

**适用场景**：同一份「结构化内容 → 文本」的转换要同时服务**剪贴板**与**文件下载**
两种载体——载体不同，图片策略、截断口径、体积上限的要求就不同，但**序列化规则
必须只有一份**（两套规则必然漂移，工程准则 7①）。

**约定**（实现见 `frontend/src/utils/messageMarkdown.ts` +
`sessionMarkdown.ts` + `sessionExport.ts`，计划
`docs/dev/plans/archive/2026-10-21-acp-session-markdown-export.md`）：

- **序列化只有一个真源** `messageToMarkdown(message, options)`：会话级导出
  逐条调用它拼装，**不新造「会话级序列化器」**——两条载体的输出格式因此逐字
  一致（导出的文件与复制到剪贴板的内容长得一样）
- **载体差异用参数表达，不用两套代码**：
  - 图片渲染策略 `images`：`'omit'`（默认——剪贴板不内联 base64，否则一次复制
    几 MB 会让粘贴方卡死）/ `'inline'` / `'placeholder'`，或按「序号 + 内联
    字节数」逐图决策的解析器（会话级导出用它按剩余预算决定内联还是降级）
  - 工具内容截断行数 `maxToolLines`（默认 40）
- **会话级必须独立取数**：导出走 `utils/sessionExport.ts::fetchAllMessages`
  循环 `?before=<cursor>` 拉全量，**不复用 `chatStore` 已加载的页**——那只有
  首屏 + 用户上拉加载过的页，复用它会导出一份「看起来完整、其实缺了前半段」
  的文件（静默失真比不导出更糟）
- **体积预算必须双轴**（条数 + 字节）且**触顶显式标注省略量**：条数与字节是
  两个独立增长轴，只限一个等于没限；静默截断会让用户以为导出的是完整会话。
  字节口径用 UTF-8（`utils/textBytes.ts`），不是 `String.length`（后者是
  UTF-16 code unit，中文会低估一半）
- **拉取阶段另设原始载荷预算**（渲染上限之外的第二道闸）：原始载荷通常远大于
  渲染结果（工具输出在导出件里只留 N 行），不设它则长会话会把浏览器内存吃满。
  触顶即停并标记「更早的历史未包含」——头部与 toast 都要说，**不静默产出
  残缺文件**
- **导出件头部写明口径**：导出时刻、图片只有缩略图（原图不落库）、thinking 不
  导出、工具输出截断行数、被省略的量。导出件会脱离 OmniTerm 独立流通，缺了
  这几行用户会在几周后把「缺图」「缺思考」当成 bug
- **文件下载用 Blob + object URL**，且 `URL.revokeObjectURL` 必须调用（否则
  blob 驻留内存）——但**延后一拍**再释放：同步释放会打断刚触发的下载
- **文案分语言，但序列化规则不分**：序列化器（纯函数）不依赖 react-i18next，
  文案经 `markers` / `labels` 参数注入，界面语言版本由
  `utils/markdownI18n.ts` 依 i18n key 构造——**导出件用到的 key 只有那一处**。
  两种载体（会话级导出 + 消息级复制）**一起本地化**，只改其一会让两条路径
  分叉。默认参数仍是中文（纯函数模块可脱离组件复用与单测）

**已有案例**：

- `frontend/src/utils/messageMarkdown.ts` — 消息级「复制为 Markdown」
  （`components/Chat/messageActions.ts` 注册表里的 `copyMarkdown` 动作）
- `frontend/src/utils/sessionMarkdown.ts` + `sessionExport.ts` + `hooks/useSessionExport.ts`
  — 会话级「导出为 Markdown」（入口：**侧栏会话右键/长按菜单**，仅 ACP 会话显示）

**收益**：新增导出载体（复制到剪贴板 / 下载文件 / 未来的分享入口）= 加一个
调用点，格式自动与既有一致；图片与截断口径只有一处可调。
**代价**：会话级导出多一层「独立取数 + 双预算 + 头部说明」的样板
（`sessionExport.ts` 与 `sessionMarkdown.ts`）；载体差异全靠参数表达，参数语义
要读注释才懂。

## 复制到剪贴板 (clipboard convention)

**适用场景**：任何「点一下就把文本复制走并给用户反馈」的入口（会话 ID、路径、SHA、
消息正文、代码块、终端选区……）。

**约定**（唯一真源：`frontend/src/utils/clipboard.ts`）：

- **带反馈的入口一律用 `copyWithToast(text, 成功文案, 失败文案)`**，文案由调用方
  `t(...)` 传入（本层不引 i18n）。`copyText` 只留给需要自行分支的场合。
  别再手写 `ok ? 'success' : 'error'`——这份判断曾散落 6 处，其中 1 处失败分支
  误用了成功文案（复制失败却提示「文本已复制」）。
- **失败必须提示，不得静默**：非安全上下文（裸 http / 局域网 IP）只能走
  `execCommand` 兜底，失败是真实会发生的；静默会让用户以为已复制。
- **文案正确性靠两个 locale、不靠组件测试**：组件测试通常把 i18n mock 成
  `k => k`，只能验 key；新增入口必须同时加成功与失败两个 key，且两者文案不同。

## 会话行上下文菜单与批量选择态 (context-menu convention)

**适用场景**：列表行的动作菜单需要同时服务桌面（右键）与移动端（长按），
且菜单里存在「进入多选模式」这类必须提升到列表容器的一级动作。
（纯 hover 动作条不适用——那是 `MessageActionBar` 的形态。）

**约定**（实现见 `frontend/src/components/Sidebar/SessionContextMenu.tsx` /
`SessionRow.tsx` / `BatchActionBar.tsx` / `BatchSessionDialog.tsx`，计划
`docs/dev/plans/archive/2026-09-10-sidebar-session-context-menu.md`）：

- **触发归一**：行组件（`SessionRow`）同时绑定 `onContextMenu`（`preventDefault`）
  与 `useLongPress`（`disabled: !isMobile || selectionMode`），两者共用同一菜单组件；
  长按回调带 `hapticTap()`。
- **长按后补发 click 必须抑制**：浏览器在 touchend 后向 touchstart 目标补发一次
  click，带 onClick 的行会因此误触发（ChatMessage 的长按先例没有 onClick，未覆盖
  此坑）。用时间戳抑制（`Date.now() - longPressAtRef < 700`），不要用布尔标志——
  未补发的分支会把下一次正常点击吞掉。**记的必须是「长按触发时刻」而不是
  touchstart 时刻**：按住超过抑制窗口再松手很常见，从 touchstart 起算会漏判。
  - 第二实例 `FileManager`（文件表行）因 `react-hooks/purity` 判 `Date.now()` 为
    渲染期副作用，改用事件时间戳换算触发时刻：`touchstart.timeStamp + longPressMs`
    （`useLongPress` 的定时器自 touchstart 起算），与后续 click 的 `timeStamp`
    同一时间轴。`click` 与 `dblclick` 都要过这道闸。
  - 文件表的长按还必须与 `useFileDrag` 的**触摸长按起拖（300ms）互斥**：
    `useLongPress({ disabled: isFileDragActive })` + 回调里再判一次，否则按在文件
    图标上会「拖拽预览 + 菜单」同屏，松手可能把文件拖进目录。
  - 菜单条目闭包持有打开时的路径：列表刷新（SSE / 手动）后要 `setRowMenu(null)`；
    行内编辑进行中不弹菜单（菜单的「重命名」会重入编辑态）。
- **菜单状态提升到列表容器**（Sidebar），菜单是**单实例 portal**（`.pixel-float` +
  全屏遮罩 + Esc + 视口 clamp）；行组件只上报 `(session, point)`。理由：菜单里的
  一级动作（进入批量选择并预选当前行）要改容器级状态，行内状态表达不了。
- **视口 clamp 的唯一真源**是 `frontend/src/components/Common/contextMenuGeometry.ts`
  （`clampMenuPosition` 纯函数 + `MENU_MIN_WIDTH` / `MENU_ITEM_HEIGHT` / `MENU_PADDING` / `MENU_VIEWPORT_MARGIN`）。
  菜单项数按 `items.length` 动态估算（加/删项零改动）；但**改条目尺寸**（ui-style-guide
  §6.3）必须同步 `MENU_ITEM_HEIGHT`，否则贴底的菜单会被裁切。测试直接断言纯函数
  （jsdom 无布局，读 DOM 尺寸恒为 0，断言只能验算法）。
- **选择模式语义切换**：`selectionMode` 为 true 时行点击从「激活」改为「切换勾选」，
  行首渲染 checkbox（复用 `.fm-checkbox`），行内 action 按钮**条件不渲染**
  （`.row-action` 在 `pointer: coarse` 下恒显，不能靠 opacity 隐藏）。
- **memo 契约**：行组件 `memo` + 父级回调 `useCallback` 稳定 + 选中态传**每行布尔值**
  （`isSelected`）而非整个 `Set`——Set 换引用会让所有行失效，布尔值只让变化的行重渲染。
- **批量执行**：确认弹窗复用 `ConfirmDialog`（`pre-line` 多行文案承载跳过项提醒，
  另起一行）；串行 `for` 执行、单条失败继续（错误 toast 归 api client），结束统一
  刷新 + 汇总 toast + 退出选择模式；执行期间 `onClose` 守卫为 no-op 防误关。

**已有案例**：Sidebar 会话行 —— 菜单「批量操作 / 重命名 / 复制会话 ID」（ACP 会话另有
「导出为 Markdown」），批量归档·释放进程·删除。「复制会话 ID」不论运行时类型都有
（`sessions.id` 是宿主机落库主键，tmux/pty/acp 共用同一列语义）。

**收益**：新增行级动作 = 菜单加一项，两套触发（右键 / 长按）零改动。
**代价**：状态提升 + memo 契约要求回调稳定；新增回调忘了 `useCallback` 会静默
拖慢列表（每勾选一次全列表重渲染）。

## 锚定确认气泡 (popover-confirm convention)

**适用场景**：**单条目标**的行内二次确认，需要保留列表上下文、不该用全屏遮罩打断
（当前：侧栏会话删除，含活跃行与「已归档」区块）。批量删除、项目级联删除等
多目标 / 大动作仍用 `ConfirmDialog`（需要承载跳过说明与汇总语义）。

**契约**（实现见 `frontend/src/components/Common/PopoverConfirm.tsx` +
`utils/popover.ts` 的 `PopoverAnchor`，视觉规格见 ui-style-guide §6.3.1）：

- **锚点 = 视口矩形快照 + 触发元素的滚动容器**：触发按钮在 `onClick` 里调用
  `popoverAnchor(e.currentTarget)`；`PopoverAnchor.rect` 只用于定位（列表轮询
  重渲染可能替换按钮节点，气泡不持有触发元素的 DOM 引用），
  `PopoverAnchor.scrollRoot` 是按钮当时最近的滚动祖先，仅用于把滚动关闭限定
  在该列表内——**后台聊天/终端自动滚动不得关闭气泡**。
- **开合状态由调用方持有**（`open` + `anchor`），组件只负责浮层与交互：
  `createPortal` 到 `document.body`、`.pixel-float`、宽度 320（视口不足时按
  8px 边距收缩）。垂直优先放在按钮下方，放不下翻到上方；水平右对齐按钮并
  clamp 在视口内。内容超高时 `maxHeight` + `OverlayScroll`（滚动条统一约定）。
- **关闭语义**：外部 `mousedown`、`Escape`、`scrollRoot` 滚动（气泡内部滚动
  除外）、窗口 resize。锚点矩形内的按下视为触发按钮本身（不先关后开）；
  点击另一行的删除按钮则会先关旧气泡再开新的。
- **焦点**：打开时聚焦气泡容器（可 Tab 到取消/确认，避免误按 Enter 直接删除）；
  关闭时若原焦点元素仍挂载则归还。`role="alertdialog"` + 标题/正文 id 关联。
- **复选框语义与 Modal 版共用**：类型与勾选状态在
  `hooks/useConfirmCheckbox.ts`，渲染在 `Common/ConfirmCheckbox.tsx`——
  「记住上次选择」只由 `defaultChecked` 驱动、禁用态恒未勾选等细节不得在
  两处各写一份。
- **业务语义不变**：确认后立即关气泡、请求转后台；ACP agent 侧删除仍是
  两段式（`pending` → 补发端点），结果由 toast 如实上报（见
  `DeleteConfirmDialog` 与计划 2026-10-04 E-10/E-11）。

**已有案例**：Sidebar 单条会话删除（`SessionRow` 行内删除按钮 +
`ArchivedSessionsSection` 删除按钮，2026-10-25）。

**收益**：单条动作不再打断侧栏浏览；无遮罩、无全屏居中，触点和上下文都保持在原行。
**代价**：需要传递锚点快照并处理视口翻转/滚动关闭；不能承载多目标汇总说明
（这类需求应继续走 Modal）。

---

## 列表拖拽排序 (drag-reorder convention)

**适用场景**：侧栏/列表的卡片或行需要用户拖拽换序，且顺序要跨刷新持久化
（当前案例：项目卡片；后端真相源是 `projects.position`，见 backend.md
「Projects 表」）。**鼠标与触摸必须同一套代码路径**——HTML5 DnD
（`draggable` + `dataTransfer`）在触摸设备上完全不派发，会出现「桌面能拖、
移动端点不动」的分裂。

**契约**（实现见 `frontend/src/components/Sidebar/Sidebar.tsx` 的拖拽段 +
`ProjectCard.tsx` 头部接线 + `utils/projectReorder.ts` +
`utils/edgeAutoScroll.ts` + `index.css` `.sidebar-project-lifted` /
`.sidebar-project-drop-line`）：

- **起拖不占手柄位，鼠标立即、触摸长按**：起拖区是卡片头部（收起态整卡
  即头部、展开态是标题条——收起/展开都可拖），**不做独立拖拽手柄**（常驻
  视觉噪音，且要在「点击展开」「按住拖动」之间再加一层命中区分）。
  **鼠标/笔**：按下后移动超 4px 立即起拖——长按反而反直觉。
  **触摸**：长按 500ms 起拖（与终端 paste 菜单 / 会话行菜单同范式）——
  手指一滑浏览器就滚列表，立即起拖会和滚动抢手势，长按是移动端排序的
  通行解法。达成即 `hapticTap()` + 卡片拽起特效作为反馈。
- **卡片跟随指针**：起拖时把源卡片克隆成**跟随浮层**（挂到侧栏根节点、不随
  列表滚动；`data-drag-ghost` 标记），每拍 pointermove 把
  `translate(dx, dy) scale(1.02)` **直写到浮层行内 style**——pointermove 是
  高频事件，每拍走 React 重渲染会让整棵侧栏（含全部会话行）跟着抖（同聊天
  元信息读数直写 DOM、抽屉拖拽直改宽度的手法）。源卡片留在列表里但
  `visibility: hidden`（保留布局几何与插入点判定，松手落位不跳动）。
  **不要在源卡片上 translate**：transform 溢出会计入滚动容器的 scrollable
  overflow——`scrollHeight` 越拖越大，边缘自动滚动会一路滚进空白、滚动条
  拇指随拖拽缩水。浮层脱离滚动内容后，滚动列表（滚轮/滚动条）不需要按
  `scrollTop` 补偿就天然不脱钩。React 只管理 lifted class 与插入线（目标
  变化才动）；**React 不管浮层 transform，松手/取消/卸载必须手动清空并移除
  浮层、恢复源卡可见性**。因此 `.sidebar-project-lifted` 的 transition
  **不含 transform**——跟随必须零延迟，补间会让卡片落后于指针。
- **边缘自动滚动**：拖拽激活期间跑 rAF 循环，指针进入列表上/下 48px 触发带
  时每帧滚动 10px（到达真实边界即停），每帧只滚动不做其他 DOM 操作；滚动
  后重算插入点。判定收敛在 `utils/edgeAutoScroll.ts`（FileManager 拖拽共用，
  那里是 40px/8px），不要在组件里再写一份。滚动（手动或自动）不派发
  pointermove，另用 document 捕获阶段监听 `scroll` 重算插入点。
- **指针事件统一路径**：头部 `pointerdown`（过滤 `button` 与头部动作
  button——按住 worktree/rename/delete 不起拖，否则卡片被拽起、按钮点击
  被拖拽语义吃掉）→ window 级 `pointermove`/`pointerup`/
  `pointercancel` 推进/收尾。**不用 `setPointerCapture`**：触摸指针的隐式
  capture 会把 move 的 `e.target` 钉在按下处，跨卡判定必须改用
  `document.elementFromPoint`（能力探测 + jsdom 无布局时回退 `e.target`，
  测试可直接朝卡片派发事件）。
- **等待窗内的移动 = 取消**（触摸 >10px / 鼠标未到 4px 阈值）：那是滚动或
  普通点击拖动，不进拽起态。`pointercancel`（触摸滚动接管）同样收尾。
- **状态分两份**：渲染态 `useState`（拽起源 + 插入点，驱动拽起特效与指示
  线），事件态 `useRef`（window 处理器直读，避开陈旧闭包）+ `dragSourceRef`
  （隐藏的源卡）/ `dragGhostRef`（跟随浮层）两个 DOM 引用。同一个目标重复
  move 不 `setState`（指针移动是高频率事件）。长按计时器句柄驻事件态，
  松手/取消/竞态（`projDragRef.current !== st`）三重防线防松手后引爆。
- **插入点 = 目标卡中点判定**：`clientY < rect.top + rect.height/2` 插前，
  否则插后；指示线是两卡之间 2px accent 硬线（负 margin 落在卡片 gap 里，
  拖拽中不引起布局跳动），`pointer-events: none` 不抢命中。
- **拽起视觉即「in hand」语义**：`.sidebar-project-lifted` = 上浮 3px +
  硬投影 3px→6px + accent 描边 + z-index 抬升（起拖时手动加在浮层上；
  React 同时给源卡片挂同名 class，但源卡已隐藏）；浮层的
  `pointer-events: none` 是**命中判定前提**（elementFromPoint 必须穿透它
  命中下方卡片），不是装饰。视觉规格见 ui-style-guide §7.7。
- **顺序计算是纯函数**（`utils/projectReorder.ts` 的 `computeProjectReorder`）：
  本地重排、落盘载荷（全量 id 列表）、失败回滚共用一次计算结果，渲染序与
  持久序不可能漂移；目标消失/拖回原位返回原序，调用方按 no-op 处理。
- **落盘 = 单个批量端点**（`PUT /projects/order`，单事务重写 position），
  不是每卡一次 PATCH——半应用的重排比不重排更糟。乐观更新，失败回滚 +
  error toast。请求体带**全量** id：服务端校验集合一致（未知/重复/缺项
  400 且不写库），前端不需要推导差量。
- **补发 click 只在真拖拽后抑制**：浏览器把 down/up 的最近公共祖先作为
  click 目标——拖拽中松手落回原卡片头部会误触展开切换，此时记时间戳抑制
  （`Date.now() - pressAt < 700`，同 SessionRow 长按抑制手法；勿用布尔标志，
  会吞掉下一次正常点击）。**原地按下松手 / 触摸长按原样松手不记时间戳**：
  没拽到别的卡就不是拖拽，随后的 click 必须照常展开卡片（pointerdown 已
  preventDefault，Chromium/WebKit 仍会派发 click——冒烟实测）。

**已有案例**：Sidebar 项目卡片拖拽排序（2026-10-11）。

**收益**：鼠标/触摸同一路径；无常驻手柄噪音；顺序纯函数可单测到边界；
半应用重排被端点契约排除。
**代价**：window 级监听 + 能力探测比 HTML5 DnD 代码多；elementFromPoint
依赖布局环境（jsdom 测试需 stub `getBoundingClientRect`）；触摸端起拖有
500ms 习得成本（与滚动消歧的必要代价，移动端排序通行解法）。

---

## 跨组件指针拖拽投放区 (pointer drop-target convention)

**适用场景**：把某个组件的行/图标拖到另一个组件的投放区执行非移动动作
（当前案例：FileManager 文件图标 → ACP ChatInput 插入 `@工作区相对路径`）。
仍然**禁用 HTML5 DnD**（触摸设备不派发），沿用 `useFileDrag` 的 Pointer Events。

**契约**：
- 投放区用 `data-at-mention-drop="true"` 标记（仅可用态渲染）；`useFileDrag` 在 pointerup
  时用 `document.elementsFromPoint` 扫描 mention 目标，命中则调用 `onDropAtMention(paths)`
  并跳过 `data-drop-path` 移动逻辑；未命中才走原移动分支。
- 发送方负责类型过滤与通道写入：FileManager 用完整 `files` 数组（非虚拟窗口）把绝对路径
  映射为 `path_type`，仅保留 `File`/`SymlinkFile`，目录/未知路径跳过并 toast；随后调用
  `chatStore.requestMention(sessionId, absPaths)`。
- 接收方用**原子** `consumeMention(sessionId)` 消费（匹配才取出并清空，返回 paths）——不要用
  「订阅 → 读值 → 清空」三步式，StrictMode effect 双跑会重复插入。
- 路径在接收方归一：绝对路径 → 以 `sessions.workspace_path` 为基准的相对路径
  （`utils/path.ts::relativeToWorkspace`）；工作区外、含空白/`@`、目录一律拒绝（后端 `@`
  解析失败只留 debug 日志，前端不能静默放行）。前端按后端 `MAX_AT_REFERENCES=8` 截断。
- 插入点用最后折叠光标（blur 前保存）；从未聚焦过则追加到草稿末尾；光标处有活跃 `@token`
  时替换 token（`utils/atReference.ts::insertAtReferences`）。
- 拖拽激活后松手要安装一次性 capture `click` 抑制（~350ms）：触摸浏览器会在落点合成 click，
  可能误触投放区里的按钮（如 Send）。
- 视觉：`body.fm-dragging` 期间投放区 `:hover` 显示 2px dashed `--accent` + 淡蓝 tint +
  `cursor: copy`，radius 0（与 `.fm-drag-over` 同一语言，见 ui-style-guide §7.7.1）。

**已有案例**：FileManager → ACP ChatInput @ 引用（2026-10-20）。

**收益**：鼠标/触摸同一路径；不暴露/猜测 OS 文件路径；拒绝项有 toast，不会产生「插入了但
后端没读到」的假成功。
**代价**：跨组件依赖 zustand 通道与 DOM 标记；移动端 Files/Chat 分 pane，仅桌面/平板可用
（键盘等价入口是既有 `@` 补全）。

---

## 大列表虚拟滚动 (virtualized-table convention)

**适用场景**：条目数可能上千的表格/列表。阈值以下全量渲染；超过阈值只渲染
可视区 + overscan，上下用 spacer 行撑住原生滚动高度。

**契约**（实现见 `frontend/src/components/FileManager/fileListWindow.ts` +
`FileManager.tsx`）：
- **窗口计算是纯函数**：`computeFileListWindow(count, scrollTop, viewportHeight)`
  返回 `start/end/topPad/bottomPad`。不变式
  `topPad + (end-start)×rowHeight + bottomPad === count×rowHeight`，须有单测
  （含滚动到底、越界、视口未测出三态）。
- **行高固定且单一真源**：`FM_ROW_HEIGHT` 与 CSS 实际行高同步（当前 24px，
  由动作图标高度决定）。虚拟化列表内不要放会改变行高的内容；spacer 行设
  `padding:0; border:0; line-height:0`，hover 样式须排除 spacer。
- **阈值以下保持全量 DOM**：行内编辑、拖拽、既有测试断言都按全量行工作；
  不为小目录引入窗口化，避免无收益的行为变化。
- **选择/拖拽/全选基于完整数据数组**，不是渲染切片；窗口只影响 DOM。
- **滚动容器必须是真实滚动元素**：FileManager 是内层 `.fm-table-scroll`
  （外层 `.fm-table-wrap` 仅 `overflow:hidden`）；窗口测量、scroll 监听与
  拖拽 autoScroll 都绑它，勿绑外层。
- **目录导航回顶**；SSE 刷新同一目录不重置滚动位置。
- **截断与窗口化正交**：后端默认返回前 N 条并带 `total`/`truncated`；前端在表格
  上方显示「前 N / 共 M 项」+ 显式「加载全部」（`all=true`），**禁止静默截断**。
  「加载全部」是用户选择：排序 / SSE 刷新应保持，目录导航与 source 切换重置。

**已有案例**：FileManager 文件表格（2026-10-20，阈值 200 行）。

**收益**：DOM 行数从 O(条目数) 降为 O(可视行数)，原生滚动条与 sticky 表头/
操作列行为不变。
**代价**：行高成为契约；滚动/选择/拖拽耦合点需回归（尤其 auto-scroll 与
行内编辑跨窗口卸载）。

---

## 搜索结果态 (search-results convention)

**适用场景**：文件管理器/列表的递归搜索。结果是一份快照，不是实时目录视图。

**契约**（实现见 `FileManager.tsx` + `fs::search_files`）：
- **路径以 `rel_path` 为真源**：搜索结果完整路径 = 搜索根 + `rel_path`；
  点击/拖拽/删除/复制都必须用它，禁止 `cwd + name`（同名嵌套文件会打开错路径）。
- **显示相对目录**：文件名旁弱化显示父目录，同名结果可区分。
- **有界**：最多 100 条结果 + 100k 扫描预算；响应带 `truncated`，UI 明示
  「仅显示前 100 条」，禁止静默截断。
- **状态可见**：顶部横幅显示查询/命中数 + 清除入口；无结果用专门文案。
- **搜索态是独立视图**：表头排序走本地排序（结果 ≤100），不重新请求目录；
  SSE 文件事件不覆盖搜索结果；清除/导航/写操作后回到目录列表。
- **查询语义**：不含 `/` 匹配文件名；含 `/` 匹配相对路径（如 `src/api`）。

**已有案例**：FileManager 搜索（2026-10-20）。

**收益**：同名结果可区分、操作路径正确；搜索态不会被后台刷新悄悄替换。
**代价**：搜索结果多一份前端排序逻辑（`fileListSort.ts`），与后端排序语义需保持
一致（目录优先 + 名称 tiebreak）。

---

## Sidebar 底部按钮弹出面板 (sidebar-popup convention)

**适用场景**：Sidebar 底部状态栏新增按钮 → 点击弹出 fixed 面板。
需要移动端/桌面端两套定位、视口边界保护、Esc/外部点击关闭。
**简单弹出（单 section、内容自适应高度）用此契约；多分类 + 固定尺寸
的游戏风格面板用下面「状态栏游戏风格面板模板」**。

**契约**：

- 触发按钮加 `data-toggle="<name>"` 属性，供 Popup 用 `document.querySelector` 定位
- Popup 文件命名 `<Feature>Popup.tsx`，内部组件为 `<Feature>`（纯内容，不关心弹出逻辑）
- Store 里一对 toggle：`settingsOpen` / `tmuxCheatsheetOpen`，互斥（开 A 关 B）
- 定位逻辑：统一走 `useAnchorPopup` hook（`frontend/src/hooks/useAnchorPopup.ts`）
  - Desktop: popup `bottom` 吸按钮上方 (`bottom: vh - rect.top + GAP`)；可选
    `topAnchorSelector: '.logo-title-bar'` 让 maxHeight 贴合 logo 底，避
    免向上溢出
  - Mobile: 全宽 bottom sheet，`bottom` 锚定在 `MobileNav + SidebarBottomBar` 之上，
    `height: calc(100dvh - mobileTotal)` 限制高度
- **滚动**：外层 popup 统一 `overflow: hidden`（让 `.panel-title-bar` 钉在顶部），
  滚动交给内层 `<OverlayScroll>`（`components/Common/OverlayScroll.tsx`）
- 移动端定位常量统一在 `frontend/src/components/constants/popup.ts`：`MOBILE_NAV_HEIGHT`、`SIDEBAR_BOTTOM_BAR_HEIGHT`、`MOBILE_STATUS_BAR_RESERVE`、`GAP`
- **关闭**：`mousedown` 外部点击 + `Escape` 键（hook 自动处理），`onMouseDown` `stopPropagation` 阻止冒泡到关闭逻辑
- 边框效果（`borderRadius` / `boxShadow` / `animation`）都在外层 div inline style
- **顶部标题**：用 `.panel-title-bar` 类（自动获得木纹背景 + VT323 字 +
  3px letter-spacing），文案走 i18n（`t('<feature>.title')`）
- **滚动条**：见上方「可滚动区域统一 OverlayScroll」全局约定（面板内容区用填满型 `flex: 1` 模式）

**已有案例**：

- `frontend/src/components/Settings/SettingsPopup.tsx` + `Settings.tsx` — 设置面板（游戏风格 tab 菜单，详细见下节）
- `frontend/src/components/TmuxCheatsheet/TmuxCheatsheetPopup.tsx` + `TmuxCheatsheet.tsx` — tmux 快捷键速查（简单单 section 版本）
- `frontend/src/components/Sidebar/AgentHistoryPopup.tsx` + `AgentHistory.tsx` — 「Agent 历史」面板（`session/list` 枚举 agent 侧会话）。与 TmuxCheatsheet 同为简单单 section 版本，两点差异值得借鉴：① 内容是**异步加载**（后端每次临时拉起一个 agent 进程），故 loading / 错误 / 空态 / 截断提示四态齐备，且「自动拉一次」用 `autoLoadedKeyRef` 按 `agent × cwd` 钉住，不靠 `rows === null` 判空（那会让手动刷新失败后自动重试又放行一次、覆盖已有错误展示）；② 弹窗内 agent 选择器切换即重新拉取（换 agent = 换数据源），store toggle 与另两个面板三向互斥。
- `frontend/src/components/Sidebar/UpdateBadge.tsx` — 版本升级面板；`useAnchorPopup` **free 模式**首个使用者（不传 `topAnchorSelector`，触发按钮在顶栏、上方空间不足自动向下弹）；open 状态为组件本地 `useState`，不进 appStore；一键升级后的自重启确认按 `/api/v1/health` 的 `version` 字段比对目标版本（非捕捉断连，行为详述见 `docs/architecture/backend.md` /system/update）

**复制清单**（新增一个简单 sidebar 弹出面板时）：

| 文件 | 做什么 |
|------|--------|
| `frontend/src/components/<Feature>/<Feature>.tsx` | 纯内容组件，用 `useTranslation()` 渲染 |
| `frontend/src/components/<Feature>/<Feature>Popup.tsx` | 照搬 `TmuxCheatsheetPopup` 骨架：调 `useAnchorPopup`（含 `topAnchorSelector: '.logo-title-bar'`）、`display: flex; flexDirection: column; overflow: hidden`、内层用 `<OverlayScroll style={{ flex: 1, minHeight: 0 }}>` 包 `<Feature />`、顶部加 `.panel-title-bar` |
| `frontend/src/index.css` | 一般无需改动——滚动条由 `<OverlayScroll>` 统一提供（可选：给内容容器加布局类名如 `.settings-content`） |
| `frontend/src/stores/appStore.ts` | 加 `xxxOpen: false` + `toggleXxx()`（互斥逻辑照抄 `toggleSettings`） |
| `frontend/src/components/Layout/Layout.tsx` | 按钮加 `data-toggle="xxx"`，Desktop + Mobile 双路径条件渲染 `<XxxPopup />` |
| `frontend/src/locales/{en,zh}/translation.json` | 加 `<feature>.title` 等 i18n key |

---

## 在 memo 组件内触发全局动作 (getState-action convention)

**适用场景**：深埋在 `memo` 组件树里的小控件需要触发一个全局状态变更
（聊天消息里的可点击文件路径、工具卡片里的操作按钮等），而它所在的
子树依赖 memo 跳过流式重渲染。

**反模式**：从顶层用 props 往下透传 `onXxx` 回调。这会新增一个
`useCallback` 及其依赖数组，任何一次依赖漂移都让整棵子树的 memo 失效。
`ChatView.tsx` 顶部注释记录过这个坑（「使依赖它们的 useCallback 引用漂移、
ChatMessageView memo 失效」），流式渲染期表现为每帧全量重渲染历史消息。

**约定**：

- 叶子组件**不接收回调 props、不订阅 store**，在事件处理函数里用
  `useAppStore.getState()` / `useChatStore.getState()` 一次性读取所需的
  state 与 action（`useAcpChat.ts` 的帧派发已是同一手法）
- 效果：父组件 props 签名不变 → memo 契约零触碰；无新增订阅 →
  渲染期零成本，开销全部推到用户点击之后
- **仅限「读一次就用」的事件路径**。需要随 state 变化重渲染的地方
  必须正常用 selector 订阅——`getState()` 不会触发更新

**复合动作放 store**：若该动作要改多个 state 切片（例：打开抽屉同时要
保证面板 open + 非 collapsed + 切到 files tab），在 store 里做成一个
原子 action，用单次 `set()` 批量提交，让订阅者最多重渲染一次。参考
`activateSession` / `switchWorkspace` / `revealPathInFileManager`
（`frontend/src/stores/appStore.ts`）。散在调用方逐个 set 会导致级联重渲染，
且逻辑在每个入口重复一遍。

**已有案例**：

- `frontend/src/components/Chat/FileLocationLink.tsx` — ACP 工具调用
  `locations` 里的文件路径变可点击，点击调
  `revealReportedPath`（`frontend/src/utils/reportedPath.ts`）→
  `revealPathInFileManager`：**目录**导航 FileManager 列表（`mode:'manual'`
  + `manualPath`），**文件**在抽屉里只读打开。路径来自协议权威值
  （`extractLocations`），相对路径由 `toAbsolutePath`
  （`frontend/src/utils/path.ts`）以 session 的 `workspace_path` 为基准
  归一——agent 子进程 cwd 就是该路径。目录/文件判定用启发式
  `looksLikeDirectory`，只在这里一处（与聊天气泡行内代码路径共用）；
  换判定规则只改 `reportedPath.ts` 这一个调用点

---

## 提问导航 (prompt-nav convention)

**适用场景**：聊天/消息流需要在消息区边缘提供「按条跳转」的导航（当前案例：
ACP 聊天的用户提问）。同一份数据要同时服务桌面完整栏与移动端 mini 把手时，
**数据层必须共用**，只在渲染层分叉。

**契约**（实现见 `components/Chat/usePromptNav.ts` +
`ChatPromptRail.tsx` + `ChatPromptHandle.tsx` + `utils/promptNavMode.ts`，
计划 `docs/dev/plans/2026-12-14-chat-prompt-nav.md`）：

- **三态互斥优先于布尔开关**：形态是 `rail | card | off` 的联合类型，
  单一真源在 `utils/promptNavMode.ts`；旧布尔键只做一次性迁移。新增形态 =
  联合类型 + 选项数组 + 两份 locale，不在组件里散落 if/else。
- **数据层共用**：过滤 `role==='user' && !undelivered`、预览单行化、50 条上限、
  active 判定、滚动/ResizeObserver 监听只在 `usePromptNav` 一份；桌面栏与移动端
  列表只消费 `items / activeId / hiddenCount / measure`。
- **上限必须显式**：只列最近 `MAX_PROMPT_NAV_ITEMS = 50` 条，返回 `hiddenCount`；
  桌面栏头 `+N`、移动端列表底部写明「更早请用搜索」——静默截断会让用户以为
  导航覆盖了完整会话（§P1）。
- **active = 视线位置**：消息区顶部往下 35% 处最后一条用户消息；没有则第一条。
  滚动/内容变化走 rAF 节流，只在 id 变化时 setState，避免流式期间逐帧重渲染。
- **跳转复用既有高亮通道**：顶部对齐目标气泡 + `flashMessage`，不新造高亮状态。
- **桌面预留槽 / 移动端覆盖是两种刻意取舍**：桌面 `paddingRight` 让出 44px，
  栏体绝对定位在预留带内不压气泡；移动端 18px 短把手不预留宽度、轻微压住气泡
  右缘，点按展开 248px 列表；两种形态的宽度/偏移都从组件常量导出，ChatView
  的 content padding、回底按钮、搜索条让位必须同步。
- **预览/列表是浮层**：桌面预览 `.pixel-float` 向左溢出；移动端列表绝对定位在
  消息区右缘，遮罩只盖消息区 + document `mousedown` 兜底输入区外点击；Esc 关闭。

**已有案例**：ACP 聊天提问导航（2026-12-14，桌面书签栏 / 移动端 S2 把手 + 列表）。

**收益**：新增形态只改数据层/枚举；桌面与移动端的行为（过滤、上限、active、
跳转、高亮）不会漂移。
**代价**：桌面预留 44px 会压缩消息列；移动端把手视觉上压住气泡右缘约 8px（`::before` 命中区实际覆盖约 16px）；
书签只覆盖已加载窗口，更早历史仍需搜索。

---

## 状态栏游戏风格面板模板 (Game-style Status Bar Panel Template)

**适用场景**：状态栏新增按钮，弹出**复杂面板**——多 section、多分类、
需要 tab 分组、固定尺寸、pixel-game 风格。**简单弹出走上面契约即可**。

**参考实现**：`frontend/src/components/Settings/`（项目内目前最完整的游戏风格面板）
新加面板**以这个为模板复制**。简化版（无 tab）可参考 `TmuxCheatsheet`。

> **视觉规格不在这里**——尺寸 token、颜色、active 态等都见
> [`docs/visual-design/ui-style-guide.md`](../visual-design/ui-style-guide.md) §12。
> 本节只管代码结构。

### 布局标准

```
┌─[ ◆ <TITLE> ]─────────────────┐
│┌────────┬──────────────────┐  │
││ TAB 1  │ <section>        │  │ ← 162px 固定 tab 列
││▌ TAB 2 │ <section>        │  │
││ TAB 3  │ <section>        │  │ ← flex:1 滚动内容区
││        │ ...              │  │
│└────────┴──────────────────┘  │
└────────────────────────────────┘
```

**完整尺寸与 token 见 ui-style-guide §12**，本节仅列出与代码结构直接相关的部分：

- 顶部标题栏：`.panel-title-bar`（必填），文案 i18n。HTML 结构：
  ```tsx
  <div className="panel-title-bar">
    <span>◆</span>
    <span>{t('<feature>.title')}</span>
  </div>
  ```
- 桌面宽度（`min(max(25vw, 480px), 视口-2×GAP)`，见 `settingsPopupGeometry.ts`）需要在 `useAnchorPopup` 同步传像素值给 `width`
  参数做水平 clamp（不能只改 CSS——见“注意事项”）
- 移动尺寸：bottom sheet 全宽，高度 `calc(100dvh - mobileTotal)`
- 结构：popup 统一 `display: flex; flexDirection: column; overflow: hidden`，
  滚动交给有 `overflow-y: auto` 的内容容器

### Tab 菜单结构（以 Settings 为例）

视觉见 ui-style-guide §12。本节只管**结构**与**逻辑**：

- 左固定列用 `.settings-tabs`，每个 tab 是 `<button>` 加 `.settings-tab` 类，
  active 态加 `.active` 修饰
- mobile-only tab 标 `mobileOnly: true` 在分类配置中，桌面自动过滤

```tsx
const CATEGORIES: Category[] = [
  // groups 的每个子数组 = 一张卡片（语义分组），同组内的 section 同卡
  { id: 'appearance', labelKey: '...', groups: [[ThemeSection], [UiZoomSection, FontSizeSection]] },
  { id: 'mobile',     labelKey: '...', groups: [[...]], mobileOnly: true },
]

function <Feature>() {
  const isMobile = useAppStore(s => s.isMobile)
  const [activeId, setActiveId] = useState<CategoryId>('appearance')
  const visible = CATEGORIES.filter(c => !c.mobileOnly || isMobile)
  const active = visible.find(c => c.id === activeId) ?? visible[0]
  return (
    <div className="settings-layout">
      <nav className="settings-tabs">...tabs...</nav>
      <div className="settings-content">
        {active.groups.map((group, i) => (
          <div className="settings-card" key={i}>
            {group.map((S, j) => <S key={j} />)}
          </div>
        ))}
      </div>
    </div>
  )
}
```

### 注意事项

- **CSS 宽度与 hook 宽度必须同步**：popup 的视觉宽度受 `max(25vw, 480px)`
  下限约束，但 `480 本地 px` 在高缩放下会变成 `480×zoom` 视觉 px，必须再夹到
  `视口宽 - 2×GAP`。两处口径写在 `Settings/settingsPopupGeometry.ts`
  （`desktopPopupWidth` 给 hook、`desktopPopupWidthCss` 给 style），并加
  `resize` 监听同步更新；否则按钮靠右时会溢出右边界、或高缩放下超视口。
  `zoomRatio` 必须在依赖数组里。模板：
  ```tsx
  const [w, setW] = useState(() => desktopPopupWidth(window.innerWidth, zoomRatio))
  useEffect(() => {
    const onResize = () => setW(desktopPopupWidth(window.innerWidth, zoomRatio))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [zoomRatio])
  useAnchorPopup({ ..., width: w })
  ```
- **zoom 容器内的偏移一律除去 zoomRatio**：`useAnchorPopup` 返回的
  `left/top/bottom/maxHeight` 都是 `getBoundingClientRect` 的视觉 px，写进
  `zoom` 元素时必须 `/ zoomRatio`（宽度是本地长度，不除）。移动端分支不要再
  用 `width: isMobile ? undefined` 覆盖分支内的 `calc(100vw / zoom)`——
  `undefined` 会让弹窗按内容撑开、在 390 视口溢出。

### Section 拆分原则

**每个 section 是独立 sub-component**（`ThemeSection` / `FontSizeSection` / …），
主组件只负责 tab 状态和 layout。这样：

- 每个 section 独立 `useAppStore` 切片订阅，toggle 只重渲对应 section
- 添加新 section 不动其他 section
- 公共 UI（如开关按钮组）抽为 `ToggleRow` 复用，消除复制代码
- **每个 section 的根节点是 `<section>`，卡片边界由 `CATEGORIES[].groups` 决定**：
  同组内的 section 渲染进同一张悬浮卡片（`.settings-card` 包裹层），
  视觉规格见 [ui-style-guide §12](../visual-design/ui-style-guide.md#12-status-bar-popup--尺寸与视觉规格)。
  **分组按语义定，不按 section 数量**——同类设置（如 UI 缩放 + 终端字号 + 聊天字号）
  并成一卡，避免「一 section 一卡」在大 tab 里铺出卡海。section 自身不感知分组，
  因此并组不新增 i18n key、不改 section 结构；拆组同理，只动 `groups`。
  嵌套在卡片内部的 section（如 `AuthSection` 里的 `ToggleRow`）不受影响。

```tsx
function ToggleRow({ labelKey, hintKey, value, onToggle }: ToggleRowProps) {
  const { t } = useTranslation()
  return (
    <section className="space-y-2">
      <SectionTitle>{t(labelKey)}</SectionTitle>
      <button onClick={onToggle} style={{ ... }}>...</button>
      <p>{t(hintKey)}</p>
    </section>
  )
}
```

### Sidebar modal 子组件契约

**每个 modal 独立文件、自持表单/提交状态**，主组件只做列表渲染与状态提升——与上节
Section 拆分原则同构（2026-08-03 `Sidebar.tsx` 拆分确立，实施计划见
`docs/dev/plans/archive/2026-08-03-sidebar-component-split.md`）：

- 每个 modal 独立文件，自持表单字段 / `submitting` / 错误态；同一时刻仅一个弹窗可见可提交，各自持有后并发语义不变
- `target: T | null`（null = 关闭）或 `open: boolean` prop 作开关，主组件只持有「打开哪一个」，不复述弹窗内部状态
- 数据刷新经回调 prop（`reloadProjects` / `reloadWorktrees` / `reloadSessions` 等）回流主组件，弹窗私有状态不进 store
- store 直读仅限既有全局切片（`useAppStore` / `useChatStore`），不为弹窗新增切片

已有案例（本次拆分 13 文件 + E4 追加 1 hook）：`sidebarModalStyles.ts`（弹窗共享样式）、
`RowActionButtons.tsx`（行按钮，含 `SidebarBottomButton`）、`RenameDialog.tsx`、
`DeleteConfirmDialog.tsx`、`DeleteWorktreeDialog.tsx`、`ReleaseConfirmDialog.tsx`、
`RepairPathDialog.tsx`、`CreateSessionModal.tsx`、`CreateProjectModal.tsx`、
`CreateWorktreeModal.tsx`、`ExternalSessionsSection.tsx`、`ProjectCard.tsx`、
`hooks/useDirBrowser.ts`（目录浏览重复逻辑收敛），以及 E4 外移的
`useAgentAttentionPolling.ts`（agent_state 轮询 + attention 检测）。

> `DeleteConfirmDialog` 是「同一 target、两种载体」的例外：单条会话分支渲染
> 锚定气泡（`PopoverConfirm`），项目分支仍是 Modal；`submitting`、两种删除
> 的业务清理与 toast 仍集中在该组件，不因载体不同分叉。

> **RepairPathDialog 契约**：`RepairTarget = { project; workspace?: Workspace | null; oldPath }`。
> 两种触发入口共用同一弹窗——(1) 点击 worktree 时 `handleWorkspaceClick` 检测 `wt.path` 失效（
> `workspace` 携带被激活的 worktree）；(2) 项目路径失效时点击项目行 ⚠ 修复按钮（`workspace: null`，
> 纯项目级修复，提交后不激活 workspace，仅激活 project）。`path_valid` 由后端 `GET /projects`
> 实时计算返回，项目列表在挂载/切回页面/手动刷新时重新加载。

### i18n 约定

| 元素 | 风格 | 原因 |
|------|------|------|
| Tab 标签 | 英文 UPPERCASE（en/zh 一致） | 像素字体在中文下退化，详见 [ui-style-guide §12](../visual-design/ui-style-guide.md#12-status-bar-popup--尺寸与视觉规格) |
| 选项标签 | 正常翻译 | `settings.theme: "Theme" / "主题"` |
| 开关状态 | `settings.on` / `settings.off` | 复用 key，避免每处写死 "ON" |
| Hint 文本 | 正常翻译，key 后缀 `Hint` | 与选项 key 配对 |
| 标题 | `t('<feature>.title')` | 走 i18n，便于将来调文案 |

### 复制清单（新增一个状态栏游戏风格面板时）

| 文件 | 做什么 |
|------|--------|
| `frontend/src/components/<Feature>/<Feature>.tsx` | 主组件 + sub-components；用 `.settings-layout` flex 容器、tab + content 布局；引入 `CATEGORIES` 配置；用 `ToggleRow` 等公共组件复用开关 UI |
| `frontend/src/components/<Feature>/<Feature>Popup.tsx` | 照搬 `SettingsPopup`：`useAnchorPopup`（`topAnchorSelector: '.logo-title-bar'`、动态 `width`）；固定 `min(560px, 60vh)` × `min(max(25vw, 480px), 视口-2×GAP)` 桌面 + mobile bottom sheet；`display: flex; flexDirection: column; overflow: hidden`；顶部 `.panel-title-bar`；内层用 `<OverlayScroll style={{ flex: 1, minHeight: 0 }}>` |
| `frontend/src/index.css` | 复用 `.settings-layout` / `.settings-tabs` / `.settings-tab` / `.settings-content` 等已有类（仅 Tab 文本颜色差异可加 modifier）；滚动条由 `<OverlayScroll>` 统一提供 |
| `frontend/src/stores/appStore.ts` | 加 `xxxOpen: false` + `toggleXxx()`，与现有 toggle 互斥 |
| `frontend/src/components/Layout/Layout.tsx` | 按钮加 `data-toggle="xxx"`，Desktop + Mobile 双路径条件渲染 `<XxxPopup />` |
| `frontend/src/locales/{en,zh}/translation.json` | i18n key：标题 + tab 标签（英文 UPPERCASE） + section title + hint + `settings.on`/`settings.off`（复用） |

### 验证清单

- [ ] `pnpm build` 无 type error
- [ ] `pnpm lint` 无新增问题
- [ ] 视觉规格匹配 [ui-style-guide §12](../visual-design/ui-style-guide.md#12-status-bar-popup--尺寸与视觉规格)（尺寸、Tab 态、滚动条、标题栏铺顶）
- [ ] 桌面端水平 clamp 正确（按钮靠右时 popup 右边不出视口）
- [ ] 极短视口下高度被 `maxHeight` 裁，**不溢出 logo 顶部**
- [ ] 移动端 bottom sheet 全宽，MobileKeyBar 之上
- [ ] i18n 完整：标题 / tab / section / hint / on-off 全部走 t()
- [ ] 没引入新依赖、没硬编码颜色（用 CSS 变量）

## 图片大图浮层 (image-lightbox convention)

**适用场景**：抽屉图片预览点击缩略图后的居中放大视图（`FilePreview` →
`ImageLightbox`）。**下一个人要加「点击看大图」时不要另造一个**，接同一个组件。

**为什么用库而不是手搓**（三条都是实测/源码级理由，不是口味问题）：

1. **portal**：库默认 `createPortal(document.body)`。移动端 300% 宽 strip 带
   `transform`/`will-change`，`position: fixed` 会以 strip 而非视口为基准，
   自建浮层必然踩坑（同款坑见 `Modal.tsx` 的 portal 注释）。
2. **wheel 必须原生非 passive**：React 把 `onWheel` 注册成 passive，
   `e.preventDefault()` 无效，滚轮会连带滚动下层抽屉；库用原生监听 + 自己夹紧。
3. **a11y 与交互**：`role="dialog" aria-modal`、Esc、焦点还原、指针锚点缩放、
   拖拽平移、双击、pinch 全在库里。

**约定**：

- 缩放档位、`maxZoomPixelRatio` 与滚轮步进（`wheelZoomDistanceFactor`）常量只在
  `filePreviewShared.ts`（`LIGHTBOX_MIN_ZOOM` / `LIGHTBOX_MAX_ZOOM` /
  `LIGHTBOX_MAX_PIXEL_RATIO` / `LIGHTBOX_WHEEL_ZOOM_FACTOR`），
  组件里不写字面量。**图片 slide 的上限由 pixelRatio × 自然像素 / 适配尺寸
  决定，`zoom.maxZoom` 只对非图片 slide 生效**——库默认 pixelRatio=1 会让
  64px 图标的上限算成 1×（滚轮毫无反应），故显式取 4。
- 视觉只用 CSS 变量覆盖（`index.css` 的 `.fm-lightbox` / `.fm-lightbox__btn`），
  **不改库的 styles.css**；工具栏按钮全部自绘（关闭走 `render.buttonClose`，
  复位走 `toolbar.buttons` 的 ReactNode 槽位），与像素硬角一致。复位按钮读
  `zoom={{ ref }}` 暴露的 `changeZoom(1)`，并用 `on.zoom` 驱动禁用态（已在
  fit 时无可复位，按钮置灰而不是隐藏，避免工具栏位置跳动）。
- **按需加载**：`ImageLightbox` 由 `FilePreview` 用 `React.lazy` 引入，库与其
  CSS 进独立 chunk，不进首屏。
- 抽屉缩略图必须包在**确定尺寸**的按钮里（`.fm-preview-image-btn` 的
  `width/height: 100%`）：img 的 `max-height: 100%` 在不定高父盒上按 `none`
  处理，高图会撑出抽屉。

**单测边界**：jsdom 没有布局，缩放/平移无法假验证——测试只守接线
（`FilePreview.lightbox.test.tsx`：缩略图与浮层同一 URL、点击真的打开、✕/Esc
真的关闭）。缩放行为靠真实浏览器手验（Playwright 实测：192px 图标 fit→`scale(4)`，
3828px 截图封顶按 native×4，滚轮不滚动下层抽屉）。

## 表格行内动作的零宽 sticky 悬浮（row-actions overlay）

**适用场景**：表格每行有一组动作图标，但常驻一列会挤掉正文列；而「hover 才显示」
又不肯让出列宽，于是不 hover 时整列空白。文件表（`FileManager`）是首个实例。

**约定**：

- **桌面 / 触屏二选一，判据只有一处**：`useHoverCapable()`
  （`(hover: hover) and (pointer: fine)`）同时决定 `.fm-actions-overlay` 类与列宽
  算式的 `actionsW`（桌面 0 / 触屏 `FM_COL.actions`）。**禁止**再用 `@media` 各判
  一次——两处判据漂移会让「算式按 132 预算、渲染按 0 布局」错位。
- **零宽 sticky 单元格**：桌面把该列 `<col>` 宽度设为 0、单元格 `width:0; min-width:0;
  padding:0; overflow:visible`，保留 `position: sticky; right: 0`——不占布局宽度，
  但横向滚动时仍钉在可视区右缘（X17 的「sticky 操作列兜住操作性」不丢）。图标组
  `position: absolute; right: 0; top: 50%` 浮在行右缘，`tr:hover` /
  `tr:focus-within` 显形。
- **行高不变式必须同步**：图标组脱离文档流后行高不再由 24px 图标撑起，而虚拟滚动
  的 spacer 按 `FM_ROW_HEIGHT`（`fileListWindow.ts`）算——必须显式锁行高
  （`.fm-actions-overlay tbody tr { height: 24px }`），否则大目录会错位 / 露白。
  改任一处都要同步另一处（index.css 行高注释 ↔ `FM_ROW_HEIGHT`）。
- **触屏保持常驻列**：触屏没有 hover，悬浮等于不可达；文件行也没有长按菜单可兜底
  （只有单击选中、双击进目录）。混合设备按主指针判定。
- **悬浮底色跟行走**：hover 行是 `--accent-10`、选中行是 `--accent-14`（都半透明），
  悬浮块用 `color-mix(in srgb, var(--accent) N%, var(--bg-base))` 换成等价不透明色，
  否则既盖不住被遮住的列，又会在行上形成异色补丁。触屏 sticky 操作列在选中行上同理
  要不透明（否则横向溢出时相邻列会从底下透出来）。
- **入口必须是 `<button>`**：键盘可聚焦，`tr:focus-within` 才真的有意义；不可用入口
  用 `span` + `role="img"` + `aria-label`（span 上的 `aria-label` 需要 role 才被读屏
  采纳）。
