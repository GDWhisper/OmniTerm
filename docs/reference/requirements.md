# 需求清单

> 此文档仅在人工明确要求时更新，记录产品功能需求和待办事项。

**优先级说明：**
- 🔴 **高** — 近期重点实现
- 🟡 **中** — 正常排期
- 🔵 **低** — 锦上添花，不着急
- ⚪ **未明确** — 待讨论

---

## 文件管理器工具栏 🟡

- [ ] **「在当前目录打开终端」替换「回到终端当前目录」** — 文件管理器现有终端按钮行为是「回到终端当前目录」，拟改为「在文件管理器当前目录打开终端」（新功能）。
  - 原「回到终端当前目录」功能下沉为一个独立按钮，改用 home 图标承载。
  - 两个按钮职责需明确区分，避免语义混淆。

## 快捷键设置 🟡

- [ ] **插件化快捷键模式** — 通过 tmux 插件生态（如 tmux-sensible, tmux-pain-control 等）实现快捷键定制，OmniTerm 提供 UI 开关和插件管理，不重复造轮子。底层拦截代码已就绪（appStore.keybindingMode + useTerminal handler），等插件系统就绪后激活。

## 改动记录 ⚪

- [ ] **新增改动记录栏** — 在界面中新增一个「改动记录」面板，记录本次会话中改动过的文件和新增的文件，按时间倒序排列，支持点击文件名直接打开文件预览。
  - 💡 **打开文件的基础设施已就绪**（2026-08-10；2026-10-06 更名为 `revealPathInFileManager`）：`revealPathInFileManager`（`frontend/src/stores/appStore.ts`，经单一入口 `utils/reportedPath.ts` 的 `revealReportedPath`）与 `FileLocationLink`（`frontend/src/components/Chat/FileLocationLink.tsx`）已实现「给一个路径 → 目录则导航 FM 列表 / 文件则在抽屉打开并保证抽屉可见」，本需求实现时直接复用，不要另写一套。
  - 数据来源可复用 ACP 工具调用的 `locations` / diff `path`（见下方 ACP 会话章节 A1）。

## Sidebar 便条 🔵

- [ ] **收起 Sidebar 后显示快捷便条** — 当 Sidebar 收起时，为每个项目、工作区、会话生成小便条（图标/缩略图），方便用户一键展开对应内容。
  - ⚠️ 待打磨：交互形式、视觉样式、信息密度需要进一步设计

## 通知功能 ⚪

- [x] **任务状态通知（浏览器通道，2026-10-21）** — agent 回合结束（done）/ 出错（error）/ 需要审批（decision）三类事件走浏览器桌面通知（`Notification` API），计划见 `docs/dev/plans/archive/2026-10-21-browser-desktop-notification.md`。
  - 通知**只含会话名 + 事件类型**，不含 agent 回复正文（OS 通知在锁屏明文显示）。
  - 开关在 Settings → 通知（localStorage，不落 settings 表——通知权限是浏览器级状态）；能力/权限态如实展示，不可用时写明原因（主部署形态「局域网 IP + 明文 http」不是 secure context，浏览器不提供该能力）。
  - 多标签页去重（BroadcastChannel，先声明者发）。
  - 站内通知（侧栏红点 + 提示音 + tab 标题闪）**不受影响**，两条通道并存。
  - ⚠️ 未覆盖：webhook / 服务端推送（依赖 X11 settings 共享助手）、pty 侧「死循环 / 长时间无输出」判定（需改 feed 热路径）、通知点击跳转。


## ACP 会话 ⚪

- [ ] **todos list 看板功能** — ACP 会话的 todos list 看板功能未成功实现，待评估：放弃该功能，或换用更高级模型处理。（2026-07-24 记录）

- [x] **会话内全文搜索** — ✅ 2026-10-21 完成（计划 `docs/dev/plans/archive/2026-10-21-acp-chat-fulltext-search.md`）
  - 入口：**只有 `Ctrl/Cmd+F`**（聊天面板内没有独立按钮——标题栏图标与像素标题条违和）；绑在 document 冒泡阶段（面板容器收不到「焦点没落在控件上」的事件），文件编辑器在捕获阶段 `stopPropagation` → 它的 Ctrl+F 不受影响。
  - 搜的是**整个会话的消息库**（不是界面上已加载的那几页）；命中未加载的消息 → 自动拉「定位页」把消息窗口整体替换到目标附近 → 滚动 + 气泡闪烁。
  - 后端用 LIKE（不用 FTS5：实测会话量级下 LIKE 扫描已够快，FTS5 会让库涨约 6.7 倍；LIKE 还天然支持中文子串），关键词空格分隔为 AND 语义，`%` `_` 按字面量匹配。
  - 检索有双扫描预算（行数 + 文本字节），**触顶时结果面板明确写明「仅搜索了最近 N 行」**——静默截断会让用户以为搜全了，比搜不到更糟。
  - 只搜对话正文（不搜工具输出与思考块）；跨会话 / 全局搜索仍未做（范围控制，见计划 §2 不纳入范围）。

