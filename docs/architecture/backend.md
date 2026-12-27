# Backend Architecture

Rust (Axum) backend. Source under `src/`.

## Source Tree

```
src/
├── main.rs              # Entry: Axum + clap CLI args, SQLite pool, migrations, embedded static serving
├── embedded.rs           # rust-embed: frontend dist/ compiled into binary
├── acp/
│   ├── mod.rs            # Re-export AcpClient, AcpSupervisor
│   ├── client.rs         # AcpClient: spawn agent subprocess, ACP handshake, session, prompt, cancel, disconnect
│   ├── config_prefs.rs   # 配置偏好持久化：session_config_options + agent_config_preferences 两层 CRUD + 恢复值校验 + 模型锚定（pin）/plan_restore
│   ├── handler.rs        # Session-update broadcast helper (fed by ACP SessionNotification); assigns per-client monotonic seq
│   ├── permission.rs     # PermissionManager: user-prompted approval via WS banner; timeout auto-advance option picking (pick_auto_option) + request summaries
│   ├── supervisor.rs     # AcpSupervisor: HashMap<omniterm_session_id, Arc<AcpClient>> registry
│   ├── turn_accumulator.rs # TurnAccumulator: folds in-progress turn's raw session_update frames → one streaming chat_messages row (debounced writer)
│   ├── chat_persistence.rs # chat_messages CRUD: upsert_streaming_message / finalize_message / list_messages_page (cursor + byte-budget pagination) / sync_messages (row-id-first matching, non-destructive)
│   ├── terminal.rs       # AcpTerminalManager: serve agent terminal/* requests via tokio::process
│   ├── title.rs          # agent 侧会话标题快照：normalize + persist_title（512B 上限/同值跳过）+ backfill_from_list（session/list 批量回填）
├── api/
│   ├── mod.rs            # Route registration, state wiring
│   ├── health.rs         # GET /api/v1/health
│   ├── agent_events.rs   # POST /api/v1/internal/agent-event — pty hook 上报端点（回环 + 会话 token，不走 JWT；见「pty hook 信道」）
│   ├── auth.rs           # POST /api/v1/auth/setup|login|logout|change-password|change-username、GET|POST /api/v1/auth/settings、GET /auth/check
│   ├── targets.rs        # CRUD /api/v1/targets
│   ├── projects.rs       # CRUD /api/v1/projects
│   ├── agents.rs         # CRUD /api/v1/agents (ACP-capable agent process configs)
│   ├── sessions.rs       # CRUD /api/v1/sessions — dispatches on runtime_kind: 'tmux' (TmuxEngine) | 'pty' (PtyEngine, lazy spawn) | 'acp' (spawns AcpClient via supervisor)
│   ├── hooks.rs          # GET /sessions/{id}/hook-status, POST hook-enable|hook-disable
│   ├── settings.rs       # GET/PUT /api/v1/settings/acp-idle-recycle — ACP 空闲回收阈值（分钟，settings 表持久化 + 内存热更新）；GET/PUT /api/v1/settings/permission-timeout — 权限请求超时模式 + 秒（0=「总是」档）；GET/PUT /api/v1/settings/proxy — 端口转发代理开关/端口模式/放行清单（P4）；GET /api/v1/settings/audit-log — 安全审计日志只读入口（受保护；?limit= 收敛，见「安全审计日志（S5）」）；另含 settings 读取/事务写入共享助手
│   ├── ai_commit.rs      # GET/PUT /api/v1/settings/ai-commit + POST /settings/ai-commit/models — AI 提交配置、0600 key 文件、模型列表（OpenAI/Anthropic）
│   ├── audit.rs          # 安全审计日志（S5）：敏感操作的写入收敛点 audit::record + 滚动有界（MAX_AUDIT_ROWS/MAX_AUDIT_DETAIL_BYTES）+ 只读入口 list_recent；表结构见「安全审计日志（S5）」
│   ├── files.rs          # /api/v1/files — list/upload/download/read/write/mkdir/delete/rename/move/copy/search
│   ├── files_watch.rs    # File watcher: SSE endpoint for live directory updates
│   ├── git.rs            # /api/v1/git/* — git panel API, binds repo via resolve_base_from_query (ADR-2)
│   └── tmux_health.rs    # GET /api/v1/tmux/health + POST /api/v1/tmux/rebuild — tmux server 健康快照与内建自愈「重建 tmux server」（受保护；HTTP 契约逐字固定，见「聋 server 健康/自愈/孤儿监控」）
├── auth/mod.rs           # JWT token creation/verification（sub = 用户名，含 token_version 吊销校验）、verify_request（auth 总开关 → 本地免密 → token 三序判定）、require_auth_mw 中间件、normalize_username、登录限流 LoginGuard
├── auth/local_access.rs  # 本地免密判据（D3）：is_local_request 四条件纯函数 + is_loopback_host（与 main.rs::enforce_listen_auth 收敛共用）
├── models/               # SQLx-derived structs: User, Project, Session, Agent
├── native_picker/        # 系统原生目录选择器（新建项目路径）：Windows PowerShell / macOS osascript / Linux zenity|kdialog；单飞锁 + 10 分钟超时 + 有界输出，见「原生目录选择器」
├── proxy/                # 端口转发反向代理：路径前缀 /proxy/{port}/{*path} + 子域名 {port}.{base}（P1 HTTP + P2 WS + P4 运行时策略/审计）
│   ├── mod.rs            # ProxyState（reqwest client + self_port + base_host + policy 快照 + 首访/拒绝登记）、routes、dispatch_proxy（策略/审计/Origin 唯一关卡，HTTP+WS 与两种入口共用）、proxy_host_mw（子域名 Host 路由 → 鉴权 → 归一化 URI → dispatch）、parse_proxy_host、端口白名单、ProxyPolicy、header 重写纯函数 + 单测
│   └── ws.rs             # WS 双向 relay：connect_async 上游 + 四任务双向 + mpsc(64) 有界队列
├── engine/               # 会话引擎抽象层（D9）：SessionEngine trait + EngineRegistry 按 runtime_kind 路由
│   ├── mod.rs            # SessionEngine trait / EngineRegistry / EngineSessionInfo / WatchTarget / WS attach 分发
│   ├── pty_io.rs         # [platform] PTY 写 + 进程清理（引擎公共件）：write_pty, kill_session_process, kill_process_escalating
│   ├── tmux/             # 冻结引擎边界（只修致命 bug 不加功能；P0-1/P0-2/P1-3 按致命 bug 豁免）：tmux 命令门面 / control mode / hook 注入 / pane 枚举 / attach WS
│   │   ├── control_mode.rs # tmux -C 控制连接 ControlModeClient：spawn（PDEATHSIG + 长寿命 spawn 线程边界）/ stop() / Drop + 常驻收割任务 + 登记挂接
│   │   ├── client_registry.rs # tmux -C 客户端登记表（~/.omniterm/<实例>-<pid>.clients，MAX_TRACKED_CLIENTS=256）+ 启动对账杀孤儿（pidfd + 三元组谓词）
│   │   └── engine.rs / mod.rs / terminal_ws.rs / agent_hooks.rs / watch_source.rs # 门面 / pane 枚举 / attach WS / hook 注入 / watch 源
│   └── pty/              # 自管 pty 引擎（Phase 2）：常驻会话 map + 补屏环 + alacritty_terminal VT grid
│       ├── mod.rs        # PtyEngine（SessionEngine 实现）：spawn/读循环/广播订阅/去抖落盘/cwd 采样回写后台任务
│       ├── agent_events.rs # hook 信道状态库（D7）：会话 token 注册表 + 上报 KV（有界）+ watch 门铃 + HookAuthority 新鲜度窗口
│       ├── agent_hooks.rs  # hook 命令模板（tmux 冻结版蓝本）：claude --settings / codex -c 的 curl 上报命令 + augment_agent_command
│       ├── session.rs    # PtySession：openpty + spawn + child 收割句柄
│       ├── ring.rs       # ByteRing：256KB 字节环形缓冲（重连补屏窗口，P1 有界）
│       ├── vt.rs         # VtState：alacritty_terminal Term 封装（feed/capture_visible/render_screen/title/resize/cell_frame 与 viewport 帧编码；应答经 take_responses 排空，由读循环按 attach 门控回写）
│       ├── scrollback.rs # ANSI 历史落盘（D5：0600/tmp+rename/UTF-8 截断/路径逃逸防护）
│       ├── cwd.rs        # [platform] 前台进程 cwd 采样（/proc）
│       └── terminal_ws.rs# pty WS attach：补屏回放 + detach 语义 + cell_frame/viewport_request 读转发循环
├── agent/                # 引擎无关的 agent 检测体系
│   ├── state.rs          # Agent state data model: AgentKind, AgentState, AgentSnapshot
│   ├── detect.rs         # 屏幕规则引擎：TOML manifest 编译 + evaluate(屏幕/标题→状态) + Debounce 防抖（herdr 借鉴）
│   ├── watch.rs          # 全局屏幕检测轮询器（1s tick）：经 EngineRegistry 枚举 watch_targets → capture_screen → evaluate
│   ├── cli.rs            # agent CLI 识别（命令行模式匹配）
│   ├── process.rs        # [platform] Process enumeration: read_process_cmdline, foreground_pid(tpgid), walk_process_tree
│   └── manifests/        # 内置检测规则：claude.toml / codex.toml / qoder.toml（include_str! 编译期内嵌）
├── ai_commit/
│   ├── mod.rs            # AI commit 配置（settings JSON）/ 0600 key 文件 / OpenAI+Anthropic 模型列表
│   └── generate.rs       # staged-diff prompt/容错解析 + 双 provider 一次性生成（无重试/回退）
├── fs/mod.rs             # File ops: sanitize_path, list_dir, read_file, write_file, delete, rename, move, copy, search
├── git/
│   ├── mod.rs            # Git worktree discovery
│   └── repo.rs           # Git panel service: status(porcelain v2)/diff/log/show/branches/stage/unstage/commit/discard/checkout/push/pull/fetch via git CLI subprocess (no git2)
├── health/               # 引擎无关 tmux server 健康模块（P1-1/P1-2，ADR D4 不解冻引擎）：classify 四态分类纯函数 / probe 30s 探针 / heal 内建自愈「重建 tmux server」/ orphan 孤儿堆积监控 / test_support 测试 fixture（仅 cfg(test)）
├── process_identity.rs   # [platform] 进程身份真源：pid/ppid/start_key/argv 四元组 + 防 PID 复用误杀谓词（argv 结构化相等，拒绝子串匹配）+ pidfd kill；消费方 agent_proc / client_registry / main.rs Stop / dev.sh 镜像 / health/*
├── ws/
│   ├── mod.rs            # WS 入口挂载声明 + **CSWSH 校验收敛点**（`enforce_ws_origin` / `origin_matches_host`，见「WS Origin 校验」）
│   ├── origin_guard.rs   # CSWSH 防御：Origin host ↔ Host 一致性判定（纯函数 + 入口级 predicate），三主 WS 入口与 proxy 共用唯一真源
│   ├── cors_policy.rs    # CORS 判据真源：同源/白名单/无 Origin 三规则（复用 origin_matches_host）+ 白名单解析上限，见「CORS 策略」
│   ├── terminal.rs       # 终端 WS 入口：共享协议类型（ClientControl/ServerControl）+ 按 runtime_kind 分发到 engine/*/terminal_ws
│   └── acp.rs            # WebSocket ACP bridge: session_update broadcast ↔ WS, prompt/cancel commands
├── utils/mod.rs          # 空壳死模块（1 字节，全仓零调用；`sanitize_path` 实际在 `fs/mod.rs:54`，不在本目录）——待清理
└── workspaces.rs         # Workspace operations
```

## 会话引擎（SessionEngine 抽象 + 双引擎）

终端会话按 `runtime_kind` 路由到引擎（`engine::EngineRegistry`）：
`'tmux'` → `TmuxEngine`（冻结边界 `src/engine/tmux/`，只修致命 bug）；
`'pty'` → `PtyEngine`（自管常驻会话）；`'acp'` 不经此抽象。引擎之外
的代码（api/、ws/、agent/watch）只经注册表访问会话能力。

**PtyEngine 生命周期**：会话进程由引擎 map 常驻持有；WS 只是视图
（断开 = 解绑订阅，不杀进程）；子进程退出自动注销，下次 attach 重建。
attach = 补屏帧下发（raw 字节尾进 scrollback 并恢复模式态 + `\x1b[H\x1b[2J`
清可见屏 + `render_screen()` 以 VT grid 为真相源带样式整帧重画 + 光标/显隐复位；
256KB 有界）+ broadcast 订阅；attach 内先按本次连接尺寸同步视口，再在单临界区
（锁序 out→vt，与读循环一致）完成「快照 + 渲染 + 订阅」保证不重不漏。
不做重连 resize nudge：grid 整帧重渲染落地后补屏帧已精确，实测 alacritty
shrink→expand 非内容中性（上滚一行混入历史残片），nudge 反而污染真相源；
变尺寸重连由真实 resize 触发内核 SIGWINCH，全量重绘型程序自然重绘
（2026-08-22 实测翻盘）。恢复链路
（D5）：5s 去抖落盘 ANSI 历史（`~/.omniterm/pty-sessions/<key>/history.ansi`，
0600）+ 30s 前台 cwd 采样回写 `sessions.last_cwd`；重建时 spawn 于 last_cwd
并 seed 历史进补屏环与 VT grid（alacritty_terminal）。显式 kill 删历史文件。
seed 是**字节快照**，可以在任意位置截断，回放后必须补齐尾部语义边界——
典型是 shell 打完 PS1 等待输入时会话消亡（后端重启、进程被杀），历史停在
半行 `…$ `（无换行），新 shell 的提示符会接在同一行，重建 N 次就堆 N 个
（`src/engine/pty/mod.rs::seed_line_break`：已以 `\n` 结尾不补，`\r` 结尾补
`\n`，其余补 `\r\n`；补的字节同时进补屏环，raw 模式补屏行为一致）。UTF-8
边界截断是同一类问题的另一面（见 `scrollback.rs` 顶部）。

> **VT 模拟器 = `alacritty_terminal` 0.26（registry 依赖，计划 D8 v5 / Phase 2.5）**：
> 原 `wezterm-term` 为 git 依赖，使 `cargo package` 失败、阻塞 crates.io 发布
> （0.2.14 中止事故），已换 registry 依赖。对外四件套 feed/capture_visible/
> title/resize 语义不变。**应答归属**：pty 会话的 DSR/DA/颜色查询有两个可能
> 应答主体——浏览器 xterm.js（onData 回送）与服务端 VT；读循环 feed 后 drain
> 应答并门控：**有客户端订阅时服务端沉默（浏览器应答），detach 期间服务端
> 应答**（`should_server_respond`，以 `receiver_count()==0` 判据），杜绝双应答。
> 应答缓冲有界（≤64 条且 ≤8KB，超限丢旧 + warn）。**capture 细微差异**：
> 进入 alt-screen 时保留当前光标行（`\x1b[?1049h` 后 capture 首行可能为空，
> wezterm-term/vt100 归位首行）——xterm 语义上更正确，对整屏文本匹配的
> agent 检测无影响。OSC 52 剪贴板在服务端显式关闭（归前端 xterm.js）。
>
> **每个 TCP 连接开 `TCP_NODELAY`（2026-08-28）**：终端是交互式小包流（键盘字节、
> 30fps cell_frame 差分帧、viewport 请求）。开 Nagle 时，紧随一个大帧发出的小帧
> 要等前一个包的 ACK，与对端 Delayed ACK（Linux 默认 40 ms）叠加后，实测 viewport
> 请求→响应的尾延迟 p95 从 5.4 ms 涨到 42 ms、max 50 ms。经 `axum::serve` 的
> `ListenerExt::tap_io` 在 accept 时逐个连接设置（`src/main.rs`）；HTTP 响应同样
> 受益。相关实测见 `docs/dev/plans/archive/2026-08-28-pty-frame-rle.md` §10.2(b)。
>
> **cell_frame 行编码（RLE，2026-08-28，D4 后为唯一格式）**：`rows[]` 每行是 RLE
> runs 数组 —— 行内按 sgr 合并连续字符的扁平数组 `["1;32","text","","more"]`。
> 旧格式 `cells`（逐 cell 对象 `[{"sgr":"1;32","ch":"x","skip":false}, ...]`）已随
> `2026-08-28-pty-frame-rle.md` D4 移除，故**不存在行编码协商**：`hello` 只需
> `{"t":"hello","supports_cell_frame":true}`。
>
> runs 把单帧从 94.4 KB 压到 4.8 KB（19.8×）。编码细节（D1/D2/D5）：三种帧
> （cell/overlay/viewport）共用 `encode_row_static`；宽字符占位 cell 直接跳过、
> 不切 run；cell 的零宽组合字符（音标、emoji 变体选择符）随主字符一起编码，
> 否则 `e`+U+0301 退化成 `e`。详见 `docs/dev/plans/archive/2026-08-28-pty-frame-rle.md`。
>
> **转发循环的 ticker 常驻（2026-08-30）**：`ticker` 在连接建立时创建，raw 模式的
> `select!` 里保留 `_ = ticker.tick() => {}` 空分支作为 **hello 握手的唤醒点** ——
> 否则会话空闲（pty 无输出）时 `select!` 永久挂起，之后到达的 hello 永远不会被
> loop 顶部看到 → 连接静默停在 raw 模式，`viewport_request` 也不再被消费。
>
> **重连必须发全帧（2026-08-30）**：diff 基线在 `VtState`（会话级，多连接共享），
> 而前端 xterm 的画面在断开期间不推进 —— 新连接若从 diff 帧起步会与后端 grid
> 行对齐错位。故 attach 到既有会话（`attach.reconnected`）时先
> `invalidate_diff()`，代价仅是同会话其他连接多发一帧全帧。
>
> **历史视口窗口（方案 C Phase 1，2026-08-28）**：cell_frame 模式下前端 xterm
> scrollback 结构性冻结（根因核查见 `docs/dev/plans/backlog/pty-scroll-handover.md`
> §零），历史视图职责移交后端：前端发 `{"type":"viewport_request","y"}` 控制帧
> （仅 pty 引擎消费；tmux raw 直通无服务端 grid，no-op），读循环经有界通道
> （容量 4，队满丢新不阻塞输入）递交转发循环，由 `encode_viewport_frame(y)`
> 编码：以 y（行，0=live 屏）为窗口顶的整屏全帧，y 钳制到 grid
> `history_size()`（1000 行 scrollback），y>0 光标隐藏、不触碰 diff 基线
> （实时流独立继续）。帧携带 `viewport: y` 标记供前端区分历史帧并按 y
> 单调性丢弃 stale 响应（方案 D2）。
>
> **`history_size` 字段（2026-08-30）**：**所有** cell_frame（live / overlay /
> viewport）都携带 `history_size: u32`，取编码时刻的 `grid.history_size()`。
> 前端用它把滚动像素量映射为请求 y 并钳制本地窗口上界（与后端 scrollback
> 容量对齐）；锚定的位置换算已不在此处——见下方 2026-09-12 有状态锚条目。
> 缺此字段前端只能停在上翻时刻的快照，后续输出完全
> 不可见（实测：在 `top` 里滚一下 → 之后压测 12s 屏幕纹丝不动）。帧体积代价
> 约 15 字节/帧，可忽略。
>
> 注意：`y` 是**相对底部**的偏移，新输出会把内容整体上推，同一个 y 指向的
> 行随之后移——「距底偏移 y 不是稳定标识」。锚定换算因此必须由持有 grid
> 真相源的一侧完成（现行方案：后端 `VtState` 有状态锚，见 2026-09-12 条目；
> 前端不再做任何位置推算）。
>
> **`bracketed_paste` 字段（2026-09-06）**：**所有** cell_frame 都携带
> `bracketed_paste: bool`，取编码时刻的 `mode().contains(TermMode::BRACKETED_PASTE)`。
> cell_frame 模式下 raw 流不转发，TUI 发的 `?2004h/l` 前端永远收不到——不同步
> 则 xterm 的 `bracketedPasteMode` 恒 false，桌面端 Ctrl+V 不加 `200~/201~`
> 包装裸发，多行文本被 Ink 系 TUI 逐行当 Enter 提交。前端消费：与
> `term.modes.bracketedPasteMode` 不一致时写 `?2004h/l`（幂等 no-op，在
> `acceptFrame` 门控之前消费——被 viewport 丢弃的帧同样携带最新真值；会话
> 切换 reset 后首帧自愈）。注意 xterm 6.0 无顶层 `bracketedPasteMode`，读取
> 走 `term.modes.bracketedPasteMode`。帧体积代价约 20 字节/帧，可忽略。
> （`docs/dev/plans/archive/2026-09-06-pty-bracketed-paste-relay.md`）
>
> **`mouse_mode` / `mouse_encoding` 字段（2026-09-23）**：**所有** cell_frame 都携带
> `mouse_mode: "none"|"press"|"drag"|"motion"`（鼠标上报跟踪模式 = DECSET
> 1000/1002/1003，取自 `TermMode::MOUSE_REPORT_CLICK/MOUSE_DRAG/MOUSE_MOTION`，
> alacritty 使三者互斥）与 `mouse_encoding: "default"|"utf8"|"sgr"`（上报编码 =
> 无扩展/DECSET 1005/1006，`TermMode::UTF8_MOUSE/SGR_MOUSE`）。与 `bracketed_paste`
> 同族（`docs/dev/debug-patterns/terminal-pty.md` 模式 9 第三例）：TUI 的鼠标上报
> DECSET 被 cell_frame 吞掉后前端 `term.modes.mouseTrackingMode` 恒 `'none'`，
> wheel 的鼠标协议放行分支永不触发、xterm 也不生成 SGR 鼠标上报——opencode 等
> TUI 的内部视口滚轮完全失效（tmux 路径 raw 直通无此问题）。前端消费：与
> `term.modes.mouseTrackingMode`（可读）及本地记录的最后写入 encoding（xterm 6.0
> `IModes` 无 encoding 读口）不一致时向 xterm 写 DECSET 同步（全量 reset + 按需
> set），在 `acceptFrame` 门控**之前**消费；wheel 放行分支随之自动激活。自愈：
> `term.reset()` 后 tracking 回 `'none'`，desired ≠ `'none'` 时条件即触发整段重写
> （含 encoding），无需在 reset 处清 ref。**多实现边界（准则 8）**：alacritty 0.26
> 不跟踪 DECSET 9（X10）与 1015（urxvt 编码），出现时按「未开启」降级；focus
> 上报（`?1004`）同族但暂无症状未中继。**反向差异（xterm 6.0 消费侧）**：xterm
> 不支持 DECSET 1005（`?1005h` 被其忽略，wire 值 `utf8` 到不了 xterm，编码复位
> `?1006l` 可用）；xterm 对 `?9/?1000/?1002/?1003l` 一律复位为 NONE，而 alacritty
> 只移除对应位——TUI 用非常规关闭序列时两端真值短暂分叉，前端按下一帧后端真值
> 写回即收敛。帧体积代价约 50 字节/帧（45–51B，30fps ≈ 1.5KB/s），可忽略。
>
> **`seq` 字段 + 周期全帧对账（2026-09-08）**：`CellFrame.seq: Option<u64>` 仅
> **live 编码路径**（`encode_cell_frame`）携带，计数器 `VtState.frame_seq`
> 会话级单调递增、重连不清零（会话重建/后端重启归零 → 前端检出断链主动
> resync，自愈无害）；viewport/overlay 帧不占 diff 基线，省略该字段，前端
> 对无 seq 帧跳过检测。前端校验 `seq == lastSeq + 1`，断链（并发连接偷
> diff 基线的直接信号）即发 `resync`。配套 **周期全帧对账**：转发循环 per
> 连接计时（`FULL_FRAME_INTERVAL_MS=1000`，仅 30fps tick 分支消费），距上次
> 全帧超隔即 `encode_cell_frame(force_full=true)`——内部作废 diff 基线再走
> 正常编码路径，基线推进语义与自然全帧一致；全帧走 CUP+EL 逐行重画（无
> `\x1b[2J`，不动 scrollback）。事件驱动的 rx 编码不强制全帧。两者把「无
> 校准的增量镜像」的不变式升级为被守护属性：失配可检测（seq）+ 可见上界
> ≤1s（周期全帧）。实测带宽 ~9.7KB/s（30fps 空 diff + 1s 全帧）。
> （`docs/dev/plans/archive/2026-09-08-pty-incremental-sync-hardening.md`）
>
> **历史视口有状态锚（2026-09-12）**：`viewport_request` 协议从 `{y, fp}` 改为
> `{y, refresh: bool}`（`#[serde(default)]` 缺省 false = 滚动语义，旧前端缓存
> 请求降级按偏移定位、不断连；09-03 的指纹字段 `viewport_fp` 一并删除）。位置
> 记忆驻后端 `VtState.viewport_anchor: Option<i32>`（窗口顶行**绝对行索引**，
> 0 = 最旧一行，hs = live 屏顶）：滚动请求（`refresh=false`）按
> `top = hs − y` 定位并存锚；输出触发的保锚重拉（`refresh=true`）**直接按存储
> 锚出窗、忽略 y**——刷新路径不存在「重新决定位置」的步骤（指纹重定位在周期
> 性内容 p<2k 时必棘轮/滑移，实证见
> `docs/dev/plans/archive/2026-09-12-pty-viewport-stateful-anchor.md`）。饱和期（hs 恒
> 1000）锚随淘汰同步：live 编码路径复用每帧行哈希与上帧基线做相关检测
> （判据 2026-10-10 修正为**证据行**：只在帧间同位变化的行上统计——空行带/
> 静态行的同位相等是零信息，计入会把「无滚移 + 大面积同构」帧误判为滚移、
> 锚每帧向旧端漂移；重叠下限 rows/4、证据下限 3、静态屏跳过），命中则锚
> 前移 s 行；miss 不调整（有界缓滑移，无棘轮）。锚失效路径：y=0 回底 / resize reflow /
> AltScreenEnter 清锚；锚行淘汰钳 0 续供（贴住最旧可用行随淘汰滑动 = 真实
> 终端语义）；锚缺失（后端重启后首个刷新）回退按请求 y 定位。失效与命中/
> miss 均有单测；`encode_viewport_frame` 因此为 `&mut self`（转发循环是
> viewport 请求唯一消费者，锁无争用）。

**双引擎行为差异表（AGENTS §8——前端不得以单一引擎行为推断另一引擎）**：

| 维度 | TmuxEngine | PtyEngine |
|------|-----------|-----------|
| 会话存活 | tmux server 常驻，后端重启幸存 | 后端进程持有，后端重启丢失 → D5 重建 + 回放 |
| is_active | control mode「最近 2s 有输出」 | 读循环时间戳 2s 窗口 |
| cwd 来源 | tmux `pane_current_path` | `/proc` 前台进程采样（Windows 回退 last_cwd） |
| agent 信道 | `@omniterm_agent` option 轮询（1s）；屏幕检测恒为状态权威，hook 只供 reason/event/nonce | HTTP hook 推送（`internal/agent-event`）；HookAuthority——hook 存活（60s 新鲜度窗口）时为状态权威，过期降级屏幕检测 fallback |
| capture | tmux `capture-pane`（干净文本） | alacritty_terminal VT grid 渲染（干净文本） |
| VT 应答（DSR/DA） | tmux server 自己应答，无此概念 | 按是否有客户端订阅二选一：attach 时浏览器应答 / detach 时服务端应答 |
| 外部会话收养 | 支持（D6 冻结能力） | 无对应物 |
| 补屏 | tmux `new-session -A` 原生 | raw 尾回放（scrollback+模式态）+ 清可见屏 + VT grid 整帧重渲染（`render_screen`，带 SGR 样式与光标复位）；无 nudge |
| 前端滚动/复制交互（D12） | copy-mode 字节注入（prefix+`[`）+ Shift 拖选复制 + modern 键位注入 prefix | 后端视口供给（方案 C）：滚轮/翻页 → 前端 `viewport_request {y, refresh}`（滚动 `refresh=false` 存锚 / 输出重拉 `refresh=true` 按锚出窗，2026-09-12 有状态锚）→ `encode_viewport_frame` 整屏全帧（y 钳制到 grid scrollback 1000 行）；xterm 本地 scrollback 在 cell_frame 模式下结构性冻结，滚动状态在前端 `ViewportController`（live/viewport 状态机）；alt-screen 与鼠标协议激活期间交回 xterm 默认路径；直接拖选复制，无任何注入字节 |
| 创建入口（Phase 4） | 创建会话弹窗引擎选择器可选项（multiplexer 不可用时禁用），长期维护态 | 同选择器默认选中项 |

## pty hook 信道（D7，Phase 3）

pty 会话内 agent CLI 的生命周期状态经**本地 HTTP 回调**上报（tmux 会话沿用
`@omniterm_agent` option 信道，冻结不改）。链路：

1. **注入**：`PtyEngine::spawn_session` 给每个 pty 会话注入 env
   `OMNITERM_HOOK_URL`（`http://127.0.0.1:<listen_port>/api/v1/internal/agent-event?token=<会话专属 token>`）
   与 `OMNITERM_SESSION_ID`（herdr 三件套之一：hook 命令引用 env，不硬编码端口）。
   创建会话携带 agent 命令（`detect_agent_kind` 命中）时，命令经
   `engine::pty::agent_hooks::augment_agent_command` 增补 hook 配置
   （claude `--settings` JSON / codex `-c hooks.*.command`），hook 命令为
   `curl -fs -m 0.5 -o /dev/null --data kind:state:reason:event:$(date +%s).$$ $OMNITERM_HOOK_URL || true`
   （fail-silent + 0.5s 超时，herdr 三件套之二）；`hook_enabled` 落 DB。
   **带命令创建 = 即时 spawn**（命令须立即进 shell 才能增补），无命令仍惰性 spawn。
2. **上报**：`POST /api/v1/internal/agent-event`（`api/agent_events.rs`）。
   body 为 option 信道同款五段串（`parse_agent_value` 统一解析）。
3. **落地**：`engine::pty::agent_events::AgentEventStore`——token→会话键映射 +
   上报 KV + watch 门铃。按 nonce 等值去重（herdr 三件套之三：按 source 记 seq
   幂等，重放返回 `accepted:false`）。KV/token 表 `MAX_HOOK_ENTRIES=256` 有界，
   超限淘汰最旧（P1）；body ≤1KB（P4）。会话注销/kill 即清理（kill 路径先摘
   map，单独调 `unregister`）。
4. **消费**：
   - **HookAuthority 仲裁**（读口收敛在 `PtyEngine::agent_snapshot`）：最近上报
     在 `HOOK_ALIVE_WINDOW`（60s）内 → hook 为状态权威（kind/state/reason/event/nonce
     全用 hook 值）；过期返回 `None` → 屏幕检测接管（fallback）。取短窗口的理由：
     生命周期 hook 事件流不完整（见下节），过期状态尽快交还屏幕真相。
   - `api/sessions.rs::list_sessions` 合并处按 runtime 分流：tmux 保持冻结行为
     （屏幕检测恒覆盖 kind/state，hook 只供 reason/event/nonce）；pty 按上述仲裁。
   - pty 终端 WS（`engine/pty/terminal_ws.rs`）对 `hook_enabled` 会话订阅门铃，
     有新上报即推 `agent_state` 帧（nonce 去重，与 tmux 轮询推送语义一致）；
     tmux 会话维持 1s 轮询（冻结）。
   - `/sessions/{id}/hook-status` 按会话 `runtime_kind` 路由到对应引擎读口。

**安全边界（S4/S5）**：端点挂公开路由组（会话内 curl 无登录态），鉴权 =
`ConnectInfo` 源 IP 回环校验 + 会话专属 token（spawn 时随机 UUID，仅经 env
进入该会话进程树）。未知 token 401、非回环 403、畸形 body 400。

**多实现差异（AGENTS §8）**：hook 依赖会话内 `curl`，缺失时静默失败
（`|| true`），该会话降级纯屏幕检测（输入侧 Phase 2 已就位），行为与 tmux
无 hook 会话一致。hook 事件表与冻结的 tmux 版保持镜像（Phase 5 摘除 tmux 后
为单一真源）。

## API Endpoints

```
GET  /api/v1/health
POST /api/v1/internal/agent-event?token=<会话专属 token>   # pty hook 上报（回环 + token 双重校验，不走 JWT；body = kind:state:reason:event:nonce 五段串，见「pty hook 信道」）
POST /api/v1/auth/setup|login|logout      # setup/login 可带 username（缺省/空白 → "admin"）
GET  /api/v1/auth/check                    # 本地免密命中时 {authenticated:true, local_bypass:true}（不返回用户名）
GET  /api/v1/auth/settings                 # 读两个开关 + username（无用户行 → null）——受保护
POST /api/v1/auth/settings                 # 部分更新 {auth_enabled?, local_auth_required?}（两项都缺 → 400）——受保护
POST /api/v1/auth/change-password          # 受保护（需登录 + 当前密码）
POST /api/v1/auth/change-username          # 受保护（需当前密码；改名 + token_version+1 撤销旧 token）
GET  /api/v1/settings/acp-idle-recycle  # 读 ACP 空闲回收阈值（分钟；settings 表无记录/非数字回退 5）——受保护
PUT  /api/v1/settings/acp-idle-recycle  # 写 ACP 空闲回收阈值（分钟，值域 1..=60，越界 400）——受保护
GET  /api/v1/settings/permission-timeout  # 读权限请求超时配置 {mode, seconds}（无记录/非法回退 abort + 1800s；兼容旧分钟 key）——受保护
PUT  /api/v1/settings/permission-timeout  # 写权限请求超时配置（mode 白名单 abort/auto/wait；seconds 0=「总是」或 30 秒倍数 ≤3600，越界 400；upsert 两 key + 清旧 key + 热更新）——受保护
GET  /api/v1/settings/proxy               # 读代理安全配置 {enabled, mode, allowed_ports}（返回内存中的生效策略；默认 true/default/[]）——受保护
PUT  /api/v1/settings/proxy               # 写代理安全配置（mode 白名单 default/allowlist；清单 ≤64 条、须过硬边界；事务落库 + 热更新 + 配置变更审计；相同值 no-op）——受保护
GET  /api/v1/settings/audit-log           # 读安全审计日志最近 N 条（新→旧）——受保护；`?limit=` 收敛而非拒绝：缺省 50、硬顶 200、非正数收敛为 1；见「安全审计日志（S5）」
GET  /api/v1/settings/ai-commit          # 读 AI commit 配置 {provider, base_url, model, has_api_key}（永不返回 key）——受保护
PUT  /api/v1/settings/ai-commit          # 写配置；api_key 只写入 0600 文件，clear_api_key 删除；提前校验 provider/base_url/model——受保护
POST /api/v1/settings/ai-commit/models   # 用当前表单值（key 缺省回退已存文件）拉取 provider 模型列表——受保护
GET  /api/v1/projects        # 响应每项含 path_valid：list_projects 实时计算项目路径是否仍存在（src/api/projects.rs），供前端标记失效项目；排序口径 position ASC, created_at DESC（见「Projects 表」）
POST /api/v1/projects
PUT  /api/v1/projects/order   # 侧栏拖拽排序落盘：body {ids:[全量项目 id，展示序]}，单事务按 index 重写 position；集合不一致（未知/重复/缺项）400 且不写库（src/api/projects.rs::reorder_projects）
DELETE /api/v1/projects/{id}   # 删除前级联清理其下全部 session 的运行时资源：kill tmux/psmux 会话 + dispose acp agent 子进程（与 DELETE /sessions/{id} 共用 cleanup_session_runtime）
GET  /api/v1/projects/{pid}/worktrees (git worktree discovery)
POST /api/v1/projects/{pid}/worktrees    # 非 git 仓库返回 400 {error, code:"not_a_git_repo", has_gitignore:bool}；请求体 init:true 时自动 git init + 初始提交
DELETE /api/v1/projects/{pid}/worktrees    # ?path=<worktree 绝对路径>[&delete_branch=true]；默认只 `git worktree remove --force`（**分支 ref 会保留**，仍出现在 /branches 与基准分支下拉）；`delete_branch=true` 时先从 `git worktree list` 反查该 path 对应分支（不信任前端传值）再 `git branch -D`，响应 `{ok:true, branch_deleted?:string, branch_error?:string}`——worktree 已移除后分支删除失败不降级为整体错误，而是用 `branch_error` 并存上报
POST /api/v1/projects/{pid}/git-init    # git init + 初始提交（前端确认「非 git 仓库」后调用）
GET  /api/v1/projects/{pid}/branches
GET  /api/v1/projects/{pid}/sessions
POST /api/v1/projects/{pid}/sessions
PATCH/DELETE /api/v1/sessions/{id}     # DELETE 可带 ?delete_agent_side=true（见下方「agent 侧记录删除」）
POST /api/v1/sessions/{id}/archive|unarchive  # 归档（仅 acp，非 acp 返 400）：dispose+shutdown agent 进程 + 打 archived_at 标记 / 清除标记；归档会话从 GET /projects/{pid}/sessions 消失、chat_messages 保留；**不删 agent 侧记录**（归档要保留历史供只读查看）
GET  /api/v1/sessions/archived          # 全部归档会话（跨项目，纯 DB 读，无引擎状态富化——进程必然已释放）
GET  /api/v1/sessions/{id}/hook-status
POST /api/v1/sessions/{id}/hook-enable|hook-disable
GET  /api/v1/agents                   # CRUD agent process configs
POST/PUT/DELETE /api/v1/agents[/{id}]
GET  /api/v1/agents/{id}/acp-sessions?cwd=<绝对路径>
                                      # 枚举 agent 侧会话历史（session/list）：临时拉起一个
                                      # **探针**短命进程（不发 session/new，spawn/RPC 各 15s 预算），
                                      # 有界翻页（ACP_LIST_MAX_SESSIONS=200 / ACP_LIST_MAX_PAGES=10）
                                      # 后收尸。顺带按 acp_session_id 把 agent 侧标题回填进
                                      # sessions.agent_title（只写该列，不碰 name）。**cwd 先过
                                      # canonical_cwd 去尾分隔符**：agent 侧对 session/list 的 cwd
                                      # 参数做字符串级过滤，opencode 建会话时会把 /a/b/ 规范化成
                                      # /a/b 再存，带斜杠查回空列表（实测 25 vs 0）——空列表被读成
                                      # 「没有历史」，面板不报错故静默失败。响应
                                      # {sessions:[{session_id,cwd,title?,updated_at?,managed}], truncated}；
                                      # 不支持 session/list 的 agent → 502 + agent 原文错误
DELETE /api/v1/agents/{id}/acp-sessions/{acp_session_id}?cwd=<绝对路径>
                                      # 请求 agent 删除它自己的某条会话记录（session/delete）：
                                      # 临时拉起短命 agent 现场 gate 能力位后补发（不注册 supervisor）。
                                      # 「删除会话」两段式的第二段，见下方「agent 侧记录删除」
GET  /api/v1/files (list)
POST /api/v1/files (upload multipart)
DELETE /api/v1/files
GET  /api/v1/files/download|read|search   # search 返回 {files,truncated}：条目额外带 rel_path（相对搜索根，@ 补全用）；查询不含 / 匹配文件名、含 / 匹配相对路径（如 src/api）；结果按 rel_path 升序，最多 100 条，扫描预算 100k 条目、递归深度 ≤8；隐藏项本身可被匹配（如 `.env` / `.gemini`），隐藏目录仅在查询显式指向隐藏路径（某路径段以 `.` 开头且长度 >1，`"."`/`".."` 不算）且目录名与该查询段完全相等时才递归进入（避免大隐藏树耗尽预算），node_modules 等非隐藏重型目录无条件跳过；空查询不返回隐藏项（避免 `@` 补全被隐藏文件挤占）；列表条目的 size 仅文件为字节数、目录为 null（不预统计子目录条目数——那需为每个子目录额外 read_dir，是大目录列表卡顿主因）；列表响应统一带 total/truncated，默认最多 MAX_LIST_ENTRIES=5000 条，all=true 为用户显式「加载全部」出口（项目兜底 `?workspace=` 的裸数组已收敛为同一对象）；**读接口对绝对 `path` 不做 `fs::sanitize_path`**（跨 worktree 浏览有意为之，实测 `?path=/tmp/x/../../../etc/passwd` 可读），写接口才强制边界——故前端相对路径解析**禁止折叠 `..`**（`filePreviewShared.ts::resolveRelativeRef` 直接拒绝），不在浏览器侧造第二套路径真相。download 支持 `inline=true`：按扩展名返回真实 MIME（css/js/字体等，缺省 octet-stream）+ `X-Content-Type-Options: nosniff`、**不带 attachment**，供 HTML 预览 iframe 加载同目录子资源（附件模式下浏览器按 MIME 拒载样式表/脚本，图片靠嗅探才幸存）；`text/html` 响应另附 `Content-Security-Policy: sandbox`——该端点可被直接导航，沙箱头保证那种打开方式与抽屉内 iframe 预览同权（opaque origin，摸不到应用的 localStorage/cookie）。目录恒打包 zip，`inline` 不改变该语义
POST /api/v1/files/write|mkdir|rename|move|copy
WS   /api/v1/ws/terminal/{session_id}  # tmux-backed pane
WS   /api/v1/ws/acp/{session_id}       # ACP session update stream + prompt/cancel commands
WS   /api/v1/ws/terminal/external/{tmux_name}  # 外部（未收养）会话接管；无需 DB 记录
GET  /api/v1/files/watch (SSE)   # 实时目录变更推送；watch 树**手动递归注册**（跳过 node_modules/.git/target/隐藏目录，见「File watcher」小节）
GET  /api/v1/system/info              # home_dir + multiplexer（unix="tmux" / windows="psmux"，编译期 cfg 确定，前端展示用）+ proxy_domain（子域名代理 base，null=未启用）+ proxy_enabled（代理全局开关，P4）
GET  /api/v1/system/dirs?path=<abs>   # 目录浏览弹窗：服务端只返回目录并套 MAX_LIST_ENTRIES，响应 {files,total,truncated}（前端仍做前缀过滤）
POST /api/v1/system/pick-directory    # 调起运行 OmniTerm 的机器上的系统目录选择器（受保护 + is_local_request 本机限定）
                                      # body {initial_dir?}（不存在时回溯到最近存在的祖先目录）；
                                      # 200 {path} | {cancelled:true}；403 非本机（body.code = "native_picker_local_only"） / 409 已有选择器打开 /
                                      # 501 平台或图形会话不支持 / 504 超时（10 分钟）
                                      # 实现与平台差异见「原生目录选择器」
GET  /api/v1/system/version           # 版本检查（进程内缓存 GitHub latest，成功 15min/失败 5min；可选 GH_TOKEN/GITHUB_TOKEN 认证；主源失败按渠道降级到 npm/crates.io/releases 页；附 container/pending_restart 标记）
POST /api/v1/system/update            # 一键升级（github_release 自替换 / npm 代跑并校验装后版本——镜像滞后装回旧版即报错而非假成功；cargo 返回 400；成功后标记待重启）
GET  /api/v1/system/restart-preflight # 重启影响预检：{pty, acp}（会被重启中断的会话进程数；tmux 不受影响不计数）——前端据此条件触发确认提醒
POST /api/v1/system/restart           # 手动重启（Unix 调度 ACP 回收并 exec 新二进制替换）
GET  /api/v1/tmux/health              # tmux server 健康快照（受保护）：{state: healthy|no_server|deaf|other, consecutive_deaf, last_deaf_at, orphan_count, orphan_warn_threshold, probe_interval_secs}——聋 server 检测 + 孤儿监控，见「聋 server 健康/自愈/孤儿监控」
POST /api/v1/tmux/rebuild             # 内建自愈「重建 tmux server」（受保护）：200 {ok, server_pid, socket_removed, detail}；409 {error: not_deaf|heal_in_progress}；500 {error: <原因>}——重探针 + 单飞保证幂等，非聋拒绝执行
GET  /api/v1/git/status|diff|log|show|branches   # git panel reads; bind via ?session=|workspace_id=&workspace=
GET  /api/v1/git/log?skip=&limit=&path=&all=     # HISTORY：path 仅列该文件相关提交（literal pathspec），all=true 走 --all；/git/show 的 CommitDetail 额外带 files/files_truncated
GET  /api/v1/git/hunks?path=&staged=&context_lines=  # {diff, truncated, hunks:[{header,patch}], context_lines, root}；hunk 级操作的数据源
POST /api/v1/git/hunk                            # {path, action: stage|unstage|revert, patch, context_lines}；canonical 校验后 git apply
GET  /api/v1/git/range?base=[&path=]             # 分支对比：无 path → {merge_base, files:[{path,status,orig_path?}], files_truncated, diff, truncated, root}；有 path → 单文件 diff
POST /api/v1/git/merge|rebase                    # {branch}；merge --no-edit --no-autostash，rebase --no-autostash
POST /api/v1/git/operation/continue|abort        # 服务端重新探测中断态后分派 git <op> --continue|--abort
GET  /api/v1/git/stash/list                      # {stashes:[{index,date,message}], truncated}；上限 100 条
POST /api/v1/git/stage|unstage|commit|discard|checkout|branch|push|pull|fetch
POST /api/v1/git/branch/delete|branch/rename|branch/delete-remote
POST /api/v1/git/stash/push|apply|pop|drop
POST /api/v1/git/cherry-pick|revert-commit|reset
POST /api/v1/git/commit-message          # 用 staged diff 生成 commit message（一次请求，无重试/回退）；见「AI commit message」
ANY  /proxy/{port}/{*path}           # 端口转发反向代理（与 /api/v1 平级挂载，D1 禁止套进 /api/v1）；见「Port-forward proxy」小节
ANY  {port}.{proxy_domain}/*         # 子域名 Host 路由（仅配置 --proxy-domain/OMNITERM_PROXY_DOMAIN 时挂最外层 middleware，先于 fallback）；见「Port-forward proxy」小节
```

git 端点绑定规则（设计文档 ADR-2，`docs/dev/plans/archive/2026-07-26-git-panel.md`）：复用 `files.rs::resolve_base_from_query` 解析 session/workspace 基准目录，再 `rev-parse --show-toplevel` 定位仓库根；**不接受任意路径参数**。非 git 目录返回 200 `{is_repo:false}`；失败返回 422（超时 504），body `{error, code}`，`code ∈ auth|non_fast_forward|no_upstream|dirty_worktree|timeout|not_merged|conflict|stash_conflict|nothing_to_stash|stale_hunk|invalid_hunk|invalid_base|no_merge_base|invalid_branch|invalid_path|no_operation|operation_in_progress|generic`。所有 git 子进程带 `--no-optional-locks`、`GIT_TERMINAL_PROMPT=0`、`GIT_SSH_COMMAND="ssh -oBatchMode=yes"`，远端操作 60s 超时。diff 超过 256KB 截断（`truncated: true`）。

Phase 1 能力（2026-10-19，计划 `docs/dev/plans/archive/2026-10-15-git-capability-upgrade.md`）：`branches` 额外返回 `upstream?`（如 `origin/dev`）；所有写命令经 `repo::run_write` 在 `index.lock` 竞争时 250ms/750ms 重试两次，仍失败原样上抛（**不删锁**）。`commit` body 增加 `amend:bool`（空 message 仅 amend 允许，走 `--amend --no-edit`）。分支删除默认 `git branch -d`，未完全合并返回 `not_merged`、前端显式强制删除后再走 `-D`；worktree 删除流程固定 `-D` 并复用同一实现。`branch/delete-remote` 的 `remote` 缺省 `origin`（前端从 upstream 前缀取实际远端）。stash 冲突映射 `stash_conflict` 并保留 stash；无改动返回 `nothing_to_stash`。`reset` 仅接受 `mode ∈ {soft,mixed}`（`--hard` 明确排除）。cherry-pick/revert 使用 `--no-edit`，冲突返回 `conflict`，解决留给终端。

Phase 2 hunk 能力（2026-10-20，同一计划 D2）：`/git/hunks` 返回整文件 diff 与结构化 hunks（`patch` = 文件头 + 单个 `@@` 段，逐字来自同一次 `git diff`），仅对正常 tracked 修改提供；未截断、单文件、非 binary/new/deleted/rename/copy/mode-only/symlink(120000)/submodule(160000)、至少一个 `@@`，否则 `hunks: []`（fail-closed）。`context_lines` 归一化到 1..=20（默认 3），`/git/diff` 同样接受该参数（additive）。`/git/hunk` 的方向由 action 唯一决定：`stage`=unstaged diff + `--cached`、`unstage`=staged diff + `--cached --reverse`、`revert`=unstaged diff + `--reverse`；应用前重新取 diff 并要求请求 patch 与某个 hunk 逐字相等，否则 `stale_hunk`（同样用于 `git apply --check`/apply 失败），`patch` > 256KB 或路径非仓库相对 → `invalid_hunk`。diff 命令强制 `--no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ --full-index`，apply 加 `--whitespace=nowarn`；非 UTF-8 diff 只作展示、绝不提供 hunk 操作。临时 patch 文件写在系统临时目录（`create_new` 唯一名，RAII 删除），apply 走 `run_write` 参与 index.lock 重试。

Phase 3 分支对比与中断态（2026-10-20，同一计划 D5/D7）：`/git/status` 新增 `in_progress: {kind: merge|rebase|cherry_pick|revert|am, conflicted} | null`。探测用**一次** `git rev-parse --git-path MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-merge rebase-apply`，相对路径按仓库根解析，兼容 linked worktree 的 `.git` 文件；优先级 rebase-merge → rebase-apply（其中 `applying` 标记判为 `am`、否则 rebase）→ MERGE_HEAD → CHERRY_PICK_HEAD → REVERT_HEAD；探测失败降级为 `null`，不影响状态轮询。`/git/range` 先以 `rev-parse --verify <base>^{commit}` 校验（失败 `invalid_base`）再取 `merge-base <sha> HEAD`（无共同祖先 `no_merge_base`），之后统一用 `merge_base..HEAD`：文件列表用 `--name-status -z -M`（rename 带 `orig_path`，上限 1000，超限 `files_truncated`），diff 沿用确定性 flags 与 256KB 截断；`path` 模式校验相对路径（`invalid_path`）并设 `GIT_LITERAL_PATHSPECS=1`防止文件名被当作 pathspec 通配。`/git/merge` 用 `--no-edit --no-autostash`，`/git/rebase` 用 `--no-autostash`；branch 需存在（`invalid_branch`），已有中断态返回 `operation_in_progress`。`/git/operation/*` 每个请求重新读取中断态（不接受客户端指定 kind）：无操作 `no_operation`，continue 仍有冲突时 `conflict`，分派 `git <op> --continue|--abort`；continue 命令设置 `GIT_EDITOR=true`/`GIT_SEQUENCE_EDITOR=true`（后端无 TTY，禁止拉起交互编辑器；Windows 等价值待平台计划）。`refine_error` 补充 merge/rebase 的脏工作区（`would be overwritten by`/`cannot rebase`/`uncommitted changes`）、未合并条目（`unmerged files`/`resolve your current index` → conflict）与已在进行（`not concluded your merge`/`in progress` → operation_in_progress）。

P2 低成本项（2026-10-20，同一计划「P2 候补」）：`/git/log` 支持 `path`（仓库相对路径，`--` + `GIT_LITERAL_PATHSPECS=1`，非法路径 `invalid_path`）与 `all=true`（`--all`），可与分页参数组合；`/git/show` 的 `CommitDetail` 增加 `files:[{path,status,orig_path?}]` 与 `files_truncated`（`git show --name-status -z -M`，上限 1000，rename 带原路径）。

**AI commit message**（2026-10-19，计划 D6）：仅 **OpenAI 兼容 Chat Completions** 与 **Anthropic 原生 Messages** 两种 provider，不使用 ACP。非敏感配置（provider / base_url / model）以 JSON 存 settings 表 `ai_commit_config`；API key 存 `~/.omniterm/ai_commit_key[_<实例后缀>]`（Unix `0600`；Windows 依赖用户目录 ACL；后缀与 `jwt_secret` 同一 `instance_suffix`），**不落库、不回显**。该文件可存放字面量 key，也可存 `$VAR` / `${VAR}` 环境变量引用：请求时从**后端进程环境**解析，未设置/为空返回 `ai_key_env_missing`（不静默降级为无鉴权请求）；环境变量变更后需重启后端。模型列表：OpenAI `{base}/models`、Anthropic `/v1/models`（`x-api-key` + `anthropic-version: 2023-06-01`；base 已以 `/v1` 结尾时不重复拼接）；无需 key 的本地端点可留空。生成端点只采样 **staged** diff：≤30 文件、≤120K 字符（超限在响应中显式上报 `omitted_files` / `omitted_chars`）+ 最近 10 条 commit subject；一次点击一次请求，无自动重试、无 provider 回退；60s 超时、512KB 响应上限、`max_tokens=400`。错误码 `ai_not_configured|ai_auth|ai_key_env_missing|ai_rate_limited|ai_timeout|ai_network|ai_upstream|ai_invalid_response` 与 `nothing_staged`（后者沿用 git 错误响应）。生成结果只返回给前端填入提交框，后端不写库、不自动提交。

**上传（POST /api/v1/files）**：multipart 字段流式写盘（`fs::write_file_stream`），不整文件进内存；先写同目录隐藏临时文件 `.{文件名}.omniterm-upload-{uuid}.tmp`（点前缀使 files_watch 忽略），全部完成才 rename 到目标——失败（超限/读错/写错）删临时文件、**已有目标文件保持原样**，与旧「整体读入成功才写盘」语义对齐。单请求内容总量受 `--max-upload-body`/`OMNITERM_MAX_UPLOAD_BODY`（默认 200 MiB，`AppState.max_upload_body`）约束，超限返回 413 + 文案 `upload exceeds max size … (aborted at …)`；axum 层限额 = 该值 +1MiB 封装余量，保证超限先由应用层计数触发（否则 multipart 解析层只吐含混的 parse error）。

## 原生目录选择器（`src/native_picker/`）

浏览器无法把用户所选目录的绝对路径暴露给 JS（File System Access API 只返回句柄），因此「新建项目」的图形化目录选择由后端在 **运行 OmniTerm 的机器** 上调起系统对话框，再把路径返回前端。

**本机限定**：对话框只会出现在服务器所在机器上，远程访问时用户看不到也无法操作。handler 复用本地免密判据 `auth::local_access::is_local_request`（四条件），非本机请求直接 403 并返回稳定协议值 `code: "native_picker_local_only"`；前端据此（而非仅按 403——auth 中间件也可能返回 403）toast en/zh 本地化文案，提示改用弹窗内的目录浏览器。该接口在受保护路由组内，auth 启用时仍需登录。

**平台差异**（AGENTS §8）：

| 平台 | 实现 | 关键约束 |
|---|---|---|
| Windows | PowerShell `-STA -EncodedCommand`（固定脚本 UTF-16LE base64）+ `System.Windows.Forms.FolderBrowserDialog` | 起始目录经环境变量传入，不拼脚本；输出路径按 UTF-8 字节直写 stdout（绕开 OEM 代码页）；取消 exit 10，与 PowerShell 未捕获异常的 exit 1 区分；`CREATE_NO_WINDOW` 隐藏控制台 |
| macOS | `osascript` + `choose folder` | 起始目录经 `system attribute` 读取；用户取消（error -128）返回 `OMNITERM_CANCELLED` 标记；`POSIX path of` 带尾斜杠 |
| Linux | `zenity` 优先，回退 `kdialog` | 需要 `DISPLAY` 或 `WAYLAND_DISPLAY`；zenity 起始目录用 `--filename=<dir>/`（尾斜杠=进入目录），kdialog 用位置参数；`exit 1 + stdout 为空` = 取消（stderr 仍记日志）；两者都缺失 → 501 并给出安装提示 |

**资源边界**：同一时刻只允许一个对话框（`PICK_LOCK` 单飞，409）；整体 10 分钟超时（504）；stdout/stderr 分别 128 KiB / 4 KiB 封顶，超限杀进程（P1，不用 `Command::output()` 无界收集）；子进程 `kill_on_drop`，浏览器断开/关闭弹窗时随 handler future 丢弃而终止。返回路径必须绝对、存在、为目录且严格 UTF-8；只剥离行尾 `\r\n`，不 blanket-trim（Unix 目录名允许首尾空格）。`initial_dir` 超 8 KiB 直接忽略。

## WS Origin 校验（CSWSH 防御，收敛点）

**威胁**：用户在浏览器登录 OmniTerm 后访问恶意网页 evil.com，evil.com 的 JS 可对 OmniTerm 的 WS 入口发起 `new WebSocket(...)` 握手。浏览器自动携带已登录 cookie，而 **`SameSite=Lax` 不防 WS 握手**（它只挡跨站 POST 表单类导航），恶意页面因此能借受害者会话驱动终端 / 提交 agent prompt。**WS 握手也不吃 CORS 的同源赦免**——所以这条防线既独立于 cookie 策略，也独立于 `CorsLayer`（CORS 收紧见本文「CORS 策略」小节，两条防线不得互相替代）。

**判据与收敛点**：`src/ws/origin_guard.rs` 是**唯一真源**（`enforce_ws_origin(&HeaderMap)` 入口级 predicate + `origin_matches_host(&HeaderValue, &str)` 纯函数）。**五个** WS 入口全部经它校验，在 `on_upgrade` **之前**做出决定：

| 入口 | 位置 | 形态 |
|---|---|---|
| 终端 WS | `src/ws/terminal.rs::ws_terminal_handler` | `HeaderMap` extractor + `enforce_ws_origin` |
| 外部会话接管 WS | `src/ws/terminal.rs::ws_external_terminal_handler` | 同上（此入口无需 DB 记录，风险更高） |
| ACP WS | `src/ws/acp.rs::ws_acp_handler` | 同上（可驱动 agent 执行任意 prompt） |
| 代理 WS relay（路径前缀 `/proxy/{port}`） | `src/proxy/mod.rs::dispatch_proxy` | 因需先判 WS 再分流，沿用 let-chain 调 `crate::ws::origin_matches_host` |
| 代理 WS relay（子域名 `{port}.{base_host}`） | `src/proxy/mod.rs::proxy_host_mw` → `dispatch_proxy` | 中间件只做 Host 解析/鉴权/URI 归一化；WS 分支与路径前缀共用 `dispatch_proxy` 内同一判据（2026-10-26 P4 起不再直连 relay） |