### 会话中提到的文件一键点开

目标：agent 说「文档已定稿在 xxx.md」时，用户能直接点开查阅，不必去文件树里翻。
方案分三层（成本/收益差异明显），**层 C 已评估为不做**。

- [x] **A1 · 工具调用 `locations` 可点击** — ✅ 2026-08-10 完成（commit `224d12c`）
  - 工具卡片展开后的路径从纯文本变为可点击链接，点击在 FM 抽屉打开，并自动展开右栏 + 切到 FILES 标签（移动端切 files 面板）。
  - 数据取自 ACP `ToolCallLocation`（**协议权威值，非正文猜测**），故不做存在性校验；无效路径/目录/越界由 FileDrawer 展示后端错误。
  - 相对路径以 session 的 `workspace_path` 归一（`toAbsolutePath`）——agent 子进程 OS cwd 就是该路径，见 `src/api/files.rs` 中 ACP session 取 `workspace_path` 作 FM cwd 的注释。
  - 性能：链接组件不接回调 props、不订阅 store，点击时才 `getState()`，`ChatMessageView` 的 memo 契约零触碰（模式见 `docs/architecture/frontend-patterns.md` 的 getState-action convention）。

- [ ] **A2 · `locations` 缺失时用 diff path 兜底** — ⏸ 待实测触发
  - `locations` 是 ACP **可选**字段（§8 多实现兼容性），有实现不提供。届时工具卡片展开后没有可点路径。
  - 兜底数据已在手上：`useAcpChat.ts` 的 `synthUnifiedDiff` 已解析出 diff 的 `path`，只是没存进 block，并入 `locations` 即可（十来行）。
  - **故意暂缓**：在确认手头 agent 到底给不给之前，这是没有需求证明的抽象（AGENTS §7 奥卡姆剃刀）。**触发条件：实测发现工具卡片展开后无路径行。**