> **收敛教训（2026-09-26 独立审查捕获）**：前四个入口收敛后曾宣称「四入口已全覆盖」，但子域名分支因绕过 `dispatch_proxy` 而遗漏——**判据共享 ≠ 调用点覆盖**。同一份加固要在**每条**到达 `on_upgrade`/`relay` 的路径上逐一确认调用点，不能因函数入了共享模块就认为调用面已闭环。**2026-10-26（P4）已把子域名 WS 收编进 `dispatch_proxy`**，代理两条路径现在共用同一调用点；教训保留作为改动其他入口时的检查项。

规则：**Origin 的 host（忽略端口）与请求 Host（忽略端口）不一致 → `403 origin not allowed`**（大小写不敏感）。畸形 Origin（无 scheme / 空 host 段）= 拒绝，**不因解析失败而放行**。两条显式放行：**无 `Origin`**——浏览器对 WS 握手必带 Origin，无 Origin 即非浏览器客户端；一律拒绝会打死 `scripts/pty-*-regression.mjs`、`tests/agent_hook_integration.rs` 的裸握手回归与移动端调试工具。**无 `Host`**——HTTP/1.1 规定必带，缺失即非浏览器流量。

> **IPv6 形态边界（§8，勿过度推广）**：带方括号的字面量（`[::1]:8080`、`http://[::1]:9077`）正确剥端口并有单测。**无方括号的裸 IPv6**（`::1`、`2001:db8::1`）会被 `split(':')` 切成空串/错段 —— 前者判拒绝、后者可能误放行。威胁模型内不可利用：浏览器发握手时 Origin/Host **都会**带方括号（WHATWG URL 规范强制），攻击者无法让受害者浏览器发出无方括号的 IPv6 Origin。该形态仅可能来自手工构造的客户端（它们本来也无 Origin → 已放行）。不特殊处理的理由：避免改变 proxy 侧既有行为。

**多值 `Origin` 的语义（§8，注释易误读处）**：http crate 的 `HeaderMap` 对**声明过的头仍可 `append` 出多值**（`append` 不看单值声明，只有 `insert` 才去重），`get` 取**首值**。安全性依赖「取首值后与 Host 比对」而非「HeaderMap 保证单值」。故判定**不得**改成「任一值与 Host 匹配即放行」——那会让攻击者把合法值排在恶意值前面绕过（`enforce_ws_origin_rejects_when_first_of_multiple_values_is_cross_site` 钉住此语义）。

**为什么不用静态 Origin 白名单**：代理子域形态（`{port}.{base_host}`）下 host 随被代理端口动态变化，白名单无法枚举；host 一致性比对天然覆盖，且不需要新增配置项。翻盘条件：若未来前端部署域与 API 域分离且**非**子域同 host 模式，改回显式白名单（须四处入口同改，沉淀进 `.env.local`）。

**多实现边界（§8）**：curl / Node 22 `WebSocket` / 原生 WS 客户端均不发 Origin，已实测仍走升级路径（101）；浏览器三种形态（同源、同源不同端口、代理子域同 host）均放行。参考 code-server `ensureOrigin`。

## CORS 策略（默认仅同源 + 显式白名单）

**威胁**：恶意网页 evil.com 在用户浏览器里对 OmniTerm 发 `fetch`/XHR。`CorsLayer::permissive()` 对所有来源回 `Access-Control-Allow-Origin: *`（**不含 credentials**，故跨源请求带不了 cookie，读到的也只是无凭据信息面——`/auth/check`、`/system/info`（泄露 `proxy_domain`）等）。收紧后跨源读不到任何响应。

**层序**（`src/main.rs` app 组装处，「后加的先执行」）：`proxy_host_mw`（仅 `base_host` 配置时，最外层）→ TraceLayer → **CorsLayer** → Router/fallback。即 CORS 层包住全部 OmniTerm 自身端点（`/api/v1/*` 与 fallback 静态文件），但**不包**子域反代流量（子域流量被 `proxy_host_mw` 先拦走）。

**判据真源**：`src/ws/cors_policy.rs`。`build_cors_layer()`（`src/main.rs`，纯函数便于穷举单测）用 `AllowOrigin::predicate` 一次实现三条规则的并集——tower-http 无法直接并集两种策略，但一个 predicate 闭包可以：

| 规则 | 判据 | 说明 |
|---|---|---|
| 无 `Origin` | 放行 | **框架保证**而非我们的谓词：`AllowOrigin::to_future` 是 `origin.filter(...)`，Origin 缺失时 predicate 压根不被调用。curl/脚本/原生客户端不在浏览器同源策略管辖内 |
| Origin host ↔ Host host 一致 | 放行 | 复用 **`crate::ws::origin_matches_host`**（WS 入口同一份判据，忽略端口、大小写不敏感）。同时天然覆盖**代理子域形态**（`{port}.{base_host}` 下前端与 API 同 host） |
| 逐字命中 `OMNITERM_CORS_ALLOWED_ORIGINS` | 放行 | **反代部署唯一活路**：nginx 默认 `proxy_set_header Host $proxy_host` 把 Host 改成上游名 ⇒ 同源判定必失败，必须显式声明「我的前端域是 X」 |

**配置**：`--cors-allowed-origins` / `OMNITERM_CORS_ALLOWED_ORIGINS`（逗号分隔完整 origin，如 `https://term.example.com,http://192.168.1.10:9778`）。**逐字写浏览器地址栏里的那个 origin，含 scheme 与端口**——不做 scheme 补全、不改大小写、不补默认端口（CORS 按字节比对）。上限 `MAX_ORIGIN_ENTRIES=32` 条、单条 `MAX_ORIGIN_BYTES=256` 字节，超限 warn 并保留/丢弃（§P1：解析是一次性的，不是累积结构，但超限几乎必是配置错误，静默丢弃尾条会让「配了却没生效」难排查）。空段跳过、去重保序。**不推导、不兜底**：dev.sh 只传 `-p` 不 export `BACKEND_PORT`，dev 不传 `--proxy-domain` ⇒ 后端推不出前端域，缺省即「仅同源」，**不得写死域名兜底**。

**`X-Forwarded-Host` 不作判据**：`CorsLayer` 不读它，且客户端可伪造——不校验反代链路就信任它等于把白名单拱手让给攻击者。

**方法集与 header 集显式列白**（不再 `Any`）：方法 = `GET/POST/PUT/PATCH/DELETE`（由 `src/api/*.rs` 注册的 handler 形态枚举而来），header = `content-type`/`authorization`。**不能省**：`AllowMethods`/`AllowHeaders` 默认 `Const(None)` ⇒ 预检拿不到 `Access-Control-Allow-Methods`/`-Headers`，跨源部署下带 `content-type` 的 POST（全部 JSON 接口）会被浏览器拦在预检上。**不设 `max_age`**（注意：`MaxAge::exact(Duration::ZERO)` 并不「关掉缓存」，它照样发 `Access-Control-Max-Age: 0` 头；唯一不发的办法是保持默认不调用 `.max_age()`）——让白名单变更后浏览器立即按新预检结果判定，排障时行为可预测。**不设 `allow_credentials`**：本项目凭据是 cookie（同源自动携带）或 `Authorization: Bearer`；跨源要带 Bearer 必须先过预检，而预检本身已被同源/白名单分支放行，故收益为零；保持 off 顺带让 `ensure_usable_cors_rules` 的组合断言（credentials 不能与 `Any` 的 header/method/origin/expose 并存，否则 `poll_ready` panic）不可能被触发。

**入口策略分叉（AGENTS §8，勿「顺手统一」）**：同为「Origin host ↔ Host host」判据，**缺 `Host` 时 WS 入口放行、CORS 入口拒绝**。理由不同、不可共用：WS 侧（`origin_guard.rs`）无 Host 的请求只可能是非浏览器畸形流量，放行不扩大攻击面；CORS 侧无 Host 却带 Origin 的请求**无法证明同源**，而 CORS 本就是浏览器侧的读取权管制，按拒绝处理才不出现「无 Host 就放行」的缺口。判定函数 `origin_matches_host` 已共享，**入口策略刻意不共享**。

**反代/缓存注意**：`Vary: Origin` 由 CorsLayer 无条件加上（收紧前是恒定 `Access-Control-Allow-Origin: *`，收紧后变成条件头）⇒ 若 OmniTerm 前面还挂着 CDN / nginx 缓存，必须让缓存尊重 `Vary: Origin`，否则会把「给 origin A 的响应」缓存后吐给 origin B（造成误拒或误放）。白名单**逐字字节匹配，不补 scheme 不改端口** ⇒ 非标端口部署（`https://x.com:8443`）必须把端口写进配置；配错时后端**零 warn**，用户只看到浏览器 CORS 报错，故排查先确认配置值与浏览器地址栏逐字一致。

**边界声明（勿合并）**：CORS 收紧**不能**替代 WS Origin 校验——WebSocket 握手不受 CORS 约束，CSWSH 面仍由 `origin_guard.rs` 独立防御（两条防线）。另注意 CORS 是「**读取权**」防线而非「执行权」防线：跨源简单请求在服务器端**照样执行**，只是浏览器把响应藏起来不让 JS 读（故不能把收紧 CORS 当作 CSRF 防护）。写操作的实际兜底是另一条链：auth 开启时 `SameSite=Lax` 让跨站 fetch 带不上 cookie ⇒ 401；auth 关闭时由 S1（非回环监听 + auth 关闭拒绝启动）收口——**不要**因为「CORS 收紧了」就以为写操作被保护。

**验收实测**（起独立实例 `--cors-allowed-origins` + `Host` 头模拟 nginx 两种模式）：① nginx 默认改写 Host + 配白名单 → 放行；② nginx 改写 Host + 不配白名单 → 无 ACAO（拒绝）；③ `proxy_set_header Host $host` + 浏览器真同源 → 放行（不回归）；④ 配了白名单但 Origin 不在其中 → 拒绝（并集语义：白名单是「额外允许」不是「全放开」）；⑤ 跨源预检 → 空；⑥ WS 403/101 与 `/proxy/` 200 不受影响（它们在 CorsLayer 外或另有防线）。

## 安全审计日志（S5）

`src/api/audit.rs`（migration `20260926_add_audit_log.sql`）：敏感操作的 who-did-what-when 落痕。设计见 `docs/dev/plans/2026-09-26-security-hardening-batch.md` D4。

**为什么单独一张表**：两条候选方案都否决——① 塞 `settings` 表的 JSON 大列：表是为 KV 配置设计的，审计是**只追加**的时序数据，混在一起既无界也难查（`WHERE key='audit'` 每次整列读出再解析）；② 只打 `tracing` 日志：日志轮转与保留期不在我们手里（`RUST_LOG` 可被过滤、stdout 重定向可断、daemon 重建即丢），用户出事后**查不到**。独立表才能提供「受保护的只读入口」——这也是 S5 相对 S2'（WS Origin）不同的地方：它不只是实现侧防线，还要给用户一个可查的台账。

**表结构**（`audit_log`，索引 `idx_audit_log_created(created_at DESC, id DESC)`）：

| 列 | 类型 | 语义 |
|---|---|---|
| `id` | INTEGER PK AUTOINCREMENT | 单调；读序与淘汰轴的真相源（见 §P1） |
| `actor` | TEXT NOT NULL | 调用者身份 + 来源 IP，形如 `admin@192.168.1.7`；取不到 IP 时 `admin@-`（**不虚构** 127.0.0.1 之类的假值） |
| `action` | TEXT NOT NULL | 稳定动作枚举（`AuditAction::as_str`，snake_case），**不是自由文本**——UI 按它分类筛选，overload 自由文本等于破坏筛选 |
| `target` | TEXT NOT NULL | 作用对象（路径 / agent id / 端口），上限 `MAX_AUDIT_TARGET_BYTES` |
| `scope` | TEXT? | 显式绑定范围（`session:<id>` / `workspace:<id>` / `project:<path>` / `repo:<root>` / `proxy_port:<port>` / `agents`）；NULL = 该请求无显式绑定 |
| `detail_json` | TEXT? | 结构化附加上下文（文件名清单、`allow_escape` 标志等）；NULL = 无。上限 `MAX_AUDIT_DETAIL_BYTES` |
| `created_at` | TEXT NOT NULL | RFC3339 UTC，与其余 `*_at` 列一致 |

**`idx_audit_log_created` 不是读口的索引**（2026-09-27 独立审查指出原注释误导）：读口 `GET /settings/audit-log` 是 `ORDER BY id DESC`——`id` 即插入序即新近度，SQLite 用普通 rowid 扫就满足，不走该索引。它服务的是**排查路径**「T1 到 T2 之间发生了什么」，那时 `created_at` 是唯一可用的键。保留它，但别以为删掉不影响读口。同理，读序与淘汰轴一律以 `id` 为准而非 `created_at`：同一秒内多条记录的 `created_at` 相同，它不是全序。

**`actor` 为什么带 IP**：OmniTerm 是单人工具，JWT `sub` 恒为 `"admin"`（`auth::create_token`），只写身份标识等于每条记录都一样，回答不了「谁动的」。故 actor = `admin@<来源 IP>`：**直接暴露**（无反代）时，多设备登录 / 误操作 / 被入侵三种场景下 `admin@192.168.1.7` 与 `admin@<外网IP>` 的区别就是全部信息量；scope 进一步回答「对哪个会话/工作区动手」。

**重要边界（勿夸大）**：**反代部署下 actor 的区分度归零**。`ConnectInfo` 给的是**直连对端**——经过 nginx/Caddy 时它是反代容器/进程的地址，所有客户端看起来同一个 IP，actor 退化为常量。真实客户端 IP 只在 `X-Forwarded-For` 里，而 OmniTerm 全链路（含 `src/proxy/` 的 `X-Forwarded-For` **写出**侧）**没有任何一处读它**。这是刻意的不信任：XFF 可被客户端伪造，读它等于把审计的「谁」交给可伪造的头。要恢复反代下的区分度，须由反代层保证「XFF 只由可信代理追加」并有额外校验，属独立方案，未实施。

files 侧 scope 记 **id 而非路径**：worktree 会移动、session cwd 会漂移，id 才是稳定标识（`files.rs::scope_from_query`，三个绑定都没有时不记——`workspace=default` 的隐式路径是兜底分支而非显式绑定）；且路径已经进 `target`，scope 再放一遍是冗余。git push 是例外：repo 根本身即 target，scope 用同一值。

**写入点清单与收敛（AGENTS §7①）**：全部敏感操作经 **`audit::record` 这一个函数**落库，**禁止任何 handler 自己拼 SQL**——同一写入逻辑散在 ≥2 处必然漂移，这正是历史上「安全机制实现后未接入链路」的根因。

| 写入点 | 位置 | action | scope |
|---|---|---|---|
| 文件写 | `api/files.rs::write_file` | `file_write` | `scope_from_query` |
| 文件删 | `api/files.rs::delete_file` | `file_delete` | 同上 |
| 文件上传 | `api/files.rs::upload`（一个请求多文件记**一条**） | `file_upload` | 同上 |
| git push | `api/git.rs::git_push` | `git_push` | `repo:<root>` |
| agent 增/改/删 | `api/agents.rs` 三个 handler | `agent_create` / `agent_update` / `agent_delete` | `agents` |
| 代理端口首访 | `proxy/mod.rs::dispatch_proxy` | `proxy_access` | `proxy_port:<port>` |
| 代理请求拒绝 | `proxy/mod.rs::dispatch_proxy`（策略拒绝分支） | `proxy_denied` | `proxy_port:<port>`；仅 auth 开启时写，按 `(port, reason)` 首见去重、上限 256 |
| 代理配置变更 | `api/settings.rs::set_proxy_settings` | `proxy_settings_changed` | 无（target=`proxy`，detail 记 enabled/mode/allowed_ports；相同值 no-op 不记） |
| 登录成功 | `api/auth.rs::login` | `auth_login` | 无（target = 账号名） |
| 设置密码 | `api/auth.rs::setup` | `auth_setup` | 同上 |
| 登出（仅有效 token） | `api/auth.rs::logout` | `auth_logout` | 同上 |
| 修改密码 | `api/auth.rs::change_password` | `auth_password_change` | 同上 |
| 修改用户名 | `api/auth.rs::change_username` | `auth_username_change` | 同上（detail 记旧名） |
| 登录限流触发 | `api/auth.rs::reject_bad_credentials` | `auth_rate_limited` | 每 IP 每窗口 ≤1 条 |

**auth 类动作的三条决策**（2026-10-11，见 `docs/dev/plans/2026-10-11-auth-audit-logging.md`）：① 成功类 target 一律写当时账号名——`auth_username_change` 写新名、detail 记旧名（单账号下 target 回答「谁登录 / 哪个账号被改动」）；② `auth_logout` 仅当请求携带**有效 token** 才记——`/auth/logout` 是公开端点（无 `require_auth_mw`），无条件记录会让攻击者用 1000 次无认证请求刷穿滚动上限、冲掉整张台账；校验在 `token_version + 1` 之前执行（bump 后旧 token 立即失效）；③ `auth_rate_limited` 是**限流类聚合动作**——不是逐次失败，而是 `LoginGuard::record_failure` 返回「失败计数首次到达阈值」的聚合信号，写入频率被钉在每 IP 每窗口 ≤1 条；逐次登录失败刻意不记（公开端点写放大，且同样可被无认证灌量，见该计划「不纳入范围」）。

**代理拒绝审计的例外（2026-10-26，P4）**：`proxy_denied` 是继 `auth_rate_limited` 之后第二个「失败类」动作，防刷屏边界为三重：① 仅 `auth_enabled=true` 时写（auth 关闭时整个服务匿名，拒绝事件可被无限灌量）；② 按 `(port, reason)` 首次出现去重（`ProxyDenyLog`，容量 `MAX_TRACKED_PROXY_DENIALS=256`）；③ 拒绝路径不写 `proxy_access`、不进首访登记。认证态下一个进程生命周期最多新增 256 条拒绝行。配置变更 `proxy_settings_changed` 只在成功且非 no-op 时记一条。

**读操作刻意不审**：热路径（list/read/search）每次请求都写一条是纯写放大，且「谁看过什么」对事后追查的增量价值远低于「谁改了什么」。

**代理的特殊性（无原子开通事件）**：其余动作都有确定的「开通」语义（handler 成功返回），代理没有——`/proxy/{port}` 是 catch-all，任何被白名单放行的端口**首次被访问即打通**，没有独立的「开启端口」调用可供插桩。故审计只能记「端口首次被访问」，用 `ProxyState::audited_ports`（`PortAuditLog`：`HashSet` 去重 + `VecDeque` 记序）**按端口去重**——不做这个去重的话，反代流量（一个 dev server 的每次请求都过 catch-all）每次请求都写一条 audit 行 = 写放大（§P1）。`insert` 返回 `true` 才落库。**登记表有界**：`MAX_TRACKED_PROXY_PORTS=4096`（白名单范围 3000..=65535 共 62536 个，4096 覆盖任何真实形态且把内存钉在 KB 级），超限淘汰最早登记者；被淘汰端口再访问会被当成「首次」补记一条——这是「有界内存」与「不漏记」之间取前者（内存无界是 §P1 红线，重复一条只是噪音）。**策略校验在前、首访登记在后**：被策略拒绝的端口不进首访登记表；P4（2026-10-26）起拒绝路径另写 `proxy_denied`（认证态 + `(port, reason)` 去重 + 256 上限），与首访审计互不污染。

**agent detail 只记 env 键名不记值（§S3）**：env 是 `KEY=VALUE` 形式，value 可能含密钥，detail 只留 `{"command":…, "env_keys":[…]}` 的键名。**但不要把这句读成「detail 绝不会含凭据」**：`command` 是自由文本、原样落库，`agent --token=sk-…` 这类形态会把凭据写进 detail。这是刻意不做的通用掩码——单人工具自己输入自己看，为它加 flag 值脱敏属过度设计；若将来 agent 配置支持共享/导入，必须补掩码。同理，agent 配置决定后续每条会话 spawn 什么进程、注入什么环境，改动它是「未来所有会话的行为」变更，故三个动作全审。

**§P1 双上限**（只限一端等于没限：上限维度必须匹配真实增长维度）：

| 维度 | 常量 | 超限策略 |
|---|---|---|
| 条目数 | `MAX_AUDIT_ROWS=1000` | 每次插入后滚动删最旧（按 `id` 升序删超出量） |
| 单条 `detail_json` 字节数 | `MAX_AUDIT_DETAIL_BYTES=2048` | 按**字符边界**截断 + **显式追加**可解析省略字段 `,"__omitted_chars__":N}` |
| 单条 `target` 字节数 | `MAX_AUDIT_TARGET_BYTES=1024` | 按字符边界截断 + 尾部标注 `…(truncated N chars omitted)` |

- **修剪放在插入之后**，删除量按「当前总数 − 上限」算：先删后插在并发两路同时到上限时会各删一次再各插一条 ⇒ 超出上限一个并发数；放在插入后且删除量与插入顺序无关，收敛回上限。常态零成本——未超限时 query 直接返回不 DELETE。
- **按 `id` 删而非 `created_at`**：同一秒内多条记录的 `created_at` 相同，按它删会不确定地漏删/多删。读序同样用 `ORDER BY id DESC`（索引 `(created_at DESC, id DESC)` 只作同秒并列时的确定性 tiebreaker）。
- **静默截断是禁止的**：截断必须让下游能区分「本来就短」与「被剔了」——故省略量一律显式落库，且截断按字符边界切（字节索引切在多字节字符中间即 panic，与 `scrollback.rs`/`turn_accumulator` 同一类教训）。
- 取 1000 条的依据：本表只收低频高危动作，正常使用一年远达不到此量（1k × ~300B ≈ 300KB）；真到量说明使用模式异常，那时该看的是「为什么」而不是把上限调大。

**读口有界（§P5：无界数据源的每个出口都要限）**：`GET /api/v1/settings/audit-log`（受保护）经 `effective_read_limit` 收敛 `?limit=`——缺省 50（`DEFAULT_AUDIT_READ_LIMIT`）、硬顶 200（`MAX_AUDIT_READ_LIMIT`）、**非正数收敛为 1**（不得变成「返回空」也不得 panic）。收敛而非拒绝：读口无副作用，超限请求不该报错。

**两条边界决策**：

1. **只记成功操作**：全部写入点只在业务操作成功之后调 `record`。失败的操作没有改变系统状态，「谁试过但没成功」对事后追查的增量价值低于它的复杂度（每个 handler 的错误分支都要再插一次调用，极易漏）。翻盘条件：若将来要审失败尝试，应作为**独立动作**（`*_failed`）统一加，**不要**在部分写入点加、部分不加——那会让「没记录」变成歧义信号（到底是没试还是试了失败？）。
2. **审计写失败只 warn 不阻断业务（§S2 边界）**：`record` 写库失败 `tracing::warn!` 后返回，**不向上传播**——调用方不得因为审计失败就改变业务响应。审计是观测手段，让「查不到痕迹」升级为「功能不可用」会诱导调用方绕过审计（去掉那次调用）。也不 `Result::ok()` 静默吞掉：warn 就是留给运维的痕迹（§S2：要么上抛到有意义的边界，要么记日志 + 显式降级，不掩盖根因）。

**不提供删除/清空接口**：入口只有读，清理只由 `MAX_AUDIT_ROWS` 滚动负责。加「清空日志」API 等于给攻击者（或误操作）一个销毁痕迹的入口。

## File watcher（`src/api/files_watch.rs`）

`GET /api/v1/files/watch`（SSE）实时推送工作区目录变更。inotify（Linux）递归 watch：

- **watch 树手动递归注册**（2026-08-16 修复）：notify 的 `RecursiveMode::Recursive` 内部 `WalkDir` **不跳过任何目录**——项目含 node_modules 时会把整个依赖树注册进 inotify（实测 OmniTerm-dev 项目 1 万+ watch），且 notify 8.2 在该规模 + 持续事件下 `handle_inotify` 内层 `read_events` 循环饿死 mio poll：`notify-rx` 线程 100% CPU、高频分配致堆膨胀（正式版 RSS +5MB/s 到 7GB 的根因）。现改为 `collect_watch_dirs`（walkdir `filter_entry` 剪枝，跳过 node_modules/.git/target/隐藏目录）对根目录 + 非 ignore 子目录逐个 `NonRecursive` 注册；新目录经 `new_dir_tx` 通道由消费循环补注册。`should_ignore` 只过滤事件、**不减少注册**——它从「回调过滤」提升为「注册剪枝」双重把关。
- **生命周期**：每请求一个 watcher（1 inotify fd），SSE 断开即 drop（`shutdown_rx` Disconnected 检测，`spawn_blocking` 内 250ms 轮询）。
- **事件去抖（ADR-6）**：SSE generator 侧 100ms 窗口按 `(kind, path)` 去重合并后批量下发，消除「单次保存的 N 个 Modify → N 次前端全量 list」的请求放大；合并缓冲 `MAX_PENDING=256` 超限或 `broadcast(64)` Lagged 时，统一下发单条 `resync`（`{"kind":"resync","path":""}`）让前端全量重同步。前端对 `resync` 天然生效（任意事件触发一次全量刷新）；前端另有 500ms 刷新防抖（`FileManager.tsx`），把一次操作残留的多条事件收敛为一次 `list`。
- **有界性**：事件 → 有界 `broadcast(64)`；watch 目录列表有界于实际业务目录数（剪枝后）；去抖合并缓冲 `MAX_PENDING=256` 有界 + 超限降级。

## Port-forward proxy（`src/proxy/`）

`/proxy/{port}/{*path}` 把浏览器请求转发到宿主机 `127.0.0.1:{port}`，让机器 A 的浏览器经跑在机器 B 上的 OmniTerm 访问 B 的 localhost 服务（如 dev server）。设计见 `docs/dev/plans/2026-08-13-port-forward-proxy.md`（D1-D6）。

- **路由**：单一通配符 `/proxy/{*path}`（不拆 `{port}` + `{*rest}` 两条——axum 0.8 的 `{*rest}` 不匹配空剩余），handler 从通配符首个路径段解析端口，剩余路径取 `OriginalUri` 未解码原始路径（`strip_prefix("/proxy/{port}")`）。
- **安全边界（D2）**：目标 IP 永远硬编码 `127.0.0.1`，绝不从 path/header/query 解析地址。端口白名单 `3000..=65535` − 黑名单常量表（3306/5432/6379/27017/11211 + Consul 8500-8503 + ES 9200-9300）− 自身监听端口（`args.port` 经 `AppState.proxy.self_port` 注入，防回环）。路由挂 `require_auth_mw`（auth 开启时）；转发前按前缀谓词剥离**全部实例变体**的 token cookie（`omniterm_token` / `omniterm_token_dev` / …，见「认证与鉴权」的实例隔离——只剥自身键位会把同 host 下别的实例的 JWT 泄漏给上游）。
- **有界性（D5）**：请求体 `to_bytes` 上限默认 2MB（与 axum DefaultBodyLimit 一致），经 `--proxy-max-body` / `OMNITERM_PROXY_MAX_BODY`（`ProxyState.max_request_body`）可调大以支持大文件上传；响应 `Response::chunk()` + `unfold` 流式回写不 collect；WS 每方向 `mpsc(64)` 有界，满则拒新数据 + warn。
- **Header 重写（D6）**：请求侧 Host→`127.0.0.1:{port}`、剥离 hop-by-hop、剥离 **Accept-Encoding**（防上游返回 gzip 压缩体——reqwest 未启用自动解压，压缩字节经重写转码会被破坏，浏览器 `ERR_CONTENT_DECODING_FAILED`；强制明文 + 回环传输压缩收益可忽略）、WS 握手 Origin→`http://127.0.0.1:{port}`、Cookie 剥离 token；响应侧丢弃 Content-Length 改 chunked、`Set-Cookie` 剥离 `Domain=localhost` 并补 `/proxy/{port}` Path 前缀、`Location` 相对化（绝对路径/本机 URL→`/proxy/{port}/x`，外部 URL 不动）。
- **`X-Forwarded-*`（2026-08-15 补全，D6 声明但此前未实现）**：请求转发前补 `X-Forwarded-For`（已有链则逗号追加客户端 IP，无则新建；客户端 IP 经 `ConnectInfo` 从请求 extensions 提取，纯函数签名带 `client_ip: Option<IpAddr>`）、`X-Forwarded-Proto`（缺失补 `http`）、`X-Forwarded-Host`（缺失取**原始** Host，即浏览器访问的 Host，而非重写后的 `127.0.0.1:{port}`）。**已有值保留不覆盖**——外层 nginx 等可能已带 `https`/真实 Host，覆盖会误导上游（见「多实现差异」）。
- **响应体重写（绝对路径 SPA 兜底）**：`text/html` 的 `src`/`href`/`srcset`/`action`/`poster` 属性、`text/javascript`（及 `application/javascript` 等）的 `"/api/`、`'/api/`、`` `/api/ `` 字符串字面量，统一补 `/proxy/{port}` 前缀。上限 HTML 4MiB / JS 16MiB，超限放弃重写、已读头部拼回流前部继续流式透传。重写是**全局一致**的——请求路径与 `===`/`includes` 比较字面量同步带前缀，比较逻辑不失真；外部 URL（`https://…`）、协议相对（`//cdn…`）、相对路径、已带 `/proxy/` 前缀的不动。见「响应体重写与绝对路径 SPA」小节。

### 运行时安全策略与审计（P4，2026-10-26）

P4 把端口策略从编译期常量提升为可运行时收窄的配置，并补齐拒绝/配置变更审计。**硬边界不随设置变化**：目标 IP 恒 `127.0.0.1`，`3000..=65535` 下限、`DENIED_PORTS`/`DENIED_PORT_RANGES`、自身监听端口排除始终生效；设置只能**进一步收窄**。

- **settings key**：`proxy_enabled`（`'1'`/`'0'`，缺失/脏值按开启，保持既有部署行为）、`proxy_port_mode`（`default`/`allowlist`，缺失/脏值回退 `default`）、`proxy_allowed_ports`（JSON 数组，最多 `MAX_PROXY_ALLOWED_PORTS=64` 条）。`allowlist` + 空清单 = **全拒**（fail closed）。
- **策略对象**：`ProxyPolicy`（enabled + mode + 去重升序 `BTreeSet`）启动时由 `api::settings::load_proxy_policy` 加载进 `ProxyState.policy: Arc<RwLock<ProxyPolicy>>`；热路径只读快照（`decide` 返回 `Copy` 的 `Allowed|Disabled|PortDenied`），**不查 DB、锁不跨 await**。PUT 严格校验（非法 mode、超上限、<3000、黑名单/黑名单段、自身端口一律 400）→ 事务写三 key → 整体替换内存快照 → 审计；与当前快照相同为 no-op（不写库、不审计）。GET 返回内存中的**生效策略**（绕过 API 直接改 DB 不会热更新，需重启；升级后首次启动以 DB 为准）。
- **入口矩阵**：`dispatch_proxy` 是策略、首访审计与 WS Origin 校验的**唯一关卡**：
  - 路径前缀 HTTP/WS：`require_auth_mw` → `dispatch_proxy`。
  - 子域名 HTTP/WS：`proxy_host_mw` 解析 Host → `verify_request` **先鉴权** → 归一化 URI → 提取 `WebSocketUpgrade` → `dispatch_proxy`。子域名 WS 不再直连 `ws::relay`（2026-10-26 前的结构缺陷：该分支绕过策略、首访审计与 Origin 校验）。
  - 顺序统一为 **401（未认证）先于 403（策略拒绝）**，不再通过状态码差异暴露端口策略。
- **审计**：`proxy_access`（放行端口首次访问，4096 有界去重）保持原语义，子域名 WS 现在也计入；`proxy_denied`（disabled / port_not_allowed，仅 `auth_enabled=true` 时写、按 `(port, reason)` 首见去重、上限 256，防匿名灌量冲掉台账）；`proxy_settings_changed`（PUT 成功且非 no-op，target=`proxy`，detail 记录 enabled/mode/allowed_ports）。审计失败只 warn，不影响代理响应。
- **已打开连接**：关闭开关/收紧清单只影响**新的**代理请求与 WS 握手；既有 WS relay 不会被强制断开（与「配置即时生效」的预期一致，重连时自然被拒）。
- **前端联动**：`/system/info` 返回 `proxy_enabled`；关闭后前端不再把 localhost 链接重写为代理 URL（见 `frontend.md`「localhost 链接重写」）。

### 子域名 Host 路由（`{port}.{base}`，D1 翻盘）

路径前缀无法代理**绝对路径资源**的 SPA（Vite `/@vite/client`、Next.js `/_next/*` 会绕过 `/proxy/{port}/` 前缀直达 omniterm-host 而 404）。配置 `--proxy-domain <base>`（env `OMNITERM_PROXY_DOMAIN`）后启用子域名方案：

- **入口**：最外层 middleware `proxy_host_mw`（仅 `base_host` 配置时挂载，先于 CorsLayer/TraceLayer/Router/fallback），`parse_proxy_host` 精确匹配 `{纯数字}.{base}`（可带 `:{listen_port}` 后缀，大小写不敏感，IPv6 字面量 `[::1]:8080` 按 `]` 结尾判别不误剥端口），命中即代理、否则放行。**子域名不走路由层 `require_auth_mw`，须在 middleware 内显式鉴权**（`verify_request` + `ConnectInfo`），否则 auth 开启时成开放代理。子域 Host 恒为 `{port}.{base}`（非回环字面量）→ 永不命中本地免密，只认 token。**鉴权在策略之前**（P4，2026-10-26）：未认证请求统一 401，不暴露端口策略；策略/首访审计/Origin 校验统一交给 `dispatch_proxy`。
- **WS**：middleware 在鉴权后统一提取 `WebSocketUpgrade`（非升级请求为 `None`）并调用 `dispatch_proxy`——**不再直连 `ws::relay`**。WS 入口的 Origin 校验（CSWSH 防御）与路径前缀共用 `dispatch_proxy` 内同一判据（`crate::ws::origin_matches_host`）：浏览器发起的 WS 必带 Origin，Origin 的 host 与请求 Host（均忽略端口）不一致即 403；无 Origin（curl/原生 WS 等非浏览器）放行——CSWSH 只能由浏览器触发。参考 code-server `ensureOrigin`。**relay 收尾发送 Close 帧（2026-08-15）**：任一侧结束（EOF/Close）时 abort 读侧后，写侧收到队列 channel 关闭会把残留的 Close 帧发完再自然退出（有界 2s 超时兜底），上游/客户端不再干等连接超时；此前直接 abort 写侧导致 Close 来不及发出。
- **鉴权 cookie 跨子域名**：登录/登出的 token cookie 在启用子域名且 base 为合法带点域名时加 `Domain={base}`（`src/api/auth.rs::token_cookie/clear_cookie`），使 `{port}.{base}` 子域名能携带 cookie 通过鉴权；**base 为 IP / localhost / 无点单标签域名时不设 Domain（host-only）**——浏览器规范要求 `Domain` 必须含点，`Domain=192.168.5.216` 会被直接拒绝导致子域名鉴权永久失效（2026-08-15 防御，参考 code-server `getCookieDomain`）；未启用子域名时维持 host-only。
- **前端**：`/system/info` 返回 `proxy_domain`，前端 `rewriteLocalUrl` 据此生成 `{port}.{base}` 子域名 URL（见 `docs/architecture/frontend.md`）。
- **DNS 部署（用户侧，非代码）**：局域网 IP 无法子域名（`3000.192.168.5.216` 非法），需用户配置可通配符解析的域名指向 OmniTerm 机器，三选一：局域网 DNS（dnsmasq/pihole `address=/.{base}/{IP}`）、公网 DNS（wildcard A 记录）、hosts 文件（逐端口加）。未配 DNS 则子域名不生效、路径前缀兜底。

### 响应体重写与绝对路径 SPA（路径前缀兜底，2026-08-14）

子域名方案依赖可通配符解析的域名，**局域网纯 IP 直连场景（`http://192.168.5.216:9777`）不可用**；Service Worker 方案需 secure context（HTTPS 或 localhost），局域网 HTTP 也不可用。因此路径前缀形态内置**响应体字节级重写**作为兜底，让绝对路径 SPA（new-api/one-api 等）在纯 IP 场景开箱即用：

- **HTML**（`text/html`）：重写 `src`/`href`/`srcset`/`action`/`formaction`/`poster` 属性值——`src="/assets/x.js"` → `src="/proxy/3000/assets/x.js"`。`href` 分支天然覆盖 `<base href>`（`<base href="/">` → `<base href="/proxy/3000/">`，页面相对 URL 基准改到代理前缀）；`formaction` 覆盖 `<button formaction>` / `<input formaction>` 的提交目标。`srcset` 逗号分隔多项逐个重写（`/a.png 1x, /b.png 2x`）。
- **JS**（`text/javascript`/`application/javascript`/`application/x-javascript`）：重写字符串字面量 `"/api`、`'/api`、`` `/api ``（含无尾随斜杠的 `"/api"`、带 query/hash 的 `"/api?x"`/`"/api#x"`）——`fe.post("/api/card/batch")` → `fe.post("/proxy/3000/api/card/batch")`。regex crate 不支持 lookahead，边界判定用捕获组 + 函数式替换检查 `/api` 后一个字符（`/`、引号、空白、`?`、`#`、`$` 或字符串结束），避免误匹配 `/apix`。不匹配变量拼接、正则字面量、相对路径。
- **边界**:① 超限（HTML 4MiB / JS 16MiB）回退流式透传（已读头部拼回流前部）；② 重写只覆盖「响应体静态内容」，**运行时动态拼接的绝对路径**（如 `"/api" + id`、服务端返回的 URL）覆盖不到，属已知限制；③ 内联 `<script>` 内的字符串不重写（HTML 属性重写只认属性）；④ **压缩体不重写**（2026-08-14 勘误）：reqwest 未启用 gzip feature（`default-features=false`），`chunk()` 返回压缩字节而非明文——`from_utf8_lossy` 转码会损坏 gzip 二进制，重写后响应头仍带 `Content-Encoding: gzip`，浏览器解码失败白屏（`ERR_CONTENT_DECODING_FAILED`）。修复：请求侧剥离 Accept-Encoding 强制上游回明文（主），响应侧 `Content-Encoding` 非空时跳过重写走流式原样透传（双重保险，压缩字节 + 保留编码头浏览器可正常解码）；**`Content-Encoding: identity`（明文标识）/空视为无编码，仍可重写**（2026-08-15，`rewrite_allowed_for_encoding` 纯函数判定，旧 `is_none()` 判断会把 identity 当非明文误跳过）；⑤ **SPA 客户端路由适配 = basename 注入**（2026-08-15 二次勘误）：早期尝试在 HTML 内联 polyfill 劫持 `Location.prototype.pathname` 失败——Chrome 的 `Location` 是 [LegacyUnforgeable] 特殊对象（实例属性 `configurable: false` 不可重定义，prototype 劫持不影响实例）。正确方案是 **JS 重写注入 React Router v7 `basename`**：匹配 `<BrowserRouter future={{v7_startTransition,...}}>` 特征（`v7_startTransition` 是 v7 独有配置项），在 props 开头注入 `basename:"/proxy/{port}"`。React Router 自动剥前缀匹配路由（`/proxy/3000/console` → `path:"/console"` 命中）、Link 生成带前缀 href、navigate 自动加前缀；无此特征的 SPA（v6 及以下、Vue Router 等）不注入，维持原行为（仍是 404，见计划已知限制）；⑥ **Vite 8 preload helper 依赖路径**（2026-08-15）：Vite 8 产物 `k9r=function(e){return"/"+e}` 把 mapDeps 相对路径（`assets/x.js`）硬编码成根绝对路径（`/assets/x.js`），绕过 `import.meta.url` → 反代下 preload `<link>`/动态 import 请求根路径返回 SPA fallback 的 `text/html` 而报 module script MIME 错误。JS 重写把该特征改写为 `return"/proxy/{port}/"+e`；老 Vite（`new URL(d, import.meta.url)`）天然带前缀不命中。
- **全局一致重写保证比较逻辑自洽**：请求路径字面量与 `===`/`includes` 比较字面量同步带前缀（如 new-api 的 `Y==="/api/ratio_config"`），故不破坏应用内路径判定。

### 多实现差异（AGENTS §8）

反向代理的「协议」= HTTP/WS，被无数 dev server 实现满足，不得以某一种（如 Vite）行为推断全部：

| 维度 | 差异 | 兜底 |
|---|---|---|
| 绝对路径资源 | Vite（`/@vite/client`、`/src/main.tsx`）、Next.js（`/_next/...`）用绝对路径，绕过 `/proxy/{port}/` 前缀直达 omniterm-host 而 404 | 路径前缀下 **HTML/JS 响应体重写兜底**（HTML 属性 + JS `/api/` 字面量加前缀，见上）；**子域名方案（`{port}.{base}`）根治**——浏览器对绝对路径的解析天然落到子域名 Host 上（D1 翻盘已实施，见上）；两者适用场景不同：子域名需可通配符解析域名，重写兜底覆盖局域网纯 IP |
| JS 运行时动态拼接路径 | 部分 SPA 用 `"/api" + id` 拼接、服务端返回 URL、axios 封装函数内拼 baseURL | 响应体重写覆盖不到，属已知限制（见上小节「边界」）；子域名方案不受此限 |
| WS 子协议 | Vite HMR 用 `vite-hmr`；Socket.IO 自定义；graphql-ws 用 `graphql-transport-ws` | 透传 `Sec-WebSocket-Protocol`，不假设不硬编码 |
| Origin 校验 | 部分 dev server（webpack-dev-server 等）严格校验 Origin；Vite 较宽松 | WS 握手统一重写 Origin 为 `http://127.0.0.1:{port}` 兜底；**入口侧另做 CSWSH 防御**——Origin 的 host 与请求 Host 不一致的 WS 拒绝（2026-09-26 起四入口收敛为唯一真源，见「WS Origin 校验」） |
| `X-Forwarded-*` | 上游可能是外层 nginx/其他反代，已带 `X-Forwarded-Proto: https`、`X-Forwarded-For` 链、真实 `X-Forwarded-Host`；也可能完全没带 | **已有值保留不覆盖**（覆盖会误导上游丢失真实协议/客户端链），缺失才按 OmniTerm 侧值补齐（`Proto: http`、`Host: 原始 Host`、`For: 连接对端 IP`） |
| Cookie 域 | 目标服务可能 `Set-Cookie` 带 `Domain=localhost` 或绝对 `Path` | 响应侧统一重写（D6）；OmniTerm 自身登录 cookie 的 `Domain` 仅对合法带点 base 设置（IP/localhost 保持 host-only，见「子域名 Host 路由」） |

## ACP Module (Phase 3)

`src/acp/` is the ACP (Agent Client Protocol) adapter that turns OmniTerm into a generic agent hub. It is runtime-agnostic — any agent that speaks ACP over stdio ndJSON can be plugged in via an `agents` table row.

Lifecycle:
1. `POST /projects/{pid}/sessions` with `runtime_kind: 'acp'` and `agent_id` → `api::sessions::create_session` resolves the workspace path, loads the `Agent`, calls `AcpClient::spawn_and_connect`, and registers the client in `AcpSupervisor`.
2. `AcpClient::spawn_and_connect` builds an `AcpAgent` transport (`KEY=VALUE` env prefix + command + args), runs `Client::builder().connect_with(transport, closure)`. 其中 command/args 经 `agent_proc::wrap_agent_with_cwd` 生成 `sh -c` wrapper：修正 OS cwd、wrapper 自报 pid，并在 `exec` 前 `unset` 父会话泄漏变量（`pty_io::SESSION_LEAK_ENV_VARS`：`SERVER__PORT` / `SERVER__HOST` / `CODEBUDDY_SERVICE_PROXY_URL` / `CODEBUDDY_GATEWAY_AUTH`）——宿主进程树（如从 codebuddy 会话启动的 OmniTerm）会把「父会话运行态指针」传给新 agent，`SERVER__PORT` 被占用时 codebuddy 启动期 `listen` 报 `EADDRINUSE` 并卡死 `session/new`（2026-10-06 实测 120s+ 无响应，清除后 84ms 成功；同一清单覆盖 pty/tmux/ACP 终端全部派生点，见 `pty_io::startup_leak_env_vars`）。Inside the closure it sends `InitializeRequest` + `NewSessionRequest`, clones the `ConnectionTo<Agent>` (which is `Clone` — channel senders) out via a oneshot, then waits on a shutdown oneshot.
3. Handlers registered on the builder:
   - `session/update` notification → broadcast via `session_update_tx` to all WS subscribers.
   - `request_permission` → `PermissionManager` 登记 pending 并经 WS 推 `permission_request` 帧给前端 banner，由用户点击 `permission_response` 应答。**默认无超时自动应答**（ACP 规范 `Cancelled` outcome 仅限响应 `session/cancel`）；`session/cancel` 时 `AcpClient::cancel` 调 `cancel_all()` 以 `Cancelled` 应答全部 pending（规范 MUST）；WS 重连时重放 pending 事件恢复 banner；审批解决（用户应答 / cancel_all）时经 `resolved_tx` broadcast 推 `permission_resolved{id}` 帧给所有连接——审批可能由其他标签页/设备应答，各连接据此即时清除对应 banner。**无人应答的超时行为由 settings 表 `acp_perm_timeout_mode` 配置（2026-09-21 起，见 `docs/dev/plans/archive/2026-09-21-permission-timeout-modes.md`）**：`abort`（默认，原安全策略）= 超时 cancel + disconnect，回收前写入并广播一条 `role='system'` 的消息告知用户回收原因与请求详情；`auto` = 超时由 `permission.rs::pick_auto_option`（优先级 allow_always → allow_once → reject_once → reject_always → 首个）代替用户应答全部 pending（不 cancel、不杀会话），每笔一条带详情（工具/内容预览/可选项/选中项）的 system 消息；`wait` = 永不超时（权限未决期间连 prompt-stale 定稿也跳过，回合保持等审批语义）。权限弹窗只推给对应会话的 WS 客户端，用户切走即看不到——三种模式到点行动都会落库 + 广播 system 消息兜底（断线期间由 hydrate 补上）。时长档位自 2026-10-01 起为秒制（0=「总是」、30 秒步进至 1 小时），`0` 的语义随模式而变，见下段 API 说明。三种模式的判定统一由 reaper 看护任务执行，唤醒源有两个：定时 30 秒 tick（时间阈值类判定）与**权限请求到达唤醒**（`PermissionTimeoutConfig` 的 Notify，`AcpClient` 在请求登记后触发，绑定见 `attach_perm_timeout`）——`auto + 0`「总是」档据此**到达即应答**，不等 tick（2026-10-09 修复）；settings PUT 写入后同样唤醒以立即重评已有未决请求。
   - `session_info_update` 的 `title` → `acp::title::persist_title` 落 `sessions.agent_title`（与 usage 快照同范式，见「agent 侧会话标题回填」）。
   - **后台任务（AIR `asyncTasks` 扩展）**：initialize 的 `clientCapabilities._meta.jetbrains.air` 声明 `asyncTasks` 后，适配器以 `async_task_spawned` / `async_task_progress` / `async_task_state_update` 广播 Workflow / 后台 Bash 的生命周期。`AcpClient` 用有界注册表（上限 256，超限淘汰最久未更新）跟踪 active 任务；`is_idle_stale` 在任务未结束时返回 false，reaper 不再按 idle 阈值回收 agent（2026-10-19 事故：15 分钟 idle 阈值杀掉了仍在跑的 Workflow）。任务开始/结束落一条 `system.asyncTask.*` system 消息（名称/类型/状态/摘要），刷新后仍可见。**`session/load` 重放期间忽略历史 `async_task_*` 帧**（`AcpClient::load_replay_active` 为在途 load 请求计数 AtomicUsize，覆盖整个请求；用引用计数使并发 load 中先完成者不会提前解除另一条的屏蔽。SDK 2.2 入站通知串行派发、响应前处理完，故无竞态）：Claude 适配器会把历史后台任务通知随 load 原样重放，若当实时事件处理会重复落 system 行 + 广播（正式库 `50f5f430` 实测），还会在加载窗口把已结束任务留在 active 注册表里阻止 reaper 回收；load 返回或失败（Drop guard 递减）后恢复实时处理。未声明该能力的 agent 不发这些帧，行为回退到原 idle 判定——扩展是显式 opt-in（§8 多实现兼容）。
   - `session/list` → `AcpClient::list_sessions`（有界翻页），经 `GET /agents/{id}/acp-sessions` 暴露；该路径用 `spawn_probe`（不发 `session/new`，否则面板往它展示的列表里掺空会话），见「agent 侧会话标题回填」。
   - `terminal/{create,output,wait_for_exit,kill,release}` → `AcpTerminalManager` spawns `tokio::process::Command` children and monitors them with `tokio::select!` racing child exit vs an mpsc kill channel.
   - `fs/read` / `fs/write` → stubs (Phase 3); Phase 4 will plumb them through the existing `fs/` module.
4. `WS /ws/acp/{session_id}` subscribes to the broadcast; client messages `{"type":"prompt","text":…,"images":[{data,mime_type}…]?,"files":[{name,mime_type,size,data}…]?}` and `{"type":"cancel"}` are forwarded to the `AcpClient`。**心跳**：客户端发 `{"type":"ping"}`，服务端无状态回一帧 `{"type":"pong"}`（`AcpClientMessage::Ping` / `AcpServerMessage::Pong`）。间隔与「连续几次无 pong 判半开」的阈值全在前端（`useAcpChat` 的 `HEARTBEAT_*`），服务端不记连接、不起定时器——多一个服务端状态就多一处要收尸的生命周期。存在的理由：空闲连接 ~125s 被隧道/承载网重置（`ResetWithoutClosingHandshake`），且移动端冻结页**不补派 onclose**，前端会握着死 socket 而不自知（`sendPrompt` 静默 return = 用户侧「假死」）。`src/ws/terminal.rs` 的 `ClientControl::Ping`/`ServerControl::Pong` 是同一机制的终端侧定义，但前端终端链路从未发送，目前只有 ACP 侧接线（见 frontend.md）。 Prompt `images` / `files` 是可选 base64 内联附件，遵循管道原则：不限张数/体积/MIME，唯一门禁是整条帧体积 `MAX_PROMPT_FRAME_BYTES`（12MiB，超限回 `message_too_large`）。内容块顺序 Text → Image → Resource(Text, @path) → Resource(Blob, files)：`images` 映射 `ContentBlock::Image`，`files` 映射 `ContentBlock::Resource(BlobResourceContents)`（名义 `file:///{name}` URI，内容由 base64 blob 自包含，agent 不应按 URI 读盘）。用户消息落库的 blocks JSON 只存渲染等价物——图片存缩略图、文件存元数据（name/mimeType/size）、不存原图与文件内容（刷新后 hydrate 还原缩略图与文件名 chip）。服务端推送 `{"type":"capabilities","image":bool,"embedded_context":bool,"agent_delete":bool,"agent_name":string}` 帧（client 就绪/restore 时），后三者来自 initialize 捕获的 `promptCapabilities.image` / `.embeddedContext` / `agentCapabilities.sessionCapabilities.delete`（§8：agent 未声明则前端置灰对应附件卡片、后端二次校验拒绝带该附件的 prompt；两者都未声明时前端不渲染附件入口。`agent_delete` 是「删除会话时顺带抹掉 agent 侧记录」勾选框的门控，见下方「agent 侧记录删除」）。Prompt 文本中的 `@path` 引用（`@` 前须行首/空白，去重上限 8）由 `ws/acp.rs::resolve_at_references` 解析：相对 session `workspace_path` 经 `fs::sanitize_path` 校验后读取（≤64KB 截断，越界/不存在/目录/非 UTF-8 静默跳过），注入 `ContentBlock::Resource`（TextResourceContents，`file://` URI）；agent 未声明 `promptCapabilities.embeddedContext` 时降级为内容内联进 text block（§8）。文件附件**不**走内联降级——二进制无文本形态可降级，未声明该能力时在 WS 层直接拒绝（错误文案 "agent does not support file attachments (embedded context)"）。
5. `DELETE /sessions/{id}` on an ACP session calls `supervisor.dispose` + `AcpClient::shutdown`（shared reference 主动 teardown，不依赖 Arc 引用归零——WS handler 持引用时 `disconnect` 无法消费 self）。teardown 顺序：`alive=false` → `mark_prompt_idle` → 终端子进程回收 → **killpg 杀 agent 进程组** → 优雅 signal → abort 兜底。killpg 是主路径、signal 是优雅收尾：`agent-client-protocol` 不把子进程句柄交给调用方，杀进程原本只依赖 crate 内部 task_actor 结束后 `ChildGuard::drop` 的 killpg，而连接 poll 卡死时该路径永远走不到（2026-09-21 CPU 尖峰事故，见 `docs/dev/plans/archive/2026-09-21-acp-agent-connection-cpu-spin.md`）。pid 由 spawn 时的 wrapper `echo $$ > <pid 文件>` 自报（`/proc` diff 兜底），进程组击杀与 abort 的实现见 `src/acp/agent_proc.rs`；abort 连接任务只做本地清理——`ChildGuard` 归 crate task_actor 所有，abort 杀不了 agent 进程。

#### agent 侧记录删除（`?delete_agent_side=true`）

请求 agent 删除**它自己那份**会话记录（ACP `session/delete`）。2026-10-09 起为
**两段式**（立即报已删、稍后补报 agent 侧结果）：`DELETE /sessions/{id}` 只做本地
清理并在需要临时拉起时立即返回 `pending`，agent 侧由客户端随后调
`DELETE /agents/{id}/acp-sessions/{acp_session_id}?cwd=<会话 workspace_path>`
补做并补报——秒级的 spawn 握手不再拖住删会话的响应（实测 opencode：第一段 4ms
返回 `pending`，第二段 0.84s 返回 `deleted`）。无服务端状态（不做 job 表 / 轮询 /
推送通道）。

响应体 `agent_side` 四态（**协议稳定值**，改名等于改前端契约）：

| 值 | 含义 |
|----|------|
| `not_requested` | 未带 query（或非 acp 会话）——什么都没做 |
| `deleted` | agent 确认删除（RPC 成功；**软删还是硬删由实现决定**，不等于文件已删） |
| `skipped` | 请求了但没删成：agent 未声明能力 / 临时拉起失败 / RPC 失败（WARN 留痕） |
| `pending` | 进程不驻留、本请求内**不做** agent 侧删除——客户端需带会话行上下文补发上述端点（两段式第二段） |

链路（`cleanup_session_runtime` 的 acp 分支）与硬约束：

1. **顺序与分工不可换**：进程仍驻留 → `dispose → session/delete → shutdown` 就地完成
   （亚秒级，省一次 spawn），RPC 必须在 agent 子进程**还活着**的窗口内发（这也是
   「先 shutdown 再删」这类改法会静默失效的原因）；进程不驻留（已释放 / 被 reaper
   回收 / 后端重启 / 连接已死）→ 本请求返回 `pending`，由第二段端点
   （`api/agents.rs::purge_agent_acp_session`，复用
   `api::sessions::delete_agent_side_record_via_ephemeral_spawn`）**临时拉起一个短命
   agent 进程**补发 `session/delete`（不注册 supervisor，spawn 与 RPC 各 15s 预算
   `EPHEMERAL_AGENT_TIMEOUT`），随后立即收尾。勾选即承诺——不让用户「先恢复会话再删」
   地自己跑一趟；`session/delete` 按 id 生效、不要求是创建该会话的那个进程
   （opencode / pi-acp 实测）。第二段的 `cwd` 与会话创建/恢复同源
   （`workspace_path`，agent 侧按 cwd 组织会话历史），由前端从会话行带回——行已删，
   服务端取不到；缺 `agent_id` / `acp_session_id` / `workspace_path` 时前端直接按
   `skipped` 上报（不请求）。第二段端点的前置错误走 HTTP 码：agent 配置不存在 404、
   `cwd` 非目录 400；能力/拉起/RPC 失败仍是 200 + `skipped`（best-effort）。
2. **能力 gate，不盲发**：判据是 initialize 响应里
   `agentCapabilities.sessionCapabilities.delete` 的存在性（marker 空结构，存在即支持），
   由 `AcpClient::supports_delete_session()` 持有并随 `capabilities` 帧下发前端；临时拉起
   的兜底连接同样以**本次** initialize 现场探明（比任何缓存都诚实）。未声明的
   agent（实测 codebuddy 连 `session/list` 都回 `-32601`）一律跳过——盲发会让
   `method not found` 与真失败混为一谈，无法对用户如实交代。**不落库**：agent 配置可改、
   版本可升，缓存的能力列会撒谎（计划 D3）。
3. **best-effort，不阻断删除**：RPC 失败只 WARN，omniterm 侧记录照删，结果如实回报给
   前端（`skipped` 必须展示「未能删除」而非「已删除」——宁可漏删，不可谎报已删）。

判据逻辑抽成纯函数 `plan_agent_side_delete(requested, supports_delete_session)`
（`src/api/sessions.rs`），三条「不发送」分支（未勾选 / 会话行无 `acp_session_id` /
agent 不支持）不依赖活连接即可单测；第二段端点的前置错误（agent 不存在 404 / cwd
非法 400）单测覆盖。多实现行为差异（opencode / pi-acp / omp / codebuddy
的实测对比，含「pi-acp 的 `session/list` 不列新建会话，不能拿它验证删除」这一反例）沉淀在
`docs/reference/acp-protocol-reference.md` §17.3。