- [x] **B · 正文 inline code 里的路径可点击** — ✅ 2026-10-06 完成（含 markdown 链接形态）
  - agent 说「定稿在 \`docs/xxx.md\`」绝大多数用反引号包裹 → 落在 `Markdown.tsx` 的 `code` 渲染器，**不需要碰 remark AST**；markdown 链接形态（`[plan](docs/plan.md)`）由同一组件的 `a` 渲染器一并接管。
  - **落地形态与下方计划不同（有意偏离）**：未做「异步存在性校验」，改为**同步启发式 + 从严判定**（`utils/path.ts` 的 `isLikelyPathString` / `looksLikeDirectory`）。理由：① 存在性校验要为每个候选路径在流式/渲染期发请求，而判定发生在渲染函数内，异步化会牵动 react-markdown 的同步渲染契约；② 误判代价已通过判据收紧压到可接受——末段须有扩展名 / 首段须是已知项目目录 / 绝对路径 / 显式 `./` `../` / 尾斜杠目录，双词斜杠组合（`and/or`、`true/false`、`client/server`）与代码片段（`const x = a/b`）一律不判；③ 误点最坏结果是抽屉里显示后端读取错误（可恢复），而误判成目录会强制关掉用户已打开的抽屉并丢浏览位置，故歧义时按文件处理。
  - **目录路径也能导航**： agent 输出 `` `/home/pax/coding/OmniTerm-dev` `` 这类反引号包裹的目录时，点击在 FM 列表切到该目录（原需求只设想文件，此为用户实测反馈后补的分支）。
  - 打开动作经单一入口 `utils/reportedPath.ts` 的 `revealReportedPath` → `revealPathInFileManager`（`appStore.ts`），与 A1 的 `locations` 入口共用同一份「判目录/文件 + getState」逻辑，不另写一套。
  - 手动回归用例见 `docs/reference/archive/user-testing.md` §22。

- [x] **C · 裸文本路径（无反引号）识别** — ❌ 评估后不做（2026-08-10）
  - 需自定义 remark plugin 改 AST，误判面大（散文里的 `and/or`、版本号、URL 片段），而 A+B 已覆盖约 95% 真实场景。属过度设计。
  - 翻盘条件：实测发现常用 agent 大量输出不带反引号的裸路径，且用户明确反馈够痛。

## Multiplexer 引擎 ⚪

- [x] **rmux 双引擎支持** — ❌ 不做（2026-12-13 用户裁定毙掉）
  - 项目地址：https://github.com/Helvesec/rmux
  - 撤销理由（2026-12-13 裁定）：无需求驱动，而多引擎维护面翻倍——tmux 侧 hook、hook 状态、control-mode / copy-mode 的既有妥协要在 rmux 上重做一遍。tmux 保持唯一 multiplexer 引擎。
  - 原计划「抽引擎 trait / 配置项切换引擎 / rmux 升主引擎、tmux 降 fallback」一并作废；`src/engine/mod.rs` 的 `SessionEngine` trait 与 `EngineRegistry` 是既有的会话引擎抽象（含 acp / pty），**不是为本需求预留**，不随之改动。

## Windows 后台服务支持 ⚪

- [ ] **`--daemonize` / `stop` / `status` Windows 实现** — 目前 `start -d`、`stop`、`status` 在 Windows 上直接报错退出（`bail!` / `exit(1)`），需补齐。
  - **`--daemonize`**：调用 `FreeConsole()` 脱离控制台（一行 API，现有 `windows-sys` 已含 `Win32_System_Console`）
  - **`pid_exists`**：用 `OpenProcess` + `WaitForSingleObject(0)` 替代当前 `return false` stub
  - **`stop`**：用 `OpenProcess(PROCESS_TERMINATE)` → `TerminateProcess` 强杀（等价 Unix `SIGKILL`）；优雅退出需额外 IPC（named event），可后续迭代
  - **优雅退出**：daemonize 后无控制台，`ctrl_c()` 永不触发。如需要 ACP 子进程回收等清理逻辑，需用 named event `"omniterm-shutdown-{pid}"` 做关闭通知
  - 预估改动量 ~50 行，全在 `src/main.rs`，无新增依赖

## 自动断连 / 释放超时可调 ✅（2026-08-05 完成）

- [x] **设置面板调节自动断连/释放超时** — 设置 → 会话新增分钟滑块（值域 1..60）：ACP 空闲回收（默认 5，`GET/PUT /api/v1/settings/acp-idle-recycle` 持久化到后端 settings 表，reaper 运行时热更新）、tmux 失焦断连（默认 10，localStorage `omniterm_blur_disconnect_min`）、tmux 空闲断连（默认 15，`omniterm_idle_disconnect_min`）。
- [x] **权限请求超时三模式可配（2026-09-21）** — 设置 → 会话新增「权限请求超时」：一直等待 / 自动推进（倒计时到点自动代替用户应答，选项优先级 allow_always → allow_once，用户拍板）/ 超时中止（默认，原 30 分钟 cancel + kill），共用时长滑块（秒制 30 秒步进，默认 1800s=30 分钟，额外有「总是」档——自动推进模式下不等待、请求一出现即自动放行；`GET/PUT /api/v1/settings/permission-timeout`，reaper 热更新）。三种模式到点都在聊天落带详情的 system 消息（工具/内容预览/可选项/选中项）。计划见 `docs/dev/plans/archive/2026-09-21-permission-timeout-modes.md`。
- [x] **超时值 ≥30 分钟内存占用提醒** — 长超时会让 tmux/ACP 进程长时间驻留内存，设置面板滑块值 ≥30 分钟时显示警告文案。

## 会话工作时长 ✅（2026-08-30 完成）

- [x] **ACP 会话「实际干了多少活」** — 口径 `work_ms = turn 墙钟 − 等真人审批`，后端在 turn 定稿时增量写 `sessions.work_ms/wait_ms/turn_count/last_turn_at`，消息级写 `chat_messages.duration_ms/wait_ms`。呈现只一个槽位：assistant 回复的 hover 动作栏同行右端「已工作 2分钟42秒」（放不下才另起一行，右缘始终贴合气泡），「等待人工」挂该行 tooltip；侧栏会话行不显示累计时长（曾实现过 badge，按设计决策回退），`sessions` 上的累计列当前无 UI 消费者，作为写时账目留存。设计与偏差见 `docs/dev/plans/archive/2026-08-30-acp-work-time.md`。
- [x] **流式期间实时计时（2026-09-02 追加，翻盘原「不做前端实时跳动」的排除项）** — 同一槽位在 turn 进行中显示「工作中 42秒」，每秒一跳，定稿当场被后端结算值取代。它是本地估算：只渲染、不入库、不参与同步，审批挂起时冻住以贴齐后端口径，文案/色板/tooltip 三处标注估算性质。实现与约束见同一文档 E12。
- [x] **已知边界（非缺陷，登记备查）** — ① 迁移前的历史 turn 无结束时刻记录，时长不可追溯（老行 NULL → 不渲染，不回补）；② agent 侧内部确认门（不发 `session/request_permission`，如 omp propose）后端看不见，那段人的思考时间会计入 `work_ms`。