前端「同时永久删除 agent 侧会话记录」勾选框（`ConfirmDialog` 的危险型 checkbox）判据
见 `frontend/src/components/Sidebar/agentSideDelete.ts`：**唯一禁用原因是「agent 已知
不支持」**——能力未知（本浏览器从未连过该会话）与进程已释放都可勾选，后端会现场拉起探明
并补删（2026-10-09 行为变更，见计划勘误 E-7/E-8；旧行为是「未知 / 已释放一律禁用并提示
先恢复会话」）；用户的选择记在 `localStorage.omniterm_delete_agent_side`（首次默认不勾选
——不可逆的附加删除不替用户决定），仅在删除成功后写入。删除确认后确认层**立即关闭**
（单条会话为锚定气泡，批量仍为 Modal）、请求
转后台（单条与批量，见计划勘误 E-10），`pending` 由 `resolvePendingAgentSide` 补发并补报
（E-11），失败/缺上下文降级为 `skipped`。项目级联删除**不**代发（一次删整项目
属于可能误删的大动作，见计划 §2「不做」）；归档也**不**代发（归档要保留历史供只读查看）。

6. `DELETE /projects/{id}` 先取该项目下全部 session 的 `id`/`tmux_session_name`/`runtime_kind`，逐个调用 `api::sessions::cleanup_session_runtime`（acp → dispose + `shutdown`；tmux → `activity_monitor.remove_session` + `tmux::kill_session`），再删 `sessions`/`projects` 行——**删库不等于杀进程**，直接 `DELETE FROM sessions` 会让 psmux/tmux 会话与 agent 子进程残留（2026-08-04 修复）。`reaper` 空闲回收与手动 `release` 同样走 dispose + `shutdown`，保证 supervisor 移除与进程死亡同步（Sidebar `acp_process_alive` 才不会与实际进程存活脱节）。

### 流式消息后端权威持久化（turn accumulator）

消息真相源在后端，不依赖前端页面保活。`AcpClient` 持有 `accumulator: Arc<TurnAccumulator>`，在 `spawn_and_connect` / `spawn_and_load` 两处 `on_receive_notification` 回调（运行在 ACP 连接任务上、**不依赖任何 WS 客户端存活**）内喂入每条 `session/update`。

- **turn 门控排除重放**：累积仅在 `active` 时进行。turn 只由 `mark_prompt_active()`（用户 prompt 路径）开启，`load_session` 重放从不调用它 → 重放帧结构性地不被折叠。
- **fold**：`active` 时把 `serde_json::value::to_raw_value(&update)` 追加进 `frames`（预序列化 `RawValue`：窗口字节数免手工计量，flush 时只拷贝字节而非重新格式化），从 `AgentMessageChunk` 的文本块提取纯文本累加进 `text`（唯一的轻量提取，非完整分类；`text` 同样有界，见下文「正文列限界」），置 `dirty` 并向 writer 发 `Flush`。**图片帧另行记账**（见下条）。
- **窗口双维度限界**（`MAX_FRAMES=2000` 帧数 / `MAX_BLOCKS_BYTES=128KB` 字节 / `MAX_FRAME_BYTES=64KB` 单帧）：超限从队首淘汰，单帧超限则不入窗（其文本仍进 `text`，而 `text` 自身另有上限，见下条）。字节维度是必须的，不是保险——**单帧大小由 agent 决定，不由我们决定**（§8 实测差异：codebuddy 每个 `tool_call_update` 只带 1 字符增量内容，却在每一帧里重复携带完整 `rawInput`，实测 4.5KB/帧，>97% 是同一份副本；opencode/ccb 未观察到此行为）。仅限帧数时 2000 帧窗口曾达 8.7MB 单行，使 `GET /messages` 下发 15MB、切 ACP 会话阻塞约 0.5s。代价：肥帧下结构恢复窗口缩到数十帧，可接受——`text` 保全正文（在其自身上限内），且前端分类器把同 `toolCallId` 的所有 update 折叠成一张卡片，渲染结果几乎不变。
- **图片侧存与快照完整标记（2026-12-14）**：agent 输出图片（`AgentMessageChunk` 的 `ContentBlock::Image`）单帧常远超 `MAX_FRAME_BYTES`（base64 截图/生成图），若照常规窗口处理会被整帧丢弃 → 刷新/重连后的 `turn_snapshot` 与错误路径丢图。现由 `TurnAccumulator` 维护**有界图片侧存**（`MAX_TURN_IMAGES=64` 张 / `MAX_TURN_IMAGE_BYTES=32MiB` 的 `ImageContent.data` 字节双轴，与前端每 turn 图片预算同口径；单帧另限除 data 外包装/元数据 ≤64KiB，侧存总内存上界 32MiB+64×64KiB；先到先得，超限拒新并 debug 日志）：入选的小图帧仍留在常规 `frames`（DB RAW 兜底），被窗口驱逐时移入侧存；超限大图帧直接进侧存；**侧存不进防抖落库**（`snapshot()` 仍只序列化 `frames`，否则每个 tick 重写 MB 级 `blocks`），只在 `turn_snapshot` 时按原始 `seq` 与窗口帧归并。`TurnSnapshot.complete = !truncated`：任何非图片结构帧被超限丢弃/驱逐（或 pinned 告知被淘汰）置 `truncated`；仅图片进侧存不置（快照仍覆盖整轮，前端可安全 cooked 回写）。WS `turn_snapshot{row_id, text, blocks, seq, complete?, omitted_images?}` 的 `complete=true` 即由它而来；`omitted_images` 为被图片预算拒收的张数（>0 才发），前端据此补回合并 `limit` 占位块。WS 连接先用轻量 `is_turn_active()` 判断，空闲会话不构造完整快照；定稿时清空侧存释放内存。
- **正文列限界（`text`）**（`MAX_TEXT_BYTES=1MiB` 总上限 / `TEXT_HEAD_BYTES=256KiB` 头部 / `TEXT_MARKER_MAX_BYTES=96` 标记预留 / 余下为尾窗）：**过去 `text` 是故意留的无界兜底，那本身就是缺口**——兜底路径不会因为叫兜底就不增长（实测单行 9,150,950 字符，所在会话只有 19 条消息），而每次防抖 flush 都重写整列，无界正文即 O(n²) 写放大（§P2）。超限策略是**头尾保留 + 中段显式标注**：渲染值为 `头部 + …（已省略 N 字符）… + 尾部`。三个不能简化的约束：（a）头部一旦封口就永久冻结，因为 UTF-8 边界会让它停在预算之下几字节，续填会把更新的文本插到更旧的文本之前；（b）尾窗按 1/4 预算的块摊还修剪，修剪到恰好等于预算则此后每个 chunk 都要 memmove 整个尾窗（又一个 O(n²)）；（c）单个 chunk 自身超预算时先裁再入缓冲，否则内存峰值等于 chunk 大小、上限形同虚设（与 `MAX_FRAME_BYTES` 存在的理由同构）。切割一律走 `floor_char_boundary` / `ceil_char_boundary`——切在多字节字符中间会 panic，而这段代码跑在 ACP 连接任务上，会折断整条连接。**对前端的影响**：`ChatView.tsx` 的 `toChatMessages` 在 blocks 解不出结构时会回退到 `text`，所以兜底文本在超长正文下**可能不完整但一定可读**（标记是给人看的，不是内部哨兵）。
- **blocks 列格式**：streaming 与 complete 行的 `blocks` 都存**原始帧包裹** `{"v":1,"frames":[<update>,...]}`（`finalize` 只翻 status，不重写 blocks）；前端复用现有 TS 分类器还原成结构化 blocks，杜绝 Rust 侧重复分类逻辑（AGENTS.md §8 / 禁 Copy-Paste）。cooked `ContentBlock[]` 数组用于 user 图片消息、**turn 结束后的回写**（assistant 行也可能含 `{type:'image'}`——agent 输出图片的缩略图；超预算时是 `{data:'', omitted:true}` 占位块，见 frontend.md「Agent 输出的图片」）、`load_session` 重放写回、legacy 行、**`role='system'` 的系统消息行**（`[{type:'system',label,detail?,noticeId?}]`——`label` 为 i18n key（2026-08-18 起的历史数据是中文原文，前端未命中 key 时原样显示），`detail` 为可选结构化详情（权限超时行动的请求工具/内容预览/可选项/选中项，2026-09-21 起），`noticeId` 为 mid-turn 内联告知的去重 id，见下条；migration `20260818_chat_message_role_system.sql` 放宽 CHECK 约束后由 reaper 权限超时行动写入）——判别：数组=cooked，对象含 `frames`=原始帧。前端 `messagesToSyncPayload` 过滤 `user|assistant`，system 行从不被前端回写（后端行即真相源）。
- **mid-turn SYSTEM 告知内联（2026-10-18）**：assistant 行是**一 turn 一行**，`created_at` 固定在 turn 起点；权限超时等 mid-turn 告知若只落独立 system 行，hydrate 时必然排到整个 turn 之后（实测 15m22s 的 turn 后跟 54 条 system 行）。现由 `TurnAccumulator::append_host_update` 追加一帧合成的 `session_info_update`（`_meta.omnitermSystem{id,label,detail}`）到当前 turn 的**有序帧窗口**——不累加 `text`、不参与 `output_seen`/tps/工具记账。独立 `role='system'` 行**仍然落**（blocks 带同一 `noticeId`）作为帧窗口驱逐后的兜底。hydrate/快照解码 raw frames 时告知就在原位；前端 `dropInlinedSystemMessages` 在 assistant 行能解出同 `noticeId` 时过滤独立行，解不出（帧被逐出/旧数据）时保留独立行。`sync_messages` 增加防丢守卫：cooked 载荷缺少 assistant 行已有的内联 `noticeId` 时跳过该行 blocks 更新（保留原始帧），避免慢消费者丢帧导致告知永久消失。
- **告知帧 pin 化 + `turn_row_id` 归属（2026-10-26）**：上条的「解不出就保留独立行」在长 turn 下是常态而非兜底——帧窗口（`MAX_FRAMES`/`MAX_BLOCKS_BYTES`）驱逐掉全部内联告知帧后 41 条独立行按 `created_at` 整批沉底（正式库会话 `1362afb6` 实测）。双层修复（计划 `docs/dev/plans/2026-10-26-perm-notice-turn-attribution.md`）：①告知帧 **pin 化**——`append_host_update` 的帧在窗口内豁免常规驱逐（`turn_accumulator` 的 `FrameEntry.pinned`），独立预算 `MAX_PINNED_NOTICES=64`/`MAX_PINNED_BYTES=64KB`，超限淘汰最旧（§P1 双上限 + 超限策略），时序天然保持（不另立存储区）；②独立 system 行落库带 `chat_messages.turn_row_id`（migration `20261026`，= 所属 turn 的 assistant 行 id；无活跃 turn 时 NULL），前端 `relocateOrphanSystemMessages` 把独立行**归块进该 turn 的过程容器**（插到最终 text 之前，随过程折叠）；历史无归属行按「label 前缀 `system.permTimeout.` + `created_at ∈ [turn.created_at, turn.finished_at]`」启发式归块，`system.turnFailed.*` 等终态告知**不归**（必须留在消息流可见位）。收口入口 `absorbSystemNotices` = 归块 + noticeId 去重，hydrate/上拉前插/turn_snapshot/聚焦补拉共用。
- **live 通道（2026-10-18）**：mid-turn 告知帧经 `AcpClient::notify_inline_system_notice` 走与 agent 更新相同的 `session_update` broadcast（`SeqNotification{seq: Some(..)}`）；自动审批在 `PermissionManager::resolve_with` 的 `before_respond` 钩子里入队，`respond()` 之后 agent 才可能产出后续输出，故 live 顺序与帧窗口一致。前端 classifier 将 `_meta.omnitermSystem` 映射为 `appendSystemBlock`，直接内联进尾部 assistant 消息（过程容器随工作块折叠），不再铸独立 SYSTEM 消息。无活跃 turn 才回退 `system_message` + 独立行；`system_message` 帧新增可选 `notice_id`，供兜底独立消息与内联块对齐去重。
  > **存量数据**：上述字节上限只作用于新写入。修复前产生的超大行（本地实测最大单行 9MB）仍会让那些历史会话首次打开时慢，需要时另做一次性截断迁移。
- **存储格式两态与收敛时机**：streaming 期间 `blocks` 是**原始帧** `{"v":1,"frames":[...]}`；前端用 **cooked** `ContentBlock[]` 经 `sync_messages` 覆盖它。两者体积差两个数量级——cook 把同一 `toolCallId` 的上千个 `tool_call_update` 折叠成一个 `tool_call`，每帧重复携带的 `rawInput` 副本只剩一份（实测：cooked 行最大 114KB，同库未被覆盖的原始帧行达 9,150,950 字符）。三个收敛触发点：
  - **`prompt_done`（每 turn）**：帧携带本 turn 的 `row_id`，前端只发**本 turn 一条** payload 按行 id 回写。不发全量——每 turn 重写整个会话是 O(m²) 写放大。短 turn 可能抢在防抖写之前 sync（影响 0 行），该行留在原始帧态。
  - **`replay_end`（手动 restore，罕见）**：全量写回，无 id 走文本匹配。
  - **hydrate 落定（每会话一次，2026-08-18 起）**：turn 结束时前端 WS 不在线（切走/关页面）的 RAW 残留行由下一次 hydrate 收敛——前端对原始帧包裹行解码出 cooked blocks 后，带 dbId 回写（走 id 路径，UPDATE 该行 blocks 不 INSERT）。streaming 行跳过：后端累积器仍在写它，`prompt_done` 的正常路径会接管。

  前端 cook **不是重复劳动**而是唯一的体积收敛路径；但窗口上限（`MAX_BLOCKS_BYTES` / `MAX_FRAME_BYTES`）仍是必需兜底——前端不在线时（用户关了浏览器而 agent 继续跑）无人 cook。代价：cooked 覆盖后原始帧不可恢复，失去「分类器升级后重新解释旧历史」的能力（已明确接受，见计划 D2）。详见 `docs/reference/chat-history-loading-comparison.md`。
- **进行中行**：`chat_messages.status`（`streaming` | `complete`，migration `20260730_chat_message_status.sql`，字面默认值保持旧行有效）+ `last_seq`。一行一 turn，懒创建避免空气泡。防抖 writer（trailing ~250ms + max-latency ~1s）合并突发 `UPDATE`；`upsert_streaming_message`（INSERT..ON CONFLICT(id) DO UPDATE）/ `finalize_message`。DB sink 经 `attach_persistence(db, db_session_id)` 附加，仅在真实注册点（create session、load restore）调用；能力探针不 attach → fold 为内存 no-op（不改 spawn 签名）。
- **生命周期钩子**（挂 `AcpClient`，幂等）：`mark_prompt_active`→`begin_turn`；`send_prompt` 返回 / crash watcher→`finalize_turn`。cancel **不立即** finalize：合作的 agent 收到 `session/cancel` 后会让 `send_prompt` 以 `Cancelled` 返回、走正常定稿路径（取消后补发的尾部帧照常落库）；无视 cancel 的实现（§8）由 `spawn_cancel_turn_fallback` 兜底——超时（`CANCEL_TURN_FALLBACK_SECS`）后若同一 turn 仍在进行（prompt 世代计数守卫）则强制 `mark_prompt_idle` + 广播 turn 结束。粘滞取消的重发（见「多实现差异」）发生在 `send_prompt` **内部**：世代不变、turn 保持 active，故兜底定时器不会误杀重发轮，`work_ms` 只多计那几百毫秒等待。
- **启动自愈**：`main.rs` migrate 后 `UPDATE chat_messages SET status='complete' WHERE status='streaming'`（重启后不可能有进行中 turn）。

#### 历史分页：`GET /sessions/{id}/messages`

参数 `?before=<cursor>&limit=<n>`，响应 `{ messages, hasMore, nextCursor }`，messages 永远**旧→新**排序（前端可直接前插）。

- **双预算切页**（与 turn 窗口同一哲学）：`MESSAGES_PAGE_DEFAULT_LIMIT=100` 条 / `MESSAGES_PAGE_MAX_LIMIT=500` 硬顶 / `MESSAGES_PAGE_MAX_BYTES=2MiB`。字节预算从最新端累加，**总至少返回一条**——否则单条超预算的存量巨行会让客户端无限翻页却永远渲染不出。
- **预算在 Rust 层而非 SQL 层**施加：本地 SQLite 读取比序列化+传输便宜一个数量级（实测 11MB 会话：读 50ms vs 序列化+传输 450ms+），限住「出进程的量」才是杠杆。
- **游标是复合的** `(created_at, id)`，编码为不透明字符串 `<created_at>|<id>`：`created_at` 单键**不是全序**（实测真实数据中 4 条消息同为 `06:17:57`），仅用它会在同秒边界上重取或漏取。
- **坐标不合法返回 400** 而非静默回退到首页：静默回退会让分页客户端反复拿到同一页而死循环。
- **与 `sync_messages` 兼容**：后者从不 DELETE，所以前端 store 里只有部分历史时写回不会删掉未加载的更早行。

#### 会话内全文检索：`GET /sessions/{id}/messages/search`

参数 `?q=<空格分隔的关键词>&limit=<n>`，响应 `{ hits, matchCount, moreMatches, scannedRows, scannedBytes, truncated, termsTruncated }`（camelCase，与本仓其它响应一致；字段由 `SearchResult` 的 `#[serde(rename_all = "camelCase")]` 决定，不手工 `json!` 映射——手工映射会与结构体漂移）。

- **用 LIKE 而不是 FTS5**（计划 D1/D2 的实测结论）：搜索范围天然被「一个会话」框住，LIKE 扫描在真实量级够快（实测 5000 行/20MB = 28ms、20000 行/77MB = 51ms），而 FTS5（trigram）实测让 DB 涨 6.7×，还要搭一套迁移 + 触发器 + 中文分词 ADR——为一个会话级搜索付这个代价是过度设计。LIKE 天然支持中文子串（unicode61 不切中文的问题在 LIKE 方案下不存在）。**升级条件是量化的**：会话文本量 p99 > 20MB 或单次检索 p99 > 200ms 时才上 FTS5。
- **双扫描预算**（`MAX_SEARCH_ROWS=20000` 行 / `MAX_SEARCH_BYTES=16MiB` 文本字节 / `MAX_SEARCH_TERMS=8` 词 / `MAX_SEARCH_RESULTS=100` 条）：行数与字节是**两个独立轴**（一万条短消息 vs 五十条长消息），只限一个等于没限；任一触顶即停，**并在响应里显式标注省略量**（`truncated` / `scannedRows` / `scannedBytes` / `termsTruncated`）——静默截断会让用户以为搜全了，比搜不到更糟。
- **实现成两步**：① 候选窗口只取 `(id, created_at, LENGTH(text))`（**不取 text 本体**，否则大会话会把几十 MB 文本搬进内存），在 Rust 侧累计字节定出「参与检索的范围」；② 在该范围内做 LIKE。两条查询都走 `idx_chat_messages_session(session_id, created_at)`，范围扫描有界。
- **关键词是 AND 语义**（每个词都要在同一行出现，位置任意）；通配符 `%` `_` `\` 经 `escape_like_term` 转义后配 `ESCAPE '\'`（用户搜 `100%` 不会变成「以 100 开头」）。超词数上限的词被丢弃并由 `termsTruncated` 上报（静默丢词会让结果看着像全词命中）。
- **只搜 `text`**（对话正文），不搜 `blocks`（JSON、MB 级、工具输出噪声大）；`system` 行（宿主内部事件）不参与检索。
- **命中带定位游标** `<created_at>|<id>`：前端据此请求定位页把消息窗口挪到目标附近（游标格式由后端定，前端不拼）。

#### 定位页：`GET /sessions/{id}/messages?at=<cursor>`

`at` 与 `before` 互斥（同时给返回 400）。返回以游标指向的行为**最新行**的一页（旧→新排序，与普通分页同序），`nextCursor` 指向本页最旧行。

- **为什么要有**：命中消息通常**还没被前端加载**（首屏只取最近一页），用 `?before=` 一页页往前翻需要 O(页数) 次请求、最坏传几百 MB——不可接受。定位页一次查询解决。
- **前端语义是「替换」窗口**（而非前插）：前插会让目标与已加载的新消息之间出现空洞，滚动位置计算随之失真；替换后「继续上翻加载更早」从该页最旧行接上。代价是**更新的消息不在窗口内**——故前端在替换期间提供「回到最新消息」出口（见 frontend.md）。

#### 回写匹配语义：`POST /sessions/{id}/messages/sync`

前端把重建（`replay_end`）或 cooked 的消息写回时，每条 payload 项**带不带 `id` 决定走哪条路径**——两者不可合并，因为前端消息的 id 有两个来源：hydrate 来的是真 DB 行 id，live/replay 自造的 `genId()` 在 DB 中不存在。

| payload | 匹配 | 未命中时 | 更新范围 |
|---|---|---|---|
| 带 `id`（权威：hydrate 行 / turn 的 `row_id`） | `WHERE id=? AND session_id=?` | **跳过**（不猜、不 INSERT） | 只 `blocks` |
| 无 `id`（replay 重建） | `(session, role, text)` 的候选行按 `(created_at, id)` 取一条 | INSERT 新行 | 只 `blocks` |

- **一条 payload 只消费一行**，且同一次调用内已消费的行 id 不再命中。此前 `UPDATE ... WHERE session_id AND role AND text` 无行限定，把 text 相同的所有行一次覆盖成同一份 `blocks`（dev 库实测：14 行 `assistant`/"OK" 只剩 1 份 distinct blocks）。**匹配键不唯一等于没有约束**，与「上限维度选错」「淘汰轴选错」同族。
- **无 id 的 text 匹配还依赖「两侧 text 语义恰好一致」的易漂移不变式**：后端累积器 `text` 含 tool 流式描述段，前端 cook 折叠后重建消息的 `text` 是纯文本，两侧不等价即静默 INSERT 重复行（2026-08-18 幽灵行根因，见 `docs/dev/plans/2026-08-18-ghost-message-and-known-issues.md`）——**匹配路径失控同样等于没有约束**。该路径只应由 `replay_end` 触发（罕见；且 replay 帧已纳入 hydrate 门控，hydrate 落定后 store 有带 dbId 的权威消息 → suppressReplay → 不再触发全量写回）。新增其它无 id 触发点前先确认 text 语义两侧恒等。
- **带 id 的路径不更新 `text`**：`text` 的权威在后端累积器，前端只拥有 cooked `blocks`。
- **user 附件防覆盖守卫**：两条 UPDATE 路径在写入前都过 `would_drop_user_attachments`——读取该 `role='user'` 行的 blocks（不依赖 LIKE 预筛，统一解析 cooked 数组与 RAW `{"v":1,"frames":[...]}` 包裹，兼容 `{type:'image'|'file'}` 与 SDK `{Image:{}}`/`{File:{}}` 形态），**按类型分别计数且区分真实附件与 `omitted` 占位块**（`AttachmentCounts { images, files, real_images, real_files }`）：本次 `blocks` 图片数/文件数少于既有，或真实图片/真实文件数少于既有，即保留原 blocks 并 warn 跳过（该行仍记入 `consumed`，text 路径不继续去 INSERT）。只比较 image+file 总数会让 `[image,file] → [image,image]` 这类等量换型悄悄丢掉文件；不区分真实/占位则缩略图缺失时产生的 `omitted` 占位会抹掉库里原图。原因：部分实现（实测 Claude 适配器）`session/load` 重放用户消息时未必把图片作为可合并的 content block 回放，旧前端只重建出文字，这类 text-only 回写在 id 路径会被对齐同步命中、无 id 路径会按 text 匹配覆盖，已落库的图片缩略图/文件元数据永久消失（正式库 `1e0b6777` 实测）。宁可不收敛该行也不静默丢附件；只检查 user 行——assistant 图片由 turn 预算与省略占位块另行管理。
- **批量回写与请求体上限**：`sync_messages_excluding(db, session_id, messages, exclude_ids) -> HashSet<String>` 返回累计 `consumed_ids`；入口 `POST /sessions/{id}/messages/sync` 接受可选 `exclude_ids`（默认空）并在响应返回 `consumed_ids`，后续批次把前批已消费 id 传回，保持「同一次逻辑写回内一行只消费一次」语义（`sync_messages` 是其空排除集包装）。路由挂 `DefaultBodyLimit::max(MAX_SYNC_REQUEST_BYTES)`（4MiB，与前端 `MAX_SYNC_REQUEST_BYTES` 明文一致），避免 Axum 默认 2MiB 限制在重放多图时静默 413；前端按 2MiB 目标批大小拆批发送并校验非 2xx。
- **未命中即跳过**是刻意的：短 turn 可能抢在防抖写之前 sync，此时行还不存在——留在原始帧态可自愈，猜一行更新则是不可逆的错误赋值。

### turn 工作时长记账（`work_ms` / `wait_ms`）

口径是 **agent 实际工作时长**，不是会话存活时长。turn 在 `accumulator.begin_turn()`（`mark_prompt_active`）起表、`finalize_turn()`（`mark_prompt_idle`）停表，结算 `work_ms = wall_ms - wait_ms`；`wait_ms` 为等人工审批的挂起时长（`permission_request` → 用户应答/cancel），**单列、不计入工作**。

| 落点 | 列 | 语义 |
|---|---|---|
| `sessions`（migration `20260830_add_work_time.sql`） | `work_ms` / `wait_ms` / `turn_count` / `last_turn_at` | 会话累计，**写时增量**（定稿时 `+=`），列表接口零聚合成本；进程回收/重启不清零 |
| `chat_messages` | `duration_ms` / `wait_ms` | 单 turn；`NULL` = 未知（迁移前的行、未经累积器定稿的 turn），**与 0 区分** |
| `chat_messages`（migration `20261015_add_turn_estimates.sql`，E23） | `tool_ms` / `tps` | 单 turn 的工具耗时（ms）与输出速率估算（tokens/s）；`NULL` = 不可追溯/失效（迁移前的行、工具跟踪越界、无可测流式窗口），`tool_ms = 0` = 有效观测没记到工具——两者语义不同、前端同样不渲染 |
| `chat_messages`（migration `20261017_add_turn_finished_at.sql`，E25） | `finished_at` | 单 turn 的定稿时刻（RFC3339，UTC 墙钟）；`NULL` = 迁移前的行（不可追溯）——前端底部主段「结束于 14:32」据此渲染，NULL 不渲染（不回退「已工作」） |
| `chat_messages`（migration `20261227_add_turn_ttft.sql`，E28） | `ttft_ms` | 单 turn 的首字延迟 TTFT（ms）：`begin_turn` → 首个**非空**正文/思考文本 chunk 到达，在工作坐标上度量（已扣期间审批等待，与 `work_ms` 同坐标系）。控制帧、工具调用/更新、图片块、空串文本 chunk 都不算首字；`NULL` = 迁移前的历史行或本轮无非空文本输出（纯工具/空 turn），前端对 NULL 不渲染（不拿已流逝时间冒充 TTFT） |
| `chat_messages`（migration `20261026_add_chat_message_turn_row_id.sql`） | `turn_row_id` | mid-turn 告知归属的 turn 行 id（= 所属 assistant 行的 `id`）；`NULL` = 无归属（turn 失败等终态告知 / 后台任务告知）或迁移前的历史行。前端据此把独立 system 行归块进该 turn 的过程容器（不建索引：唯一查询形态是会话内内存分组） |

- **exactly-once**：结算挂在 `finalize_turn` 的 `active: true→false` CAS 上，天然幂等——四条结束路径（正常完成、prompt 出错、cancel 兜底、reaper 超时）都汇聚到 `mark_prompt_idle`，谁先 CAS 谁记账，重复调用不双计。
- **EndTurn 可靠投递**（2026-09-21 修复，回归 `end_turn_is_delivered_when_the_flush_signal_channel_is_saturated`）：定稿命令走 `Sink::end_tx` 独立无界通道，不与可丢的 `Flush` 防抖信号共享余量——高帧率折叠能在 writer 一次 SQLite 写内塞满 256 深度信号通道，`try_send` 届时静默失败会同时丢会话级记账与消息行定稿（行停在 `streaming`）。writer 死亡时 `send` 失败记 WARN 而非静默；writer 侧 `biased` 优先消费该通道（避免 `cmd_rx` 先关闭的 `None` 抢先 break 丢掉缓冲），定稿时顺带清空已排队的 `Flush` 信号避免一次内容相同的冗余写。
- **wait 用深度计数器**（`wait_depth: u32`）而非审批 id 集合：`PermissionManager` 的 `resolve(id)` / `cancel_all` 只给得出 id 的增减时机，而 ACP 的 `Responder` 受 `IntoHandled` 约束取不回 id，按 id 去重要么改 `permission.rs` 要么依赖「同一 turn 内 id 不重复」的假设。配平由 `begin_turn` 归零 + cancel 路径 `end_all_waits()` 兜底。
- **未闭合的 wait 段截断到定稿时刻**（clamp，不做 `u64` 减法回绕）：reaper 超时或用户直接 cancel 时审批仍挂着，这段等待既不该算工作也不该凭空消失。
- **结算值只由后端算**：`prompt_done` 帧带 `duration{work_ms, wait_ms, tool_ms?, tps?, ttft_ms?, finished_at}`（取值方式与同帧 `row_id` 一致，见「重连续接协议」；`tool_ms`/`tps` 为 E23 追加的估算读数，`ttft_ms` 为 E28 追加的首字延迟，`finished_at` 为 E25 追加的定稿时刻，缺省 = 该读数/字段为空），读数在定稿那一刻即显示；刷新后走 `GET /sessions/{id}/messages` 读库（逐消息回传 `durationMs` / `waitMs` / `toolMs` / `tps` / `ttftMs` / `finishedAt`）。**结算呈现位**是 assistant 的 hover 动作栏所在行右端：定稿后主段为「结束于 14:32」（`finished_at` 经 `formatHoverTime` 智能缩写——今天 HH:mm、跨天带日期，`chat.msg.endedAt`），后接「· 首字 850ms · 工具 30秒 · 12.3 tok/s」（只拼非空段，`frontend/src/components/Chat/ChatMessage.tsx`，行放不下才由 flex-wrap 另起一行）；「已工作 x分x秒」（`durationMs`）不再出现在该行正文，保留在 hover tooltip 第一段与收纳行标题；`finished_at` 为 NULL（迁移前的行）时该结算段整段不渲染（用户拍板历史数据不兜底，不回退「已工作」——E25），等待时长挂该行 tooltip；界面文案刻意不带「约/估算」前缀，「ACP 不上报、由 omniterm 估算」的性质说明全部收在 hover tooltip，且只解释屏幕上画出来的读数（ui-style-guide §7.5 / work-time 计划 E24）；该行右缘由 layout effect 实测最后一个正文块的宽度（气泡按内容收缩，CSS 表达不了跨兄弟节点右对齐），故同行与换行两种形态下都不越过气泡右缘。单位字形由 `Intl` unit-narrow 按界面语言给（不在代码里硬编码「分/秒」），未知 → 整段不渲染；**0 与亚秒分档**（0 = 该活动没发生，如从未等过审批；亚秒 = 发生了但不足一秒，收成 `<1秒` 而非 `0秒`）。
- **流式期实时读数同为后端结算**（2026-10-15 起，翻盘 E12–E22 的前端本地估算）：turn 激活期间 `spawn_turn_event_task` 按秒推送 `turn_stats{work_ms, tool_ms?, tps?, ttft_ms?}`（`TurnAccumulator::live_stats()`，与定稿同一套计算、同一把锁；`TurnEvent::Started` 后立刻补一帧，连接时首个 tick 立即就绪），`prompt_done` 一到即被结算值原地取代。读数计算（tps 白名单 burst、工具并集封口、审批冻表、上限与失效）整体住在 `src/acp/turn_accumulator.rs`——算法口径与回归向量见 `docs/dev/plans/archive/2026-08-30-acp-work-time.md` E23（E14–E20 的数值语义逐条保留；E27 翻盘了 E13 的分子换算）；**tps 分子（E27）按字符类别加权**：ASCII 1 字 = 0.25 token、非 ASCII 1 字 = 0.625 token（CJK 不再按 4 字符 / token 低报约一半）；前端只做显示（`frontend/src/utils/turnStats.ts` 缓存推送值、消费方直写 DOM，不进 React state；隐藏标签页不受定时器节流影响），`turnClock.ts` 已删除。
- **侧栏不显示累计时长**（曾加过会话行 badge + 归档行拼接，已回退）：列表行的信息位属于状态与名称，且 `work_ms` 只在 turn 定稿时刷新，3s 轮询里读起来像「不更新的假数字」。`sessions` 上的累计列因此**当前无 UI 消费者**，作为写时账目留存（消息级耗时不依赖它），接展示时零成本。
- **§8 多实现差异**：只有 agent 主动发 `session/request_permission` 的审批才计入 `wait_ms`；agent 内部自动通过的确认门（见「Multi-implementation compatibility」的「审批不一定都走 `session/request_permission`」）落在 `work_ms` 内。即 `wait_ms` 的口径是「等**人**在 OmniTerm 里点按钮的时间」，跨实现比较 `work_ms` 须带上这条前提。
- **已知缺口**：`stop_reason` 现在除 `prompt_done` 帧外**也入库存档**——非正常结束由后端写一条 `role='system'` 的 `chat_messages` 行（含协议原文，见 `docs/dev/plans/2026-09-19-acp-failure-visibility.md` D2），刷新/切设备后可读。仍存的是另一半：reaper 合成的两个终态（`InactivityTimeout`、cancel 兜底的 `Cancelled`）**刻意不写留痕**——它们是宿主侧观测到的合成原因而非协议回的 stopReason，报 error 语义会造成「有错误提示、无任何解释文案」（`src/acp/reaper.rs` / `src/acp/client.rs` 的调用点有注释说明取舍），其 `work_ms` 含整段 inactivity 等待。改法见上述计划。

### 配置偏好持久化（两层记忆）

底部配置栏（mode/model/thinking/config 选择器）的值**跨进程重启/新会话记忆**，migration `20260804_acp_config_preferences.sql`：

| 表 | 语义 | 应用时机 |
|----|------|---------|
| `session_config_options(session_id, config_id, value, updated_at)` | 会话级覆盖：用户主动 set 过的配置 + 会话开始时锚定的初始模型 | restore 该会话时优先（覆盖 agent 级） |
| `agent_config_preferences(agent_id, config_id, value, updated_at)` | agent 级全局偏好：用户为该 agent 主动设过的配置 | 新建/恢复会话时作为默认值 |

- **写入时机**：
  - **用户主动 set**（`AcpClient::set_config_option` 成功，`src/ws/acp.rs` 收 `set_config_option` 帧）：写会话级 + agent 级。只有这条路径维护「该 agent 的全局默认值」。
  - **恢复**（`AcpClient::restore_config_prefs` → `set_config_option_restored`）：只写会话级，**不**把会话值提升为 agent 级全局默认。否则多会话各自锚定不同模型时，全局默认值会随最后恢复的会话来回跳。
  - **会话模型锚定**（`AcpClient::pin_current_model`，create 完成 / restore 完成且缓存可信之后）：本会话尚无 `model` 行时，把 agent 当前上报的模型写入会话级（`config_prefs::pin_session_config` + `PinPolicy::OnlyIfAbsent`，`INSERT ... ON CONFLICT DO NOTHING`，绝不覆盖用户主动设置）；仅当 restore 报告 `model_invalidated`（存储的模型值已不被 agent 接受）时改用 `PinPolicy::Overwrite` 重锚。动机（2026-12-12 实测）：agent CLI 的全局默认模型被外部改写后，会话进程重启/空闲回收恢复会报出新的 `currentValue`；没有会话级锚点的会话会跟着漂移，用户还得重选一次。升级前创建的旧会话在第一次恢复时补锚定（取当时上报值，更早的模型已无法追溯）。锚定值有 4KB 上限（`config_prefs::MAX_CONFIG_VALUE_BYTES`：锚定值来自 agent 上报，长度由外部实现决定，P1）；超限**放弃锚定**而非截断（截断后的模型 id 会让后续恢复下发非法值）。同一上限也是 `save_session_config` / `save_agent_pref` 的收口（`value_within_cap`，WS 帧的值同样来自外部），超限不落库并 warn——运行时值仍下发给 agent，只放弃持久化。
  - 句柄经 `attach_config_prefs(db, db_session_id, agent_id)` 绑定（仿 `attach_persistence`），仅在真实会话注册点（create session / load restore）设置；能力探针不绑定 → 写入/恢复/锚定均为 no-op。
- **恢复时机**（`AcpClient::restore_config_prefs`）：读 agent 偏好 + 会话级 → 合并（会话级覆盖）→ `config_prefs::plan_restore` 按 agent **当前**配置集合判定逐项动作 → `set_config_option_restored`（只写会话级）。**必须在 `initial_config_options` 缓存已填充后调用**——create 路径 `spawn_and_connect` 已走 `NewSession` 可立即恢复；load 路径 `spawn_and_load` 缓存恒为空（不发送 NewSession），须等 `load_session` 返回（缓存被 `LoadSessionResponse.config_options` 回填）后再恢复。**缓存为空 = 信息缺失 → 整体跳过（不下发、不删行）**：否则会把「agent 还没上报」误判成「agent 已移除该项」而清掉用户设置。恢复广播的 `ConfigOptionUpdate` 经 replay staging 在 `ReplayEnd` 时落位，前端零改动。整体 10s 超时，单项目失败 warn 跳过。
  - **返回值即锚定门控**：`restore_config_prefs` 返回 `RestoreReport { outcome, model_invalidated }`。`outcome` 只答「缓存可不可信」：`RestoreOutcome::{Completed, NoAgentConfig, TimedOut, PrefsReadFailed, NoHandle}`，只有 `Completed`（`allows_pin()`）时调用方才继续 `pin_current_model`。超时 / 读库失败下 `initial_config_options` 可能仍是恢复前的（= agent 全局默认）值，据此锚定会把漂移永久固化。**「没有可恢复偏好」不是跳过锚定的理由**——新建会话与升级前旧会话都是这种形态，恰恰最需要补锚定，故 `merged` 为空仍返回 `Completed`（判定集中到 `config_prefs::restore_outcome` 单点，`allows_pin()` 是唯一读法）。
  - **过期行分两类**：`config_id` 已不在 agent 当前集合（彻底移除）→ **删除**该会话级行（留着它，`pin_session_config` 的 `DO NOTHING` 会把「已不存在的旧项」当成「用户已锚定」）；`config_id` 仍在但**值**不再被当前选项接受（模型下线 / 配额收窄 / grouped 未枚举完）→ **保留行、只不下发**（`RestoreAction::SkipInvalid`）。保留的理由：agent 选项集合是运行期可变的，删行会永久丢掉用户的选择，留着它选项恢复后仍能还原。**若作废的正是模型项**，`RestoreReport::model_invalidated` 置真，本次锚定改走 `PinPolicy::Overwrite`（`pin_session_config` 的 `DO UPDATE`）：旧值已不可用，不覆盖等于把会话永久钉在 agent 全局默认；其它配置项的 `SkipInvalid` 不触发覆盖（用户选择权优先）。
  - **agent 主动推送的 `ConfigOptionUpdate` 不改锚定行**：只更新 `initial_config_options` 缓存与 `config_options_json` 快照。该推送是 agent 的运行期状态（rate-limit 降级 / 临时覆盖），不是用户或会话的选择；写成锚点会把降级模型固化成恢复值。界面实时显示推送值，恢复时回到锚定值。
- **删除清理**：SQLx 默认开启 `foreign_keys`（`ON DELETE CASCADE` 生效），`delete_session` / `delete_project` / `delete_agent` 的显式 `clear_*` 为防御性兜底。
- **§8 多实现差异**：restore 只匹配 agent **当前**仍提供的 `config_id`（`plan_restore` 判定，agent 已移除项删行）；`validate_config_value` 校验值合法性——Boolean 限定 `"true"/"false"`，Select 扁平化 Ungrouped/Grouped 匹配，**options 为空放行**（不因信息缺失阻断恢复）。模型项的识别先按 `id == "model"`（当前内置 agent 的约定），再按 ACP 可选的语义字段 `category == Model` 兜底，且兜底要求**候选唯一 + kind 为 `Select`**——协议 §12.3 明写「类别仅用于 UX，MUST NOT 影响正确性」，而个别实现（qoder）把 `reasoning_effort` 也标成 `Model`，多命中时无法判断哪个才是模型，故放弃锚定（错锚比不锚更糟）。两者都没有（agent 不提供模型选择能力）→ 不锚定，行为保持原样。若 `currentValue` 是 `default` 这类非具体值，只能原样锚定（ACP 不提供解析后的模型名），CLI 默认变更仍可能透传。agent 不在 NewSession/LoadSession 响应返回 `config_options` 时（如 opencode 的 load 响应），restore 自动跳过（缓存空无法过滤、也不盲发）——该边界下配置栏本就可能为空，属已知能力边界。
- **配置快照（已结束会话只读展示）**：`sessions.config_options_json`（migration `20260913_add_config_options_snapshot.sql`）存**最后一次已知的完整 `configOptions`**（ACP §12.5 全量状态语义，整体覆盖写）。写入收口在 `config_prefs::persist_config_snapshot`（空集合跳过——防中间态抹掉上次状态；64KB 上限防无界写入），调用点：`attach_config_prefs` 绑定后（覆盖 create 路径的 session/new 选项）、`load_session` 回填、`set_config_option` 响应、agent 主动推送的 `ConfigOptionUpdate`（两个构造器共用通知闭包 `on_agent_notification`，闭包体提取自原先两份逐行重复的副本）。读路径：`GET /messages` 响应附 `configOptions`（逐元素宽松解析、无效项跳过，镜像 crate `VecSkipError` 语义）+ `agentLive`（supervisor 中有无活 client）；前端据此在已结束会话置灰只读展示配置栏（`configReadOnly`，见 frontend.md），任一 live/replay 配置帧到达即解除。`set_config_option` 对无活 client 是静默 no-op（`ws/acp.rs` 的 `if let Some(ref c)`），故前端禁用交互是必选项而非可选优化。
- **上下文用量快照（刷新 / 换设备恢复）**：`sessions.usage_json`（migration `20261007_add_usage_snapshot.sql`）存**最后一次已知的 `usage_update`**（`used` / `size` / `cost`，ACP 序列化形态）。写入收口在 `acp::usage::persist_usage_snapshot`（4KB 上限防无界写入；**同值跳过**——agent 可能在一个 turn 内高频重推相同用量，SQL 层 `WHERE usage_json <> ?` 拦下重复 UPDATE），调用点：`on_agent_notification` 的 `UsageUpdate` 分支（与配置快照共用 `config_prefs` 句柄；探针会话未绑定 → no-op）。读路径：`GET /messages` 响应附 `usage`；前端 hydrate 注入 chatStore（`ChatView` hydrate effect），live/replay usage 帧随后经 preHydrateBuffer 按序覆盖。动机：该通知不随 session/load 重放、广播无补发，纯前端内存状态在页面生命周期结束后即丢失（用量徽章刷新即消失，直到下一个 turn 才回来）。

### agent 侧会话标题回填（`agent_title`）

会话显示名的三级优先级：**`name`（用户手写）→ `agent_title`（agent 侧标题快照）→ `${agent}_${MMdd-HHmmss}`（宿主默认名，前端展示期派生）**。设计与多实现实测见 `docs/dev/plans/2026-10-16-session-title-backfill.md`。

**为什么 `name` 非空即「用户手写过」**：create 路径不再生成默认名落库（默认名改由前端 `utils/sessionDisplayName.ts` 用 `agent_id` + `created_at` 现算），`PATCH /sessions/{id}` 写非空值即命名。故「用户命名不被 agent 自动标题覆盖」是 **schema 级不变式**，不依赖任何可能与现实漂移的 provenance 标记列。**不要**改成「后端重算默认名再比对」——前端用本地时间生成默认名、后端 `created_at` 是 UTC，重算永不相等，回填会永不触发且不报错。

**三条写入通道**（都不随 `session/load` 重放、broadcast 无补发，故必须落库）：

| 通道 | 调用点 | 覆盖的 agent |
|---|---|---|
| live `session_info_update.title` | `on_agent_notification` 的 `SessionInfoUpdate` 分支 → `acp::title::persist_title`（照 `usage::persist_usage_snapshot` 范式，复用已绑定的 `config_prefs` 句柄；create 与 restore 两条注册点都已 attach） | 实测只有 omp 自动推送（首条消息后 LLM 生成）；pi-acp 仅在用户 `/name` 后 |
| **turn 结束时自动反查** | `ws/acp.rs::dispatch_prompt` 的 `Ok` 分支（`Done` 帧之后）→ `AcpClient::refresh_agent_title` → `session/list` + `backfill_from_list` | opencode / qodercli / pi-acp——它们**从不推** live 通知，这是唯一自动通道 |
| `session/list` 手动反查 | `GET /agents/{id}/acp-sessions` → `acp::title::backfill_from_list`（按 `acp_session_id` 匹配，一次全量读 + 内存对账） | 同上；用户显式打开「Agent 历史」面板时触发 |

**「用户已命名」是 UPDATE 里的原子判据，不是调用方先查后写**（`persist_title` 的 WHERE 带 `name IS NULL OR TRIM(name, <ASCII 空白六种>) = ''`）：用户可以在 turn 进行中的任意一刻改名，与跑在别的任务上的 live 通知 / turn 结束反查**真并发**。先读 `name` 再决定写不写，「读」与「写」之间会被改名插进来。判据下沉到 SQL 后靠单语句原子性关死该竞态，无需锁或事务协调；调用方的事前查询只是省 RPC 的优化。`TRIM` 必须显式列字符集——SQLite 的 `TRIM(x)` 只去空格，而前端 `sessionDisplayName` 用的是 JS `trim()`（去全部空白），两侧口径分叉会出现「界面显示 agent 标题、库里却再也不回填」。空白名可达：`PATCH /sessions/{id}` 用 `COALESCE(?, name)`，送 `{"name":""}` 会真落下空串。

**`refresh_agent_title` 的两道门控**（任一不满足**一个 RPC 都不发**）：① 用户已命名；② agent 未声明 `sessionCapabilities.list`（`AcpClient::supports_list_session()`，initialize 现场捕获、不落库）——实测 codebuddy 连 `sessionCapabilities` 都不声明且方法 `-32601`，盲问 = 每轮 turn 一次无效往返 + 一条 WARN。第二道与 `list_sessions` 自身「不做能力 gate」是**有意分歧**：面板路径必须把「不支持」如实呈现给用户，后台自动路径跳过即最优解。RPC 限时 5s（`TITLE_REFRESH_TIMEOUT`，比临时拉起的 15s 短——连接早已建好，只是一次往返），best-effort：失败只 WARN，不影响 turn 收尾。

**刻意没有「已有 `agent_title` 就别问」这道门控**（真机实测教训，见计划 E-21）：opencode 的真标题**异步**生成，turn 结束那一刻查到的是建会话时分配的占位串 `New session - <ISO>`（实测 `prompt_done` 后 2s 库里的值还是它），约 1.5s 后才落到 agent 侧。加那道门控会把占位串**永久锁死**。写放大由 `persist_title` 的同值跳过把守（标题没变 = 0 次写入）。

**live 通知通道的 `MaybeUndefined` 三态必须分开**（真机实测教训，见计划 E-22）：`Undefined`（字段缺席）= 本帧没提 title → **一条也不写**；`Null` = agent 主动清除 → 落 NULL；`Value` = 新标题。**不能**传 `MaybeUndefined::value()`——它把前两者都折成 `None`，而 `persist_title(None)` 正是清除语义，于是 agent 发任何一条不带 title 的 `session_info_update`（实测 opencode / pi-acp 用这个变体推 `_meta` 运行时状态）都会擦掉已回填好的标题。协议原文只授权 "Set to null to clear"。

**cwd 在 `AcpClient::list_sessions` 内部归一**（`normalize_agent_cwd`，与 session/new、session/load 共用同一个 helper）：opencode 对该参数做**字符串级过滤**，而它建会话时会把 `/home/pax/` 规范化成 `/home/pax` 再存——带斜杠查回来是**空列表**（实测 25 条 vs 0 条），而空列表被读成「这个目录没有历史」，面板不报错、用户与代码都无法察觉。归一必须落在方法内部这个收口上：落在调用点就等于要求每个未来的调用方都记得，而 2026-10-16 正是这么漏的。

**写入约束**：`MAX_TITLE_BYTES=512` 超限**跳过而非截断**（截断要么静默违反 P1，要么把省略标注渲染进侧栏；超限标题本身即异常 agent 行为，保留上次可用值更诚实）；同值跳过（SQL 层 NULL 安全的 `agent_title IS NOT ?1`，omp 的 replan 会在一个 turn 内重推同一标题）。**`SessionInfo.title` 缺省 ≠ 清除**——前者是普通 `Option`（字段缺席 = 该实现没给），后者只有 `SessionInfoUpdate.title: null` 才是协议规定的显式清除；混为一谈会让 omp 一拉列表就擦掉 live 通知刚写好的标题。

**`session/list` 的三个设计约束**：
1. **探针连接**（`AcpClient::spawn_probe` / `SessionMode::Probe`）：不发 `session/new`。每次展开面板都起一个短命进程，走 `New` 会在 agent 自己历史里留一条空会话——面板往它正在展示的列表里掺数据。探针 client 的 `session_id` 是空哨兵，**不得**调用任何按 session 定位的方法。
2. **有界翻页**：`ACP_LIST_MAX_SESSIONS=200`（条目数）+ `ACP_LIST_MAX_PAGES=10`（页数）双维度——单页条目数由 agent 决定（opencode 实测固定 limit=100），只限总条数时一个每页回 1 条的实现就能把请求轮次放大到 200 次。触顶即停，`truncated=true` 由 UI 明示。
3. **不做能力 gate**（与 `session/delete` 的有意分歧）：能力位在实测实现里覆盖不一（omp 声明 `list` 却对部分会话不给 title），gate 会把「不支持」与「声明了但 RPC 失败」混为一谈；`Method not found: session/list` 原文已足以对用户如实交代（502 透出）。**例外**：`refresh_agent_title` 这条后台自动通道**要** gate（见上）。

**终端 OSC 标题刻意不用作会话名**：数据链路本来就在（`vt.rs::title()` → `WatchTarget.title` → tmux `#{pane_title}`），但实测内容是**状态串**——Claude Code = `⠹ agent is thinking`（`claude.toml:7` 的 spinner 正则）、Codex = `Codex — Action Required`、普通 shell = hostname；且 `agent/watch.rs` 只给「识别出 agent 的 pane」建 entry，普通 shell 标题进不来。拿它当名字会让侧栏每秒跳一次。

### 重连续接协议（seq + turn_snapshot / turn_state / turn_stats）

per-client 单调 `seq`（`handler::handle_session_update` 在累积器锁内分配，跨 turn 不重置），broadcast 载荷为 `SeqNotification{ seq, notification }`；WS `session_update` 帧带 `seq`（config/commands/replay 帧无 seq）。连接时 supervisor-hit 分支**先 subscribe 再 snapshot**（消除 gap，把重叠窗变为 seq 可解的重复窗）：发 `turn_state{active}`，若 active 再发 `turn_snapshot{row_id, text, blocks, seq, complete?, omitted_images?}`（`blocks` 已按 seq 合并图片侧存，故可携带超过 `MAX_FRAME_BYTES` 的原图帧；`complete=true` 表示覆盖整轮结构、前端可回写；`omitted_images` 为被图片预算拒收的张数）。前端据此按 `row_id` 收编在建消息、以 `seq` 为水位丢弃重叠重复帧（详见 frontend.md）。实时读数（`turn_stats`，见「turn 工作时长记账」）由同一 `spawn_turn_event_task` 的按秒 tick 携带：数值在后端从 turn 起点连续观测，重连/新标签页接上即推当前值，不存在前端重开观测窗的语义。

`prompt_done{stop_reason, row_id?, abnormal?}` 同样携带本 turn 的 `row_id`（另有 D1 的 `abnormal` 布尔量，见下）（与 `turn_snapshot.row_id` 同一个值，`None` = 本 turn 未折叠任何帧），供前端把 cooked blocks 精确回写到那一行。三个广播点（正常完成、cancel 兜底、reaper 超时）均经 `AcpClient::turn_row_id()` 取值——专用轻量访问器，**不走 `turn_snapshot()`**（后者克隆全量 `text` 并重新序列化整个帧窗口，为拿一个 id 不值得）。`row_id` 存活到下一次 `begin_turn`，所以定稿后仍可读。**`prompt_error{message, row_id?}`（2026-12-14）同样带 `row_id`**：`dispatch_prompt` 的 `send_prompt` 失败分支与连接崩溃看护（`CrashEvent{message, row_id}`，崩溃看护先 `finalize_turn` 取 timing.row_id）都填它；前端据此在错误路径也立即回写 cooked blocks（含 live 内存里的图片缩略图/占位），不写时字段省略。两路并发收尾时（崩溃唤醒 send_prompt 失败）可能各广播一条 Error，且竞速输掉 `finalize_turn` 的那条 `row_id=None`；前端会缓存首个无 `row_id` 错误的 turn 消息 id，迟到带 `row_id` 的错误据此补做回写（双条 Error 的到达顺序不再导致丢图）。

`abnormal`：本轮是否为**非正常结束**（`false` 时字段整个省略，故旧前端无感）。stopReason 的白名单判定（`end_turn`/`max_tokens`/`max_turn_requests` 为正常、`cancelled` 单独类目、其余含未来未知值一律非正常）**只在后端做一次**并经此字段下发——同一判断散在前后两端必然漂移，而漏判的代价是「turn 静默定稿、无任何失败痕迹」；**白名单之上还叠一条产出观测**（`classify_turn_end`）：本轮没有折叠过任何可见产出帧（正文/思考/工具/计划，`turn_accumulator` 的 `output_seen`，未知 `SessionUpdate` 变体按「有产出」处理以免误判失败）时判为 `Empty` 类目，同样 `abnormal=true` 并留 `system.turnFailed.empty` 痕 —— 这条窄口径针对的是实现把失败折成合法 `end_turn` 的形态（实测 pi-acp 把 provider 403 折成 end_turn，聊天流只剩空气泡，见 `docs/reference/acp-protocol-reference.md` §6.8）。`cancelled` 亦属非正常但它是用户主动行为、不算错误，故为 `false`，其留痕走 system 消息的单独文案。非正常结束时后端另写一条 `role='system'` 的 `chat_messages` 行（i18n key + 协议原文）并广播 `system_message`，故刷新/切设备后仍可见；留痕与 `turn_accumulator::finalize_turn` 同样按 prompt 世代幂等（只写一条）。详见 `docs/dev/plans/2026-09-19-acp-failure-visibility.md` D1-D3。

同帧还带 `duration{work_ms, wait_ms, tool_ms?, tps?, ttft_ms?, finished_at}?`（`AcpClient::turn_timing()`）：定稿瞬间结算好的读数与定稿时刻（`finished_at`，落库同一值），让耗时当场切换为「结束于 14:32」而不必等刷新读库。取值时机与存活期与 `row_id` 完全同理（`begin_turn` 才清，故定稿后仍可读；`None` = 该 turn 未经累积器定稿），口径与落库细节见「turn 工作时长记账」。

turn 结束信号（`prompt_done{stop_reason}` / `prompt_error{message}`）经 `AcpClient` 的 `turn_end_tx` broadcast 发给**所有** WS 连接（`spawn_turn_end_task`），与 `session_update`/`crash` 同模式。不能只回发起 prompt 的连接：prompt task 存活期跨 WS 重连，per-connection 通道会把结束帧发进死连接被静默丢弃，重连后的前端永远停留在 running 态。

### 权限审批帧协议（permission_request / permission_resolved / permissions_synced）

未决审批的权威在后端 `PermissionManager`（`src/acp/permission.rs`），支持**并发多个** `request_permission`（HashMap 按 id 挂起）。三条前端收敛路径：

- **事件驱动**：`handle_request` 广播 `permission_request`；`resolve` / `cancel_all`（用户应答、session cancel、reaper 权限超时 cancel）广播 `permission_resolved{id}`，所有连接据此出队。
- **连接重放 + 对账标记**：连接时逐条重放 `pending_events()`，完毕后发 `permissions_synced` 标记帧——前端清掉不在重放集合里的陈旧 banner（断连窗口错过 resolved 广播的过期项）。`restore_acp_session` 的新 client 无未决审批，同样发该标记清掉旧 client 遗留 banner。
- **resolve 失败收敛**：`permission_response` 消息 resolve 返回 false（审批已被其他连接应答 / cancel / 会话已释放）或 client 缺失时，向本连接回发 `permission_resolved{id}`，让陈旧点击收敛清除而非静默无响应。

前端侧为按 id 的**队列**（`chatStore.pendingPermissions`，上限 16 丢新到达项 + warn），UI 显示队首——单槽会被并发审批互相覆盖导致被覆盖项无 UI 入口、会话卡死。turn 收尾（`markDone`）**不得**清队列：合法清除只有上述三条路径（教训见 `docs/dev/debug-patterns/frontend-react.md` 模式 8）。

### 发送即自动恢复（进程已释放）

reaper 空闲回收 / 手动 release / 后端重启都会让 ACP agent 子进程离开 supervisor，但 WS 连接（`ws/acp.rs::handle_acp_ws`）不随之关闭——主循环仍持有 `notify_tx`，`client` 为 `Some`（连接已死）。此前用户此时发送 prompt 会命中死连接，`send_request` 报 "connection is no longer running" 原样透传前端。现在：

- **Prompt 到达时按需恢复**：`AcpClient::is_alive()` 组合显式 `alive: AtomicBool`（`shutdown()`/`disconnect()` 置 false——主动回收不触发 incoming EOF，仅靠 `is_incoming_closed()` 会误判死连接为存活）+ `!connection.is_incoming_closed()`（兜底 agent 崩溃的 EOF 路径）。client 缺失或已死 → 调 `restore_acp_session`（spawn agent + supervisor 注册 + 历史重放转发，与手动 `load_session` 复用同一流程），返回 `(new_client, replay_handle)`；replay 任务携带 load 结果（`JoinHandle<Result<(), String>>`），**仅 load 成功后**才经 `dispatch_prompt` 发送 prompt（避免与 replay 帧交错，更避免发进未加载/已死的会话）。前端零改动——重放走既有 replay 协议，`suppressReplay`（非手动 restore 且本地已有消息）自动丢弃重放内容帧，用户刚发的消息保留。
- **load 失败不发送 + 清理重试**：`session/load` 失败（agent 拒绝/进程死亡）时 replay 任务发 `load_failed` error 帧代替 `replay_end`，prompt 不 dispatch；同时若 supervisor 中仍是该 client（`Arc::ptr_eq` 防误删并发恢复的新 client）则 dispose + shutdown，让下次发送从干净状态重试恢复。
- **释放态发送的报错可读化**：`dispatch_prompt` 失败时若 `is_alive()` 已为 false（reaper 回收等在途 kill），不透传库的 "connection is no longer running"，改发「会话进程已释放，请重新发送以自动恢复连接」；连接存活时的 agent 侧错误仍原样透传。
- **连接时区分「已释放可恢复」与「已删除」**：supervisor miss 时查 `sessions` 行存在性。行存在（可恢复）→ 只发 `process_alive:false` 不发 `session_not_found`，前端保持 released 态、输入可用；行已删 → 发 `session_not_found` 标记 ended。
- **`acp_process_alive` 恒序列化**（`src/models/session.rs`，移除 `skip_serializing_if`）：此前 false 不出现在 `list_sessions` 响应，前端 3s 轮询整体替换 sessions 会把「已释放」态覆盖成 undefined，导致恢复按钮/DEAD 指示闪断。

### Multi-implementation compatibility

ACP is a protocol satisfied by multiple agent implementations. **Do not assume one implementation's behavior is the protocol.** For any field/notification/capability that is optional or may be absent, implement a fallback and document the divergence in code comments — but keep case-specific details out of AGENTS.md (they go stale). Before adding protocol-touching logic, verify the field's behavior across implementations rather than inferring the whole from one. (See AGENTS.md §8 多实现兼容性.)

已确认的行为差异：

- **`session/load` 历史回放为 agent 可选行为**：协议只要求 agent 接受 load 请求，是否把历史以 `session/update` 逐帧回放、回放多少条均不保证（omp 回放全量 285 条长历史，其他实现可能只回放部分或完全不回放）。因此后端重放转发必须边加载边并发转发（`ws/acp.rs`，broadcast 容量不构成上限，`Lagged` 仅告警不中断）；前端必须容忍空回放——staging 双缓冲在 `replay_end` 非空时才原子替换本地消息，空回放/失败保留 DB 水合的本地记录（`useAcpChat.ts` / `chatStore.commitReplay`）。
- **`session/load` 重放内容不只有正常消息（实测 Claude 适配器，2026-12-19）**：Claude 适配器会把 transcript 里的内部条目一起回放——压缩续写摘要（`This session is being continued from a previous conversation that ran out of context…`）与 `[Request interrupted by user]` / `[Request interrupted by user for tool use]` 标记以 `user_message_chunk` 下发；用户图片附件拆成与文字共享同一 `messageId` 的独立 `user_message_chunk`（image content block）；历史 `async_task_*` 通知也被原样重放。宿主分工兜底：后端 load 期间丢弃重放的 `async_task_*`（见「后台任务」）；前端过滤已确认的合成文本、按 `messageId` 合并文字/图片分片并给图片生成缩略图、丢弃未知 content 类型而不制造 SYSTEM 气泡（见 frontend.md「用户消息重放」）；`sync_messages` 还有 `would_drop_user_attachments` 守卫（区分真实附件/占位）。其它实现未必有此形态，不据此猜别家文案，未知内容保留/安全丢弃即可。
- **审批不一定都走 `session/request_permission`**：agent 内部的确认门（如 plan 模式的提案批准）可能在 agent 侧本地自动通过、完全不发 ACP 权限请求（实测 omp 的 propose 工具 4ms 内本地返回 "Plan approved"）。client 端无法拦截这类 agent 内部决策，权限 UI 只覆盖 agent 主动发来的 `request_permission`。
- **`session/cancel` 的取消状态清理是异步的（粘滞窗口）**：实测 codebuddy 2.161.4，cancel 之后 **0ms / 250ms** 内发出的新 `session/prompt` 会被秒回 `stopReason:"cancelled"`，响应**复用上一轮的 `requestId` 且不带 `userMessageId`**（即这一轮 agent 根本没跑），500ms 起才正常。ACP 规范里 cancel 只作用于发出时在途的那一个请求，因此「本轮没被请求过 cancel 却收到 cancelled」是实现缺陷而非协议语义。宿主侧兜底：`AcpClient::cancel` 记录 `cancel_requested_generation`（与 `prompt_generation` 同锁），`send_prompt` 据此对账——判定为粘滞取消则等 `STALE_CANCEL_RETRY_DELAY_MS` 后**原样重发**，上限 `STALE_CANCEL_MAX_RETRIES` 次，超限按真实终态返回交 WS 层留痕（不做固定延时：阈值随负载漂移；不做无界重发：同一句话被 agent 跑两遍是外部可见副作用）。触发场景就是聊天队列的「立即发送」（cancel → `prompt_done` → 同微任务 drain）。回归用例 `src/acp/fake_agent_tests.rs::stale_cancel_after_user_cancel_is_resent_not_swallowed`（fake agent `sticky_cancel` 模式复刻时序），规律见 `docs/dev/debug-patterns/platform-protocol.md` 模式 13。
- **`promptCapabilities.embeddedContext` 是可选能力，且 `ContentBlock::Resource` 有文本/二进制两种形态**：文本资源（`text`，@path 引用）在能力缺失时可降级内联进 text block；二进制资源（`blob`，文件附件）无文本形态可降级，因此未声明该能力时直接拒绝（前端置灰入口 + WS 层二次校验）。blob 的 `uri` 为名义 URI（`file:///{name}`）：系统 picker 不提供真实路径、内容由内联 base64 `blob` 自包含，接收方应消费 `blob` 而非按 URI 读盘。

## CLI Reference

CLI 为 clap 4 子命令结构（`src/main.rs` 定义枚举与 dispatch；`update` 逻辑在 `src/update.rs`）。**CLI 输出统一英文**（help、启动/停止/状态提示、错误消息），与前端 i18n（zh/en）相互独立。

```
omniterm <COMMAND>

Commands:
  start       Start the server (foreground by default; add -d/--daemonize to run in background, Unix only)
  stop        Stop the background server (sends SIGTERM via the PID file)
  status      Show server running status
  reset-auth  Delete all user accounts (use after forgetting the password, then start to set a new one)
  update      Self-update to the latest release

start options:
  -p, --port <PORT>       Listen port (default: 9077; dev.sh 各 worktree 经 -p 传 9777 [dev] / 9075 [preview]) [env: OMNITERM_PORT]
      --db <DB>           Database connection string [env: OMNITERM_DB]
      --jwt-secret <KEY>  JWT signing key [env: OMNITERM_JWT_SECRET] (auto-generates a random per-instance key under ~/.omniterm/ if unset)
      --auth-enabled      Force password verification [env: OMNITERM_AUTH_ENABLED] (accepts 1/0/true/false; DB value used if unset)
      --reset-auth        Delete all users before startup [env: OMNITERM_RESET_AUTH]
  -d, --daemonize         Run in background (Unix only; errors on Windows), logs appended to ~/.omniterm/<binary>.log; the parent process blocks until the daemon binds the port — on success it prints "OmniTerm vX.Y.Z started in the background — http://host:port (PID)", on failure (port in use / DB unreachable) it prints the error to the terminal and exits non-zero, never silently "succeeding"
      --debug             Force omniterm debug logging (equivalent to RUST_LOG=omniterm=debug, takes precedence over the omniterm level in RUST_LOG)
      --max-upload-body <BYTES>  Max total request body size for file uploads in bytes (default 200 MiB) [env: OMNITERM_MAX_UPLOAD_BODY]
      --cors-allowed-origins <ORIGINS>  Extra browser origins allowed to read the API cross-origin (comma-separated full origins, max 32 entries × 256 bytes; unset = same-origin only). Required when a reverse proxy rewrites `Host`; see "CORS 策略" [env: OMNITERM_CORS_ALLOWED_ORIGINS]
      --insecure-no-auth  Accept the risk of non-loopback listening with auth disabled (otherwise startup is refused) [env: OMNITERM_INSECURE_NO_AUTH]
      --proxy-domain <DOMAIN>  Base domain for subdomain reverse proxy (e.g. `omniterm.lan`) [env: OMNITERM_PROXY_DOMAIN]
      --proxy-max-body <BYTES>  Max request body size in bytes for the reverse proxy (default 2 MiB) [env: OMNITERM_PROXY_MAX_BODY]

stop / status / reset-auth options:
      --db <DB>           Database connection (used to locate the PID file) [env: OMNITERM_DB]

update options:
      --check             Only check for a new version, do not update
```

日志级别由 `RUST_LOG` 环境变量控制（`tracing_subscriber::EnvFilter`）：未设置时默认 `omniterm=info`（只输出 omniterm 的 info/warn/error，屏蔽 debug）；需要调试日志时用 `omniterm start --debug`（优先级高于 `RUST_LOG` 中 omniterm 的级别，其余 target 保留）或设 `RUST_LOG=omniterm=debug`（或更具体 target 如 `RUST_LOG=omniterm::tmux=debug`）。`dev.sh` 已兜底 `export RUST_LOG="${RUST_LOG:-omniterm=info}"`。**兜底盲区**：EnvFilter 无 catch-all，`RUST_LOG` 显式设置但不覆盖本 crate 时（历史实测：dev shell 残留旧仓库双 crate 名 directive 自 daemon 继承）未设置的默认值不生效，整个服务零日志——`main.rs` 检测到 directive 未覆盖 `omniterm*` 时追加 `omniterm=info` 保底（`rust_log_covers_omniterm`），自重启失败等关键诊断另经 `eprintln` 绕过过滤直写 stderr。

### `update` 渠道感知自更新

按 `current_exe()` 路径检测安装渠道，统一先查 GitHub `releases/latest`（semver 三态比对：相等→已最新；本地更新→提示 development build 不动作；远端更新→执行）：

| 渠道 | 判据 | 行为 |
|------|------|------|
| npm | 路径含 `node_modules` | 代跑 `npm install -g @gdwhisper/omniterm@latest`（透传退出码）。**不用 `npm update -g`**：`update` 受已安装 semver range 约束（不跨 major），且对平台二进制所在的 optionalDependencies 重解析不可靠。**平台差异（npm reify）**：先 retire（rename）旧包目录再就位新包、最后删 retire 目录。Windows 允许 rename 含运行中 exe 的目录但不允许 unlink（留 `npm warn cleanup ... EPERM`，属成功路径）；Linux unlink 运行中 exe 成功，旧 exe 路径此后成 ` (deleted)` 死路径——exec 自重启目标取更新前捕获的规范化路径即可（npm 就位新包后**复用同一路径**），`relaunch()` 对该路径做存在性预检，死路径转成明确报错而非裸 ENOENT |
| cargo | 位于 `$CARGO_HOME/bin`（fallback `~/.cargo/bin`） | 代跑 `cargo install omniterm`（不自替换，避免与 `.crates.toml` 元数据脱钩） |
| 其它（install.sh / 手动） | 兜底 | 下载平台 asset → sha256 digest 校验（GitHub API asset `digest` 字段，缺失则跳过）→ spawn `--version` 验证 → 同目录临时文件原子 rename 替换；目录不可写提示 `sudo omniterm update`（不自动提权）；Windows 走 rename-self-to-`.old` 手法 |

Asset 命名与 `install.sh` 平台映射表一致（`omniterm-{os}-{arch}`，Windows 为 `.zip`）。任何失败不留半更新状态（写操作全在临时文件，rename 是最后一步）。


**Web 端点**（`src/api/system.rs`，供 Sidebar UpdateBadge 用）：
- `GET /system/version` → `{current, latest, update_available, channel, container, restart_command, pending_restart, target_version, restart_supported}`。后端做 semver 比较（dev 领先时 `update_available: false`）；GitHub latest 结果进程内缓存（成功 TTL 15min、失败负缓存 5min，防匿名限流 60 次/时）；**主源失败按渠道降级**（`update::fetch_latest_version`）：npm → registry.npmjs.org 主包 `dist-tags.latest`（官方源，先于国内镜像）、cargo → crates.io packument `versions[0].num`、github_release → GitHub releases 页 302 `Location` 的 tag（HTML 端点不占 API 配额）——三者都不受 60 次/时/IP 匿名配额限制。降级只提供版本号不带 assets（探测不需要；自更新路径拿不到 assets 时明确报错，不拿空列表装出误导性的 "No release asset"）。**可选 GitHub 认证**：每次请求现读 `GH_TOKEN`/`GITHUB_TOKEN`（优先级同 `gh`，`GH_TOKEN` 优先），有值时带 Bearer，认证额度独立计（5000 次/时）；token 缺失、401/403、额度耗尽都与匿名失败同等按渠道降级，token 不落盘。两个变量同时列入 `pty_io::startup_leak_env_vars`，从 tmux/pty/ACP 派生进程剥离（`update` 派生的 npm/cargo/校验子进程也显式移除）；用户写在 shell 配置里的同名变量会被交互 shell 重新注入，不属剥离保证范围。主源与降级源都不可达 → 502，两个源的具体错误写 daemon 日志；前端 UpdateBadge 每 10min 轮询并在页面恢复可见/网络恢复时补查（失败保留 console 诊断），不会因单次失败或长期打开的标签页永久错过提醒。`container` 标记容器环境（`/.dockerenv` 或 `/proc/1/cgroup` 含 docker/containerd/libpod）：容器内自更新替换的二进制在容器重启后还原为镜像旧版，属无效更新，前端据此隐藏一键升级按钮并提示重新拉取镜像。`pending_restart` 标记二进制已就位但尚未重启，前端据此在版本号旁常驻显示 `REBOOT` 徽标。`restart_command` 按本进程 argv 忠实组装手动重启命令（`omniterm stop [--db X] && omniterm start [-d] <原参数...>`，daemon 态由 `DAEMONIZED` 标志补 `-d`、`--jwt-secret` 值脱敏），前端重启提示渲染它——启动参数因部署形态而异（`-H 0.0.0.0`/systemd/容器），写死默认命令会让用户照抄后丢参出事（见 AGENTS.md §8）。**npm 渠道的 argv[0] 归一**：该渠道进程的 argv[0] 是 node_modules 深处的原生二进制绝对路径，升级后旧包目录被 retire+delete、该路径随时失效——`restart_command` 对含 `node_modules` 的 argv[0] 一律回显 PATH 上的全局 shim `omniterm`，保证用户照抄可用；`current_exe_channel()` 的 canonicalize 在死路径上 ENOENT 时回退原始路径（渠道判定只依赖路径组成），否则 `/system/version` 整个 500、升级徽章消失，用户失去重试入口。
- `POST /system/update` → 一键升级。`try_lock` 全局锁防并发（占用中 409）；容器环境直接 400 `container_environment`；先 fresh 查询（绕开缓存，避免缓存期内版本已变），无新版 409 `already up to date`；fresh 查询主源失败时 **npm 渠道按 `fetch_latest_version` 降级拿版本号继续**（npm 升级不依赖 assets），其余渠道保持 502 明确报错（github_release 的自替换需要 assets，cargo 不支持一键）；`github_release` 走 `self_replace`，`npm` 走 `npm_upgrade`（300s 超时 → 504），`cargo` 编译耗时过长不支持一键 → 400 `unsupported_channel`（前端只显示命令提示）。**npm 渠道必须显式钉安装目标**（`npm_upgrade_args(exe)` 给 `install -g` 补 `--prefix <本进程二进制所在的前缀>`）：npm 的全局安装目录由「**运行 npm 的 node** 的位置」（npm 是可执行 JS shim，shebang 取 PATH 上第一个 node）叠加 npmrc / `npm_config_*` 决定，与 npm 脚本自身在哪无关——多 node 安装并存（nvm / hermes / volta / asdf / n）时，连「拥有当前安装的那个 node 自带的 npm」都会把新包装进**别的 prefix**、退出码仍是 0，而真正承载本进程的安装树纹丝不动（一键升级「假成功」：提示已更新、重启 exec 得到的还是旧二进制、徽标又变 NEW），实测见 `docs/dev/debug-patterns/platform-protocol.md` 模式 14。前缀推不出（Windows 的 `<root>/node_modules` 无 `lib` 层 / pnpm store / 非 npm 形态）时退化为默认安装目标，由装后版本校验兜底。npm 退出码 0 之后一律接 `verify_installed_version` 校验**实际装到的版本**（执行捕获路径的 `--version` 比对目标版本，不一致即明确报错且不写待重启状态）：镜像滞后装回旧版、装错 prefix 两类「退出码 0 但内容没变」都靠它兜底。升级成功记录目标版本与规范化 `exe` 路径，标记 `pending_restart: true`，成功返回 `restart_required: true` + `restart_supported` + `auto_restart: false`。**不自动调度重启**，重启时机交由用户选择。升级失败除 HTTP 响应外还 `eprintln` 留痕（远程实例唯一的事后取证来源）。
- `GET /system/restart-preflight` → `{pty, acp}`：当前会被重启中断的会话进程数（pty = 引擎常驻会话 map 条目数，即存活子进程；acp = supervisor 驻留 client 数，即会被 `shutdown_all` 回收的 agent 子进程）。**tmux server 是独立外部进程，重启不影响，故不计数**。前端在「立即重启」时先查询：两者为 0 直接重启；任一大于 0 则在面板内展开确认（含数量与「tmux 进程不受影响」提示），确认后才调 `POST /system/restart`。预检请求失败按「数量未知」显示同样的确认而不是静默跳过——宁可多一次确认，也不在有活跃会话时静默重启。
- `POST /system/restart` → 用户触发手动重启。**手动重启（Unix）**：`POST /system/restart` 触发后后端调度延迟任务（`RELAUNCH_DELAY`=3s，先让响应 flush 回前端）→ 回收 ACP 子进程（复用 `AcpSupervisor::shutdown_all`，包 `RELAUNCH_SHUTDOWN_TIMEOUT`=15s：回收依赖子进程退出确认，任一环节挂起会让 exec 永远执行不到，超时则告警后照常 exec，残留子进程过继给 init）→ `update::relaunch()` 用 `execv` 替换为新二进制。**exec 目标必须是替换前 `current_exe_channel()` 捕获的规范化路径**（rename 覆盖后该路径指向新二进制）——事后重新解析 `current_exe()` 在 Linux 上会拿到带 ` (deleted)` 的失效路径、exec ENOENT 静默不重启（macOS 巧合可用，见 `docs/dev/debug-patterns/platform-protocol.md` 模式 10）。`relaunch()` 对 exec 目标做存在性预检，死路径转成带指引的明确报错。**自重启链的诊断一律 `eprintln` 直写 stderr**（daemon 模式 stderr 即 log fd 指向的日志文件，前台模式直达用户终端）：tracing 受 RUST_LOG 过滤，npm 升级把旧包目录 retire+delete 后 `RUST_LOG` 里的旧 crate 名 directive 会让本 crate 整个静默（兜底见 CLI Reference 的 RUST_LOG 段），自重启失败必须保证可见。**PID 不变**：pid 文件、监听地址、daemon 身份零迁移；listen socket 由 tokio/mio 以 CLOEXEC 创建、exec 时内核自动关闭（无 `Address already in use`）；daemon 模式 log fd 非 CLOEXEC 被保留，新进程日志继续落同一文件。exec 参数剥离 `-d/--daemonize`（已在 daemon 环境，避免二次 double-fork 漂移 PID）。**exec 失败时旧进程继续服务**。前端重启监测按**版本比对**确认：`/api/v1/health` 返回 `version` 字段，UpdateBadge 每秒轮询，`version` 等于升级响应返回的 `version` 即整页刷新——不要求捕捉断连瞬间，远程接入（SSH 隧道拆线、后台标签节流）错过断连窗口也能确认切换；升级来源是 health 无 `version` 字段的旧实现时回退「断连→恢复」状态机；60s 未确认（如 exec 失败）显示「服务尚未切换到新版本」的手动重启提示，不再承诺自动刷新。Windows 无 exec 等价物（`stop` 亦不支持），返回 `restart_supported: false`，维持手动重启提示（渲染 `restart_command`）。tmux server 为独立外部进程，重启 omniterm 不丢任何终端会话。
- `delegate_captured()` 已收敛为私有 `run_captured(program, cmd, args)`（捕获输出、失败带 stderr 尾部返回 Result）专供服务器进程；CLI 的 `delegate()` 透传 stdio 且失败 `std::process::exit`，**严禁在服务器内使用**。两者都接收**已解析的程序路径**（`resolve_program()` 用 `which` 解析为绝对路径）再 spawn：Windows 上 `std::process::Command` 只按 PATH 补 `.exe`、不读 `PATHEXT`，传裸名 `npm` 会因实际只有 `npm.cmd` 而报 `program not found`；`which` 遵循 PATHEXT，且 std ≥1.77.2 对 `.bat`/`.cmd` 结尾的 program 自动用 cmd.exe 包装（含 CVE-2024-24576 转义）。npm 渠道的参数（含钉安装目标的 `--prefix`）由 `npm_upgrade_args(exe)` 生成。

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OMNITERM_DB` | 开发构建（debug / `target/` 下产物）`~/.omniterm/omniterm-dev.db`；release 正式安装按 argv0 推导（`~/.omniterm/<binary>.db`） | SQLite connection string（等价 `--db`）。开发构建固定走 `omniterm-dev`，杜绝 dev/preview 的 `target/debug/omniterm` 裸跑（无 `--db`）因 Cargo.toml name 统一而静默连正式版库（历史事故 20260812 / 20260823） |
| `OMNITERM_JWT_SECRET` | 无默认值；缺省时自动生成随机密钥并持久化到 `~/.omniterm/jwt_secret[_<实例后缀>]`（0600，后缀取自生效 db 的文件名，见「认证与鉴权」实例隔离） | JWT signing secret。不设公开默认值——可预测的密钥等于无鉴权 |
| `OMNITERM_AUTH_ENABLED` | 未设置时用 DB 值（`settings.auth_enabled`） | 强制密码验证开关（`1/0/true/false`），覆盖 DB 设置并写回。Docker/公网部署应显式设 1 |
| `OMNITERM_HOST` | `127.0.0.1` | 监听地址（等价 `-H`）；Docker 传 `0.0.0.0` 全网暴露 |
| `OMNITERM_PORT` | `9077` | 监听端口（等价 `-p`） |
| `OMNITERM_MAX_UPLOAD_BODY` | `209715200`（200 MiB） | 文件上传请求体总量上限，字节（等价 `--max-upload-body`）。files 路由的 `DefaultBodyLimit` 与流式写入的落盘中止阈值共用；超限返回 413 + 明确文案。axum 层限额额外 +1MiB multipart 封装余量，保证超限先由应用层计数触发 |
| `OMNITERM_CORS_ALLOWED_ORIGINS` | 未设置（= 仅同源） | 允许跨源读取 API 的额外 origin 白名单（等价 `--cors-allowed-origins`）。逗号分隔完整 origin；上限 32 条 / 单条 256 字节，超限 warn 后保留前 N 条或丢弃该条。**同源请求始终放行、无需配置**；仅在反代改写 `Host`（nginx 默认 `proxy_set_header Host $proxy_host`）或前后端不同 host 部署时才需要。不做 scheme 补全与大小写规范化（CORS 按字节比对）。见「CORS 策略」 |
| `OMNITERM_INSECURE_NO_AUTH` | 未设置（= 拒绝启动） | 非回环监听 + auth 关闭时的显式逃生门（等价 `--insecure-no-auth`，`1/0/true/false`）。不设则 `enforce_listen_auth` fail-closed 拒绝启动，见「Auth 安全模型」 |
| `OMNITERM_PROXY_DOMAIN` | 未设置（= 无子域名路由） | 子域名反代基础域（等价 `--proxy-domain`），见「Port-forward proxy」 |
| `OMNITERM_PROXY_MAX_BODY` | `2097152`（2 MiB） | 反代请求体上限，字节（等价 `--proxy-max-body`），见「Port-forward proxy」 |
| `FRONTEND_DIR` | release 构建未设置（= 内嵌前端）；debug 构建 `frontend/dist` | 前端静态文件目录。文件系统前端仅在**显式设置本变量**（Docker 以 ENV 注入；release 亦可自定义前端根）或 **debug 构建**（dev.sh 的 cwd=worktree + `pnpm build` 产物）时启用，目录不存在时回退内嵌资源。release 二进制不做隐式回退——防正式版在含 `frontend/dist` 的目录启动时静默服务本地旧 dist（2026-09-29：更新并重启后页面版本号仍是旧版；版本号是构建期注入 JS bundle 的常量，强刷无效）（`src/main.rs` 的 `fs_frontend_source`） |

**只认 `OMNITERM_*` 前缀**：通用名 `BIND_ADDR` / `BACKEND_PORT` / `DATABASE_URL` / `JWT_SECRET` 已全部弃用且**不再读取**（启动时若检测到会 warn 提示改名）。原因：这些名字会被继承的环境意外命中——开发实例派生的终端里启动 npm 正式版会被 `BIND_ADDR=127.0.0.1:<dev port>` 劫持（报 `Address already in use`），而 `DATABASE_URL` 是用户自己项目里极常见的变量（指向 Postgres 等），会让 omniterm 连错库。部署层改用 `OMNITERM_HOST` + `OMNITERM_PORT`（docker）或命令行参数（dev.sh）。

## Auth 安全模型

单账号密码认证（用户名可自定义，默认 `admin`，见下「用户名」），无状态 JWT（HS256，90 天）经 HttpOnly + SameSite=Lax cookie 传递。

- **实例隔离（cookie 名 + JWT 密钥，2026-09-15）**：实例身份取自**实际生效的 db** 文件名 stem（`instance_id`：`--db`/`OMNITERM_DB`/默认值 → `omniterm` / `omniterm-dev` / `omniterm-preview`），再经 `instance_suffix` 剥掉 `omniterm` 前缀得到后缀，派生出两样东西——cookie 名（`token_cookie_name`：正式版 `omniterm_token`，dev `omniterm_token_dev`）与 JWT 密钥文件名（`jwt_secret_file_name`：`jwt_secret` / `jwt_secret_dev`，均落 `~/.omniterm/`）。**必要性**：浏览器 cookie **不区分端口**，同 host 下 dev(127.0.0.1:9777) 与正式版(0.0.0.0:9077) 共用 `omniterm_token` 时后登录者会覆盖前者，又因当时共用同一签名密钥，被覆盖方仅因 `token_version` 不匹配而 401 → 症状是「dev 登录导致正式版自动登出」（反之 `ver` 巧合相等即串号登录）。正式版后缀为空 ⇒ **沿用无后缀历史名**，老用户登录态不失效；Docker 用卷内 `omniterm.db`，同样不受影响。dev/preview 升级后各需重新登录一次。**新增实例只需给 db 起不同文件名**，无需改代码。相关：`AppState.token_cookie`（读 cookie 的唯一来源，`auth::extract_token` 用它精确匹配 `<name>=`，故 `omniterm_token` 不会误读 `omniterm_token_dev`）；代理剥离侧则按 `is_omniterm_token_cookie` 前缀谓词剥离**全部实例变体**（`omniterm_token[_*]`），避免同 host 下别的实例 JWT 泄漏给上游目标服务。
- **密码验证总开关（`settings.auth_enabled`）**：**全新安装默认关闭**（免密码直接使用）；用户在 设置 → 认证 自行开启（首次开启要求设置密码）。**升级保护**：已有密码用户的部署在迁移后自动置 1，绝不静默降级；**Docker 部署默认 1**（`docker-compose.yml` 显式 `OMNITERM_AUTH_ENABLED=1`，因为 `OMNITERM_HOST=0.0.0.0` 全网暴露）。`OMNITERM_AUTH_ENABLED` 环境变量可强制覆盖并写回 DB。启动时若「鉴权关闭 + 非回环监听」**拒绝启动**（fail-closed，2026-09-26 起；显式逃生门 `--insecure-no-auth`，见 `docs/reference/auth-not-enforced.md`）。关闭状态下 `require_auth_mw` 直接放行、`/auth/check` 返回 `authenticated: true`，前端不显示登录页；开启状态恢复完整鉴权。开关 API：`GET|POST /auth/settings`（受保护；POST 为部分更新），本地免密另见下条。
- **密钥**：`OMNITERM_JWT_SECRET` 无公开默认值。缺省时启动流程生成 256-bit 随机密钥并按实例持久化到 `~/.omniterm/jwt_secret[_<实例后缀>]`（0600，见上条「实例隔离」）；容器/多实例场景建议显式设置 `OMNITERM_JWT_SECRET`（自动生成的文件随容器重建丢失，届时需重新登录）。
- **本地免密开关（`settings.local_auth_required`，2026-09-27）**：默认 `"1"`（本地也要求密码，不静默弱化既有部署）。置 `"0"` 后仅当 `auth_enabled` 开启时生效——`verify_request` 三序判定：auth 总开关关 → 全放行；否则本地免密开关关且 `auth::local_access::is_local_request` 命中 → 放行；否则验 token。判据四条件全真（对端回环 + Host 回环字面量 + Origin 缺失或回环 + 无 `x-forwarded-for`/`x-forwarded-host`/`x-real-ip`/`forwarded`），`peer` 取自 `ConnectInfo`（缺失 → fail-closed 不放行）。Host/Origin 解析复用 `ws::origin_guard`（`origin_host` 纯函数，唯一实现），`is_loopback_host` 与 `enforce_listen_auth` 收敛共用。开关 API：`GET|POST /auth/settings`（部分更新，两项都缺 400）；**无新增 CLI/env**（开关只走 DB + 设置页，`main.rs` 启动读取时缺失/脏值按 `'1'` fail-closed）。威胁模型（同机反代 / Vite 代理 / CSRF / SSH 隧道边界；**`Host` 客户端可控的信任前提**与实测证据见计划 D3 勘误二）见 `docs/reference/auth-not-enforced.md` 与 `docs/dev/plans/2026-09-27-auth-username-local-bypass.md`。
- **用户名（`users.username`，2026-09-27）**：migration `20260927_add_username.sql` 只加列（默认 `'admin'`，老库自动获得）；`normalize_username` 为唯一规范化真源（trim 后 1..=32 字符、禁控制字符，setup/change-username 共用）。JWT `sub` 写用户名，但**校验不比对 `sub`**——撤销仍由 `ver` 承担（改名 `token_version + 1`）。老 API 调用方不传 `username` 按 `admin` 比对，行为与「仅密码」等价。
- **token 吊销（`users.token_version`）**：JWT claims 携带 `ver`，验证时（`auth::verify_token_for_state`）与 `users.token_version` 比对。登出、改密与改名均递增版本号 → 所有旧 token 立即失效。升级到本机制后所有存量 token 失效一次，需重新登录。
- **登录限流（`auth::LoginGuard`，`src/auth/rate_limit.rs`）**：IP 维度滑动窗口（5 次失败 / 5 分钟），超限返回 429 且不再执行 bcrypt。覆盖 `/auth/setup`、`/auth/login`、`/auth/change-password`、`/auth/change-username`（后两者的 current_password 验证是等价暴力面）。成功登录/改密/改名清零窗口。**按 IP 记录表有界**：tracked IP 上限 `MAX_TRACKED_IPS`（4096，单人产品 + NAT/VPN 冗余量；实测每 key 约 200 B ⇒ 满表约 0.8 MB），超限按 `last_seen` 淘汰最旧（读路径也刷新 `last_seen`，故是 LRU 而非插入序）；`is_blocked` 纯查询不插 key。淘汰的代价仅限「该 IP 已滑出 5 分钟窗口的时间戳」，不削弱防爆破（真正的速率上限由 bcrypt cost 10 决定）。四个 handler 中前两个是 public，后两个虽在 protected 组，但 `auth_enabled=0` 时 `verify_request` 全放行 ⇒ 四者均无 token 可达。
- 登录失败与无用户均 sleep 1s（响应时间一致防枚举）；用户名不匹配同样计入失败并走同一 1s 延迟；密码 bcrypt cost 10 存储，不落日志。

## Settings 表

`migrations/20260801_add_settings_table.sql`：全局 KV 设置（key → value 字符串）。当前 key：

| key | 语义 | 消费方 |
|-----|------|--------|
| `auth_enabled` | 密码验证总开关（`'1'`/`'0'`） | `main.rs` 启动注入 `AppState.auth_enabled`；`POST /auth/settings` 切换 |
| `local_auth_required` | 本地访问是否同样要求密码（`'1'`/`'0'`，缺失/脏值按 `'1'` fail-closed；默认 `'1'`） | `main.rs` 启动注入 `AppState.local_auth_required`（仅 `auth_enabled` 开启时生效）；`POST /auth/settings` 切换；判据见 `auth::local_access` |
| `acp_idle_recycle_min` | ACP 空闲回收阈值（分钟，值域 1..=60） | `main.rs` 启动解析（缺失/非数字回退 `IDLE_RECYCLE_SECS`=300s）注入 `AppState.acp_idle_recycle_secs: Arc<AtomicU64>`；`src/acp/reaper.rs` 每个 tick 动态 `load`（运行时热更新） |
| `acp_perm_timeout_mode` | 权限请求超时模式（白名单 abort/auto/wait） | `main.rs` 启动解析（缺失/非法回退 abort）与 `acp_perm_timeout_secs`（秒，0=「总是」档或 30 秒倍数 ≤3600，缺失/非档位回退 1800s；再退旧的 `acp_perm_timeout_min` 分钟键）一起注入 `AppState.acp_perm_timeout: Arc<PermissionTimeoutConfig>`（AtomicU8 模式 + AtomicU64 秒）；reaper 每个 tick `snapshot()`（运行时热更新） |
| `proxy_enabled` | 端口转发代理全局开关（`'1'`/`'0'`；缺失/脏值按开启，保持既有行为） | `main.rs` 启动经 `load_proxy_policy` 注入 `ProxyState.policy`；`PUT /settings/proxy` 热替换；`/system/info` 的 `proxy_enabled` 供前端门控链接重写 |
| `proxy_port_mode` | 代理端口策略（`default` = 现有安全范围；`allowlist` = 仅清单内端口；缺失/脏值回退 `default`） | 同上；`ProxyPolicy::decide` 在每个代理请求热路径读取内存快照 |
| `proxy_allowed_ports` | 严格模式放行清单（JSON 数组，最多 64 条；黑名单/自身端口在加载与写入时均拒绝） | 同上；`allowlist` + 空清单 = 全拒 |

**ACP 空闲回收阈值 API**（`src/api/settings.rs`，挂载在 `require_auth_mw` 保护路由组）：`GET /api/v1/settings/acp-idle-recycle` 返回 `{minutes}`，无记录/非数字回退默认 5；`PUT` 校验分钟值 1..=60（越界 400），合法则 upsert settings 表并热更新内存秒级阈值（分钟×60）。`run_reaper(supervisor, idle_recycle_secs, perm_timeout)` 的 idle 判定每次读取该共享值，改配置无需重启即生效。`IDLE_RECYCLE_SECS` 保留为 DB 无配置时的兜底默认。

**权限请求超时配置 API**（同文件同路由组）：`GET /api/v1/settings/permission-timeout` 返回 `{mode, seconds}`，无记录/模式非法/非档位值逐项回退 `abort` + 1800 秒；`PUT` 校验 `mode` 白名单（abort/auto/wait，越界 400）与秒值档位 `is_valid_perm_timeout_secs`（`0` = 「总是」档，或 ≤3600 的 30 秒倍数；越界 400），合法则 upsert `acp_perm_timeout_mode` / `acp_perm_timeout_secs` 两个 key、删除 2026-10-01 前的分钟制旧键 `acp_perm_timeout_min` 并 `PermissionTimeoutConfig::store` 热更新。档位规则与解析（含旧分钟键回退）是 `acp::reaper` 的纯函数，有单测。reaper 每 tick 读 `(模式, 秒级阈值)`：`abort` 走原 cancel+kill 路径（先写带详情的 system 消息）；`auto` 调 `auto_advance_permissions`（`pick_auto_option` 逐笔应答，上限 `MAX_PERM_NOTICE_REQUESTS`=5 条/ tick 的告知消息；一笔都解析不出时降级 abort）；`wait` 无动作。**阈值为 0（「总是」档）= 没有超时触发点**：auto 视为立刻到点（请求一出现即自动应答，不等待），abort/wait 则永不超时，且与 wait 同样跳过 prompt-stale 定稿（否则「等审批」的回合会被误判卡死）。

**代理安全配置 API（P4，2026-10-26）**：`GET /api/v1/settings/proxy` 返回内存中的生效策略 `{enabled, mode, allowed_ports}`（默认 `true/default/[]`）；`PUT` 严格校验 mode 白名单、清单 ≤`MAX_PROXY_ALLOWED_PORTS`、每个端口过 `is_port_allowed` 硬边界（<3000、黑名单、黑名单段、自身端口一律 400），合法则 `upsert_settings` 事务写三 key、整体替换 `ProxyState.policy` 快照并写 `proxy_settings_changed`；相同值 no-op（不写库、不审计）。读取/写入统一走 `get_setting` / `upsert_settings` 共享助手（禁止再抄 SQL）。

## Projects 表

定义在 `migrations/20260625_workspace_to_project.sql`（从 `workspaces` 重建）+ `migrations/20261011_add_project_position.sql`（排序列）。

| 列 | 类型 | 说明 |
|----|------|------|
| `id` | TEXT PK | UUID |
| `target_id` | TEXT? FK | 归属 target（旧概念残留） |
| `name` | TEXT | 项目名 |
| `path` | TEXT | 项目根路径 |
| `created_at` | TEXT | RFC3339 |
| `position` | INTEGER NOT NULL | 侧栏展示顺序（拖拽排序）。**排序口径 `position ASC, created_at DESC`**（created_at 兜底同秒创建）；迁移回填按旧口径 `created_at DESC`（rowid 破同秒平局，确定性）；新建项目取 `MIN(position)-1` 置顶（保持历史「最新在上」）；`PUT /projects/order` 一次拖拽把 position 重写为 0..n-1（负漂移归一） |

## Sessions Table

定义在 `migrations/20260620_init.sql` + `20260625_workspace_to_project.sql` + `20260715_add_runtime_kind.sql` + `20260812_add_last_cwd.sql` + `20260823_add_sessions_archived_at.sql` + `20260830_add_work_time.sql` + `20260913_add_config_options_snapshot.sql` + `20261007_add_usage_snapshot.sql` + `20261016_add_session_agent_title.sql`。

| 列 | 类型 | 说明 |
|----|------|------|
| `id` | TEXT PK | UUID |
| `project_id` | TEXT FK | 所属项目 |
| `workspace_path` | TEXT | 工作目录 |
| `name` | TEXT? | 用户可见名 |
| `tmux_session_name` | TEXT? | 引擎内会话键（冻结列名，两引擎共用，D10）：tmux 为 `lt_xxxxxxxx`，pty 为 session id；ACP session 为 NULL |
| `hook_enabled` | BOOLEAN | 是否注入了 agent hook |
| `hook_status` | TEXT? | hook 运行状态 |
| `created_at` | TEXT | RFC3339 |
| `runtime_kind` | TEXT NOT NULL | `tmux` \| `acp` \| `pty`。DEFAULT `tmux`（无 CHECK 约束） |
| `acp_session_id` | TEXT? | ACP adapter 分配的 session id；tmux/pty session 为 NULL |
| `agent_id` | TEXT? | 关联的 `agents.id`；仅 `runtime_kind='acp'` 有值 |
| `last_cwd` | TEXT? | pty 会话前台进程 cwd 的最近采样（30s 回写，D5 重建用）；tmux/acp 为 NULL |
| `archived_at` | TEXT? | 归档时间；NULL = 未归档 |
| `work_ms` / `wait_ms` | INTEGER NOT NULL | ACP turn 累计：agent 实际工作时长 / 等人工审批挂起时长。**turn 定稿时增量写入**（非读时聚合，也非会话存活时长）；tmux/pty 会话恒 0。当前无 UI 消费者（侧栏 badge 已回退，见「turn 工作时长记账」） |
| `turn_count` | INTEGER NOT NULL | 已定稿 turn 数（同一次增量写入）；消费者情况同上 |
| `last_turn_at` | TEXT? | 最近一次 turn 定稿时刻；随 `list_sessions` 下发，当前无 UI 消费者（记账留档，供排序/展示接入） |
| `config_options_json` | TEXT? | 最后一次已知的完整 `configOptions` 快照（ACP 序列化形态），已结束会话经 `GET /messages` 下发供配置栏置灰只读展示；NULL = 从未收到过配置。随 sessions 行删除自然清理 |
| `usage_json` | TEXT? | 最后一次已知的 `usage_update` 快照（used/size/cost），刷新 / 换设备后经 `GET /messages` 的 `usage` 字段恢复用量徽章；NULL = 从未收到过 usage 或超限跳过。随 sessions 行删除自然清理 |
| `agent_title` | TEXT? | agent 侧会话标题快照（live `session_info_update.title` / `session/list` 的 `SessionInfo.title`）。**仅作展示兜底**：显示口径恒为 `name ?? agent_title ?? ${agent}_${MMdd-HHmmss}`，故 `name` 非空（用户手写过）时本列被完全忽略——「用户命名不被 agent 自动标题覆盖」由此保证，**不需要 provenance 标记列**。NULL = agent 从未提供过标题。写入收口在 `acp::title::persist_title`（512 字节上限防无界、同值跳过防写放大）；`session/list` 的批量回填在 `acp::title::backfill_from_list`。设计与多实现实测见 `docs/dev/plans/2026-10-16-session-title-backfill.md` |

创建 session 时 `runtime_kind` 枚举默认 `Acp`（ACP 阶段推进所致）；
创建路径显式传 `'tmux'` / `'pty'` 分流到对应引擎。pty 会话惰性 spawn：
创建只写 DB 行，进程在首次 WS attach / files 解析时由 PtyEngine
resolve-or-create。Phase 4 将把前端创建入口默认翻转为 `'pty'`。

## Terminal Input Path（tmux escape-time）

交互输入链路：xterm.js `onData` → WS binary → `ws/terminal.rs` 读循环 → mpsc → 写线程 `libc::write` 到 PTY master fd（`tmux/pty_io.rs`，刻意绕开 `portable_pty::MasterWriter` 的 Drop 注入 `\n\x04` 问题）→ PTY slave 上的 tmux client → tmux server → pane。**不走 `send-keys`**（`send-keys` 仅用于会话启动命令）。

**tmux escape-time 行为差异**：tmux 收到孤立 `\x1b` 后会等待 `escape-time`（默认 500ms）以区分 Alt/功能键序列。后果：1) 单次 ESC 延迟 500ms 才转发给 pane；2) 窗口内连按两次 ESC 被合并为 `\x1b\x1b`（Alt+ESC）一次转发。对需要连按 ESC 中止任务的 agent TUI（如 opencode 的 "esc again to interrupt"）这等于 ESC 完全失效。因此 `ws/terminal.rs` 的 `build_tmux_attach_cmd`（unix 版）在 spawn tmux client 时链式执行 `set-option -s escape-time 10 \; new-session -A`（server 级选项，一次生效覆盖全部会话；取 10ms 而非 0 以免慢速链路上转义序列被拆断）。

**psmux 链式命令行为差异（Windows，踩坑）**：Windows 上 tmux 由 psmux 平替（winget 安装同时提供 `tmux.exe`/`psmux.exe`/`pmux.exe` 三个别名，`-V` 均输出 `tmux 3.3.6`，无法在运行时靠 binary 名或版本号区分实现）。真 tmux 的 `;` 链式多命令执行完后照常进入交互 attach；**psmux 一旦命令行含多条命令就进入一次性命令模式，执行完直接 exit 0，不 attach**——终端只剩 "attached" 提示、无 shell 输出。因此 `build_tmux_attach_cmd` 按平台 cfg 拆分：windows 版只跑纯 `new-session -A -s <name>`（create-or-attach 语义 psmux 支持正常），escape-time 改由 attach 前单独一次性 `tmux set-option -s escape-time 10` 设置（fail-silent；一次性 psmux 命令实测 ~40ms，故 fire-and-forget 不阻塞 attach，且成功一次后用进程内 AtomicBool 缓存跳过——escape-time 是 server 级持久选项）。另：psmux attach 时会先发 DSR 光标探针 `\x1b[6n` 并等待终端回复（xterm.js 会自动回 `\x1b[1;1R`），在非交互管道下 attach 类命令只打印版本号即退出，诊断时必须走真实 ConPTY 链路。

**Windows 会话切换延迟基线**：每次切换 = 新建 WS + 重新 spawn psmux client。实测分解：ConPTY openpty ~8ms、spawn ~26ms、attach 首字节 ~18ms、DSR 探针往返 + 全屏重绘 ~45-140ms，合计 ~100-200ms（Linux+tmux 全链路 <10ms，故 `[已连接]` 横幅在 Linux 上瞬间被重绘覆盖无感知，Windows 上可见短暂停留）。这部分是 Windows 进程创建 + psmux 重绘的固有成本，进一步优化需要保活 client/连接池（属 pty-engine 计划 Phase 5 范围，不在 tmux 冻结代码内做）。

## tmux control-mode 子进程生命周期与假死防护（2026-09-22）

背景事故与修复计划：`docs/dev/plans/archive/2026-09-22-tmux-server-shutdown-hang.md`（实施偏差见其「实施勘误」章）。落点约束：P0-1/P0-2/P1-3 按「致命 bug 修复」豁免进 `src/engine/tmux/`；探测/分类/自愈/监控落引擎无关的 `src/health/`（ADR D4，冻结边界不解冻）。

### control-mode 子进程生命周期（PDEATHSIG + spawn 线程边界）

每个 tmux 终端 WS 的活动监控连接 spawn 一个 `tmux -C attach-session` 子进程（`ControlModeClient::spawn_client`，`src/engine/tmux/control_mode.rs`）：

- **PDEATHSIG（Linux）**：spawn 前 `pre_exec` 挂 `prctl(PR_SET_PDEATHSIG, SIGKILL)` + `getppid()` 复查（fork→prctl 竞态窗口内父已亡则 `_exit(1)`）——父进程死亡（崩溃 / panic-abort / SIGKILL）时**内核直接杀子**，覆盖 `stop()`/`Drop` 到不了的路径。pre_exec 闭包 async-signal-safe。
- **fork/exec 固定在长寿命 spawn 线程 `omniterm-tmux-spawn`**（`control_mode.rs::spawn_thread`）：PDEATHSIG 语义跨内核有差异——本机 kernel 7.0 实测**进程退出**触发，man prctl / kernel.org #43300 / dotnet/runtime#96470 记载按**创建线程**终止触发；spawn 边界钉在不随调用方消亡的线程上，「线程死亡不误杀」是结构保证而非纪律约定。**禁止**包 `spawn_blocking`（阻塞池线程空闲 ~10s 退役，会在按线程触发的内核上误杀活客户端）。spawn 点留 VERIFIED 注释（integration-checklist A.1/A.2）。
- **注册/注销挂 spawn / reap / stop 三路径**：spawn 成功即登记；常驻收割任务（`reap_child`，`Child` 句柄唯一所有者，P2-2）观测到子进程退出即注销；`stop()` 收尾注销（覆盖 `ensure_session` 死连接重建的替换路径）。按 pid 幂等，实例内死条目不滞留。
- **pty 子进程不做 PDEATHSIG（D1）**：父死时 pty master 全关触发 pty(7) 可捕获 SIGHUP，保留用户 shell/agent 收尾机会；SIGKILL 会把可收尾挂断升级为不可捕获强杀。
- 与常驻收割任务兼容：PDEATHSIG 只在父进程/线程死亡时触发；存活期子进程被杀/自退仍由收割任务恰好 `wait` 一次，不产生新僵尸。

### 登记表与启动对账（`engine/tmux/client_registry.rs`）

- 登记载体：`~/.omniterm/<实例>-<pid>.clients`（tmp+rename 原子写；实例 = 生效 db stem，即 dev.sh 的 `BRANCH_BINARY_NAME`）；启动扫描该目录下**全部**登记文件（覆盖上一实例与跨实例残留，D2），优雅退出删自己的文件（挂显式 shutdown 路径、不挂 Drop），孤儿登记文件超期回收（内容已空 ∧ 文件名实例 pid 已死 ∧ ≥300s）。不落 DB。
- 登记内容 `(pid, spawn_ppid, start_key, session)`；**上限 `MAX_TRACKED_CLIENTS=256`**（session 名 ≤255 字节 UTF-8 边界截断，文件总量有界）。超限策略：先清已死条目，仍满则拒登新 spawn + WARN 降级——父死兜底是 PDEATHSIG，登记缺失不构成泄漏。
- 启动对账 kill 谓词（`is_orphaned_tracked_client`，与 `process_identity` 共享真源）：argv 结构化 `["tmux","-C"]`（逐元素前缀相等，拒绝子串匹配——`vim 'tmux -C.md'` 不命中）∧ 当前 ppid ≠ spawn_ppid（**不用「PPID=1」**——孤儿可能被 subreaper 收养）∧ start_key 未变（PID 复用检测；变了安全跳过不误杀）。击杀走 pidfd SIGKILL（内核级免疫 PID 复用，收口 check-then-kill 的 TOCTOU）；非 Linux 回退 `kill(2)` + 谓词复查。

### 聋 server 健康 / 自愈 / 孤儿监控（`src/health/`）

「聋 server（deaf server）」= `server_exit=1` 且事件循环存活、accept 后立即 close 的半死态（所有新 tmux 命令报 `server exited unexpectedly`，无人值守下无限期持续）。

- **四态分类**（`classify.rs` 纯函数，判定唯一真源）：`Healthy / NoServer / Deaf / Other`。只有 `Deaf` 允许触发自愈；`Other`（EACCES / socket 属主冲突 / tmux 缺失 / psmux 等其余失败）一律不动——误分类的尾部风险是 SIGKILL 健康 server、毁掉全部会话。**签名只判 stderr**：stdout 是会话列表数据通道，会话名可含签名串，stdout 子串匹配会把健康 server 误判成聋（自愈误杀入口）。
- **30s 探针**（`probe.rs`，`DEAF_PROBE_INTERVAL=30s`）：`tmux list-sessions` + 失败可疑时 socket 探针复核（connect 后立即 EOF = Deaf 签名；阻塞无输出 = 正常——握手由客户端先发；拒绝/文件不存在 = NoServer；其余 = Inconclusive 不作自愈依据）。连续 `DEAF_CONFIRM_COUNT=3` 次 Deaf 才告警立哨，此后第 3/6/9… 次复告（持续聋不能只留一条告警沉进日志海）。
- **内建自愈「重建 tmux server」**（`heal.rs`，ADR D3）流程（顺序即安全顺序）：**单飞锁（try_lock 失败立即 409 `heal_in_progress`）→ 当场重探针确认仍聋（否则 409 `not_deaf`）→ `/proc/net/unix` St=01 LISTEN 行反查 socket inode（同 Path 的 St=03 已连接行必须过滤）→ 扫 `/proc/<pid>/fd` 找 `socket:[inode]` 属主 + `readlink /proc/<pid>/exe` 基名 == `tmux` 复核身份（cmdline 会被 setproctitle 改写，只认 exe）→ SIGKILL → 删 stale socket** → 下一条 tmux 命令自动重建（tmux 自身行为）。找不到属主 / 身份复核不过 / inode 多属主（>1 个 exe==tmux）一律**放弃击杀**（绝不猜 PID）；删 socket 失败不回滚击杀（200 + `socket_removed:false`）。幂等论证：单飞 + 重探针保证并发双击/多标签重复触发不会命中已自动重建的健康新 server。全程结构化 info 日志——自愈是 omniterm 唯一向 tmux server 发信号的路径（计划 §8 例外），日志是事后取证唯一线索。
- **孤儿堆积监控**（`orphan.rs`，P1-2 先兆指标）：已登记条目走同一孤儿谓词（argv 结构化 ∧ ppid≠spawn_ppid ∧ start_key 未变）；未登记进程走近似谓词（argv 结构化 ∧ ppid==1）——**subreaper 盲区**如实注明（被 subreaper 收养的未登记孤儿会漏计，只少计不误计；计划原文要求的「socket 归属反查」实测不可实现，`/proc/net/unix` 已连接客户端侧条目无 Path）。`ORPHAN_WARN_THRESHOLD=5`，超阈值**且较上轮增长**才 WARN（防刷屏）。
- **状态语义**：`consecutive_deaf`（非 Deaf 清零，饱和封顶 `CONSECUTIVE_DEAF_CAP=u32::MAX` 不回绕）承担「进行中」；`last_deaf_at` = 最后一次判聋时刻、恢复后粘滞保留（历史标记）。
- 判定纯函数落 `health/classify.rs`，`engine/tmux/mod.rs::list_sessions` 反向依赖 `health::classify`——叶子工具层依赖（与 `process_identity` 同模式），未解冻冻结边界。周期任务刻意**不与** `agent/watch.rs`（1s）合流（评估结论见计划实施勘误 ⑱）。

### tmux `list_sessions` 失败语义收窄（S2 禁吞异常）

`engine/tmux/mod.rs::list_sessions` 失败分支判定真源 = `health::classify::classify_list_sessions_failure`（只查 stderr）：stderr 含聋签名 ⇒ 上抛 Err（**不再吞成空态**——旧判据「no server running ∨ stdout 为空 ⇒ 无会话」恰好被聋 server 命中，正是事故的 S2 吞异常点）；stderr 含 `no server running` ⇒ 空态；**空 stdout 且无签名 ⇒ 空态**（保留的 psmux 多实现行为，见下表）；其余 ⇒ Err。注意与四态分类的分工：探针侧「失败 + 空 stdout 无签名」归 `Other`（可被 socket 探针实锤升级），`EmptyStdout` 只存在于 `list-sessions` 空态收窄这一个函数。

### 多实现/平台差异表（AGENTS §8）

| 维度 | 差异 | 兜底 |
|---|---|---|
| PDEATHSIG | `prctl(2)` 仅 Linux；macOS/Windows 无等价物 | 启动对账（登记表）兜底清孤儿；孤儿监控可观测堆积 |
| PDEATHSIG 触发语义 | kernel 7.0 实测 = 进程退出触发；man prctl / kernel.org #43300 / dotnet/runtime#96470 = 创建线程触发，跨内核不可依赖 | fork/exec 固定长寿命 spawn 线程 `omniterm-tmux-spawn`，两种语义下均安全 |
| 进程身份来源 | Linux `/proc`（stat + cmdline，实测口径）/ 其余 Unix `ps -o pid=,ppid=,lstart=,args=`（`args=` 丢失 argv 边界，弱匹配；macOS 未实测）/ Windows `sysinfo`（start_time 秒级；未实测） | 身份读不到一律 fail-closed（不发信号 / 跳过击杀 / 视为未运行） |
| socket 健康探针 | Windows（psmux）无 unix domain socket 路径语义 | 探针降级 `Inconclusive` + 一次性 WARN，不作自愈依据 |
| heal inode 反查 | `/proc/net/unix` + `/proc/<pid>/fd` 仅 Linux；macOS/Windows 不可用 | WARN + 500 **拒绝击杀**（不猜 PID）——已知限制见 `docs/reference/archive/user-testing.md` §19 |
| `list-sessions` 空 stdout | psmux/Windows 可能以非零退出 + 空 stdout 表示无会话（Windows 行为未验证，标注「不确定」） | 判定真源保留 `EmptyStdout` 空态；聋签名仍压过它 |
| `TMUX_TMPDIR` 与 socket 解析 | **未确证**：tmux(1) 文档口径说 `<TMUX_TMPDIR\|/tmp>/tmux-<uid>/default`；本机 tmux 3.4 实测疑似忽略该变量 | 按文档口径实现 env 覆盖；路径推错最坏退化为 socket 探针证据缺失（`Inconclusive`/`NoServer`），分类主判据是 stderr 签名，不会把非聋判成聋 |


## Agent 屏幕状态检测（agent_watch / agent_detect）

herdr 借鉴（P0，`docs/reference/herdr-reference.md`）。tmux 会话中 agent CLI（Claude/Codex/Qoder）的 Running/Waiting/Idle 状态由**屏幕检测**判定，作为状态权威覆盖 hook 上报的 `agent_state`（Claude/Codex 的生命周期 hook 事件流不完整）；hook 仍独家提供 `attention_reason` / `agent_event` / `agent_nonce`。

链路：`agent_watch::spawn`（main.rs 启动，1s tick）→ `tmux list-panes -a` 列出活动 pane → `process_info::foreground_pid`（Unix 读 `/proc/<pid>/stat` tpgid；Windows 回退进程树）+ `read_process_cmdline` 识别 agent 种类 → `tmux::capture_screen` 取可见屏 → `agent_detect::evaluate`（TOML manifest 规则，优先级降序首中即停）→ `Debounce`（Running/Waiting 立即发布；Idle 需连续 2 tick 确认，除非规则带 `visible_idle` 证据）→ 内存快照。消费端：`api::sessions::list_sessions` / `list_external_sessions` 查询时合并（前端沿用既有 3s 轮询，无新增推送通道）。跳扫描优化：`#{window_activity}` 未变且已发布 Idle 时跳过 capture。

规则清单在 `src/tmux/manifests/*.toml`（`include_str!` 内嵌，测试断言编译数量防无声丢规则）。regex 区分大小写（herdr 原始模式内嵌 `(?i)`），`contains` 不区分；`prompt_box_body` / `after_last_horizontal_rule` 等 region 提取时剥离盒线字符（│┃║）以便行锚定模式命中。

**tmux -F 行为差异（踩坑）**：tmux 会把 format 字符串里的非打印字节按八进制转义为**字面文本**输出（`\x1f` → 4 字符 `\037`），因此 `-F` 分隔符不能用控制字符。`agent_watch` 用 `:`（tmux 会话名禁止含 `:`，中间字段均为数字，自由文本 `pane_title` 放末尾整体保留）；`mod.rs::list_sessions` 用 `|`（会话名放末尾 rejoin）。
