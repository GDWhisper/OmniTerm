# OmniTerm

Web 版 tmux/pty 终端管理器，一个浏览器标签页观察并驱动多个 AI coding agent。Rust (Axum) 后端 + React (Vite/TS) 前端，FSL-1.1-MIT。`CLAUDE.md` 是本文件的符号链接。

## 关键目录

- `src/` — Rust 后端（`api/` 路由、`ws/` WebSocket、`acp/` agent 协议、`engine/` 终端引擎 pty/tmux、`proxy/` 端口转发）；架构见 `docs/architecture/backend.md`
- `frontend/src/` — React 前端（`components/`、`stores/` zustand、`hooks/`）；架构见 `docs/architecture/frontend.md`
- `migrations/` — SQLite 迁移（新增即登记，勿改已有文件）
- `tests/` — Rust 集成测试；前端测试与源码同目录放置（`*.test.ts`）
- `docs/` — 开发文档，改动前按下文「文档索引」强制比对
- `.env.local` — 分支专属变量（端口/域名/数据库隔离标识，**gitignored**，各 worktree 独立，缺了先问维护者要，勿自行编造）

## 常用命令

```bash
./dev.sh start|restart|stop|status|logs   # 开发环境唯一入口（禁止直接 cargo run / target 二进制）
./dev.sh test [cargo test 参数]           # Rust 测试（自动注入本 worktree 实例库与端口；默认 --workspace）
cargo test --workspace                    # Rust 全量测试（裸跑等价，库目标由测试自身解析，见测试约定）
cargo test <名称> -- --exact              # 单个测试；跑 tests/ 下某个集成测试加 --test <文件>
cd frontend && pnpm lint                  # ESLint
cd frontend && pnpm test <过滤>           # vitest 单测（package.json 已是 vitest run，直接跑）；性能基准单独用 pnpm bench，不进 test
cd frontend && pnpm build                 # 构建，含 typecheck
cd frontend && pnpm exec tsc -b           # 前端 typecheck
cargo fmt --all && cargo clippy --quiet --workspace --all-targets -- -D warnings
./scripts/check-doc-index.sh              # 校验本文件文档索引完整性（提交前自动跑不到，改索引后手动跑）
```

陷阱（都真实发生过）：

- **fresh clone 必须先构建前端**（`cd frontend && pnpm install && pnpm build`），否则任何 `cargo check/test` 被 `build.rs` 拦下（`src/embedded.rs` RustEmbed 要求 `frontend/dist/index.html` 编译期存在）。
- **cargo test 需要 tmux 二进制**（tmux control-mode 测试）。
- **前端 typecheck 必须 `tsc -b`**：`frontend/tsconfig.json` 是 references 空壳，裸 `tsc --noEmit` 不检查任何文件，类型错误会漏网。
- pre-commit hook（`scripts/hooks/pre-commit`）自动跑 fmt/clippy/tsc/lint/前端测试；`dev.sh start` 会自动把 `core.hooksPath` 指到 `scripts/hooks`，勿改回 `.githooks`（历史上因此失效过）。

## 核心规则

1. **提交约定**：每次改动后提交；功能开发/修复用 `feat:`/`fix:`，文档/配置用 `docs:`/`chore:`。**禁止在提交信息中添加 AI 工具署名**（`Co-Authored-By: Claude/Codex/...`、`Generated with ...` 等）：作者只能是 `git config` 的 user.name/user.email，`scripts/hooks/commit-msg` 会拒绝此类提交。
2. **CHANGELOG.md 只写实质性功能改动**：开发文档改动不写；反复修改未解决的 bug、中间调试状态、已回退的改动不写。
3. **启动开发服务只走 `./dev.sh`**：开发构建（debug / `target/` 产物）默认连 `~/.omniterm/omniterm-dev.db`，release 正式安装默认连 `~/.omniterm/omniterm.db`。手动运行 release 二进制或跨 worktree 必须显式传 `--db`（路径见 `.env.local` 的 `BRANCH_BINARY_NAME`）。
4. **查源码**：先 `codegraph sync`；不知道代码在哪用 `codegraph_explore`，已知符号/路径用 `rg -n` + `Read`，要影响面用 `codegraph_impact`；配置/文档等非索引文件直接 Read/Grep。
5. **提交前独立审核 diff**（默认动作，不是可选加分项）：除下方「简单改动」豁免项外，每次提交前必须由**独立只读子代理**审核本次改动，并逐条处置审查结论——派发与回收口径见 `docs/workflows/subagent-code-review.md`（照该文的模板派发，不得裸派）。审查者不得是实现者本人，也不得复用实现者的会话/上下文（自评等于无审查）。
   - **审查对象**：本次改动全量——`git diff HEAD` 加 `git status --porcelain -uall` 中 `^??` 行的未跟踪新文件（只审 `git diff` 会漏掉新增文件）。**默认逐提交审核**；仅当同一逻辑改动无法拆成独立成篇的提交（拆开后单个提交自检或测试必败）时，允许改为推送前对区间（`@{upstream}..HEAD`，未设 upstream 时用 `origin/dev..HEAD`）整体审核，并在区间**最后一个提交**的提交信息写「区间审核: <基点 SHA..HEAD>」，此时审查对象自然是区间 diff（不是空的 `git diff HEAD`）——除这两种情形外不得省略审核。amend / rebase / squash 改写了提交内容后，须对改写后的改动重新确认（不得只沿用改写前的结论）。merge / pull 带入的上游或他人改动不在本人审核范围。
   - **可豁免（简单改动；判据：不改行为，且不必读其他文件即可判断对错）**：纯文案 / 翻译字符串（含中英双语 locale 同步）、注释与文档措辞、前端样式微调（单点 token 改色 / 间距 / 字号）、提交信息与格式化修正、`cargo fmt` / lint 自动修复、把同一规则的措辞同步到多个文档。走豁免的提交须在提交信息末尾的 trailer 段留**英文键**的 `Review-Exempt: <理由>`（`git interpret-trailers` 不识别中文键，实测 `--parse` 为空），否则按漏审处理。
   - **不可豁免（即使看着小；与豁免清单冲突时以本清单为准）**：跨 ≥2 个模块的代码改动；新增或修改持久化写入 / 迁移 / schema；协议 / 帧 / 枚举变体；鉴权与外部输入处理；并发与进程生命周期；任何上限 / 容量 / 截断；同一问题修过两次仍未收敛的改动。
   - **门槛**：blocker / major 未修复、或未获用户明示接受前不得提交；汇报保留 severity 与影响面，不得软化成「基本没问题」。豁免只免除「派发审查」，不免除文档索引的「命中即读」与 pre-commit 检查。
   - **留痕**：逐提交审核的提交建议在 trailer 段留 `Reviewed-By: <审查者>`；没有留痕时，不得把「已经审过」当作合规依据（自述不算审查）。
   - 当前无机器强制：pre-commit 只跑 fmt / clippy / tsc / lint / 测试，`scripts/hooks/commit-msg` 尚未校验审核留痕——漏审按违规处理，不因「CI 绿」免责。

## 工程准则

1. **自主执行与沟通边界** — 先规划后编码；方案清晰的 bug 修复、局部重构、遵循现有模式的常规开发直接实施，不反复请示。以下情况停止编码并请示：① 须破坏现有分层架构或修改核心基础类；② 须引入新外部依赖或重大框架升级；③ 多方案在性能/可维护性上有明显取舍且无法确定最优解。请示时汇报：结构阻碍/方案分歧、倾向性建议、影响范围。
2. **长期主义** — 禁止为快速完成当前任务牺牲可维护性或制造新技术债。
3. **严守分层** — 遵循 `docs/architecture/backend.md` 的分层约定，不越权调用；不盲从历史遗留代码（超长函数、硬编码、全局状态），新代码高内聚低耦合。
4. **局部改善** — 修改某文件时顺手处理当前修改区域内的重复代码或硬编码，禁止扩大到不相关范围。
5. **缺陷修复** — 追溯根因而非掩盖症状（禁止仅用 try-catch/Result::ok() 吞异常或 if-else 绕过）；必要时加诊断日志请用户复现；修复后评估对依赖模块的副作用。排查 bug 先读 `docs/dev/debug-guide.md`。
6. **技术债红线**（严禁）：禁 Copy-Paste（须提取公共函数）；禁魔法数字/硬编码（提取至常量/配置）；禁死代码；禁无界累积/无界缓冲（一切 push/append/collect 必须有显式上限 + 超限策略 + 单测，见 `docs/dev/performance-and-safety.md` §P1）。
7. **抽象有度** — 默认不增实体，新实体须由当前已确证的需求证明。但出现以下信号必须主动解耦：① 同一判断/转换/校验在 ≥2 处出现 → 抽共享函数立单一真源；② 一处改动牵动多文件/多层 → 引入边界隔离易变部分；③ 参数集/字段/协议预期持续扩展 → 数据驱动 + 类型安全的表/注册机制，不散落 if/else。判定准绳：抽象是否降低了「未来修改同一类需求」的代价；只把一件事拆成三件却没缩小影响面 = 过度设计，按奥卡姆剃刀回退。
8. **多实现兼容性** — 代码服务于多实现满足的协议/接口/约定时，不得把单一实现的行为当作约定的全部事实；可选/可能缺省的字段/通知/能力必须显式回退兜底（回退针对已确认的真实差异，非臆测）。改动前先确认各实现的行为差异，差异知识沉淀到对应索引文档，勿只留代码注释里。

## 配置统一管理

分支专属变量（端口/域名/数据库隔离标识等）只在 `.env.local`（gitignored，各 worktree 独立），变量清单见该文件注释与 `dev.sh`。**禁止在代码里硬编码**端口/域名（`src/main.rs` default_value、Vite allowedHosts、Dockerfile EXPOSE、docker-compose ports 等）；改端口/域名只改 `.env.local`。

硬性规则：

- **版本号**：`Cargo.toml` 的 `version` 是唯一真相源（前端经 `vite.config.ts` 构建时注入，Rust 用 `env!("CARGO_PKG_VERSION")`）。改版本只用 `./scripts/bump-version.sh <X.Y.Z>`，禁止手改 `frontend/package.json`。
- **后端配置只走命令行参数或 `OMNITERM_*` 前缀 env**：禁止 export 通用名环境变量（`BIND_ADDR`/`BACKEND_PORT`/`DATABASE_URL`/`JWT_SECRET` 等）。后端派生的用户终端会继承其环境，通用名会让正式版 omniterm 在用户终端里被开发配置劫持（实测报 `Address already in use`）。
- **GitHub token 例外（仅更新探测）**：`GH_TOKEN`/`GITHUB_TOKEN` 是唯一允许读取的通用名凭据，每次请求现读、不落盘（优先级同 `gh`：`GH_TOKEN` 优先），且必须包含在 `pty_io::startup_leak_env_vars` 中，从所有派生终端/agent 剥离。用户写在 shell 配置里的同名变量会被交互 shell 重新注入，不属剥离保证范围。
- **二进制名**：`Cargo.toml` 的 `[package] name` 全分支统一为 `omniterm`，不按分支区分（保证 merge 不覆盖、发布渠道一致）。
- **数据库隔离**：db 路径由 dev.sh 基于 `BRANCH_BINARY_NAME` 拼出并以 `--db` 传给后端（`~/.omniterm/<BRANCH_BINARY_NAME>.db`）。无 `--db` 时的默认库（`src/main.rs` `default_db_stem`）：开发构建固定 `omniterm-dev.db`，release 正式版按 `omniterm.db`。历史上开发二进制曾因按 argv0 推导撞正式版库并应用新 migration（20260812 / 20260823 两次事故），勿回退该逻辑。

## 边界与禁区

- 禁止直接 `cargo run` / `target/debug/omniterm` 启动开发服务（原因见核心规则 3）。
- 禁止跳过 pre-commit（`--no-verify`）绕过检查；检查失败先修根因。
- 禁止提交 `.env.local`、密钥、token；`.gitignore` 覆盖的产物不入仓。
- 文档必须按分类放入 `docs/` 子目录（architecture / workflows / dev / reference / visual-design），根目录不放；新文档若对应「改某处代码前必读」，须登记到下方文档索引（`check-doc-index.sh` 校验）。
- 分支/发布操作（merge、sync-main.sh、打 tag）先读 `docs/workflows/branch-workflows.md` 与 `release-guide.md`；main 同步必须走 sync-main.sh，禁止直接 merge；main 分支不含本文件与 `docs/`（sync 黑名单）。

## 测试约定

- Rust 单测随源码（`#[cfg(test)]`），集成测试在 `tests/`（spawn 抽象/运行时矩阵相关新增变体前必读 `docs/workflows/integration-checklist.md`）；tmux control-mode 测试依赖 tmux 二进制。
- **测试的库/端口目标必须显式或同源**：会执行 `sqlx::migrate!` 或写库的测试，目标只能来自 `DATABASE_URL` 或 `./.env.local` 的 `BRANCH_BINARY_NAME`/`BACKEND_PORT`（与 `dev.sh` 同源），**禁止回退任何固定真实库**（`omniterm.db` / `omniterm-dev.db` 等）；环境不满足前提时**带原因显式 SKIP**，不得静默通过。常规用法：`./dev.sh test [参数]`（自动完成上述注入，库与端口同源配对）。违反后果：`cargo test` 把分支迁移集写进正式版/他人实例库（2026-09-27 事故）、或库端口错配致断言恒真假绿——见 `docs/dev/debug-patterns/platform-protocol.md` 模式 11。
- 前端测试与源码同目录（`*.test.ts`，vitest + jsdom，入口 `frontend/src/test/setup.ts`）；性能基准在 `vitest.bench.config.ts`，已移出 `pnpm test`（避免 pre-commit 随机失败）。
- 手动回归用例见 `docs/reference/archive/user-testing.md`（2026-10-16 归档，不再更新）；pty 帧渲染有自动化回归脚本 `scripts/pty-frame-regression.mjs`；pty 视口锚定有 `scripts/pty-viewport-anchor-regression.mjs`（五形态周期内容 × 8 轮，需 dev 后端运行新二进制）。

## 术语

聊天面板术语（queued follow-up / queue slot / drain / chip / in-flight 等）见 `CONTEXT.md`；ACP 协议细节见 `docs/reference/acp-protocol-reference.md`。

## 文档索引

> **强制执行**：接收用户指令或编码前，必须扫描此表，将任务与「何时读取」列逐一比对，**命中即读**，读完全部命中文档后再动手。跳过导致遗漏架构约束或已有踩坑记录属违规。新增文档按分类入 `docs/` 子目录，并按需登记本表。

| 文档 | 何时读取（触发条件） | 何时维护（写回触发） |
|------|---------------------|---------------------|
| `docs/architecture/backend.md` | 修改 Rust 后端（API 路由、中间件、数据库模型、tmux/fs 模块） | 新增 API 端点、模块拆分/合并、变更 CLI 参数或环境变量；**记录协议多实现行为差异**（工程准则 8） |
| `docs/architecture/frontend.md` | 修改 React 前端（组件、store、hook、路由、依赖升级） | 新增组件/store/hook、目录结构变化、关键依赖版本变更 |
| `docs/architecture/frontend-patterns.md` | 决定组件结构、复用已有前端架构模式时；**新加状态栏按钮 / sidebar 弹出面板前必读** | 新增前端架构模式 entry、记录已有约定 |
| `docs/workflows/agent-edit-manual.md` | 接具体修改任务（加命令/改配置/修 bug/加翻译）时，搜目标组件列文件 | 新增「有特殊维护约定的组件」entry、记录修改路径 |
| `docs/workflows/integration-checklist.md` | 集成新的 spawn 抽象（subprocess / container / FFI）**或**给已有枚举新增变体（`runtime_kind` / `agent_kind` / `project_type`）前**必读** | 新增踩坑案例 / 补检查项 |
| `docs/workflows/subagent-code-review.md` | **提交前默认对本次改动做一次独立审核**（判据、豁免范围与门槛见 AGENTS.md「核心规则」中的「提交前独立审核 diff」条）、用户要求「用子代理 / 子 agent 审查代码」「review 一下」「复查这段改动」，或实现完成后要一次独立于实现者的评审时**必读**——含可粘贴的审查提示词模板与项目专用审查清单（裸派子代理 = 漏检全部项目红线） | 新增审查维度、调整提示词模板或输出格式 |
| `docs/workflows/branch-workflows.md` | 执行 git 分支操作（merge、rebase、cherry-pick）、操作多 worktree、执行 sync-main.sh 同步 | 分支策略变更、新增分支类型、安全守则调整 |
| `docs/workflows/worktree-setup.md` | 初始化开发环境、添加新 worktree、配置 remote | worktree 目录/用途变更、remote 地址变更、排除文件列表调整 |
| `docs/workflows/release-guide.md` | 执行正式发布（同步 main、打 tag、推送公共仓、npm 发布） | 发布流程变更、CI 配置调整、sync-main.sh 黑名单调整 |
| `docs/visual-design/ui-style-guide.md` | 任何涉及 UI 的**修改或规范撰写**（组件样式、布局、色板、字体、尺寸 token、面板/弹窗视觉态、动效）— **必读** | 新增通用组件规范、调整设计语言（色板/圆角/间距）、补充面板/弹窗尺寸规格 |
| `docs/dev/debug-guide.md` | 遇到 bug 先读它（路由索引）定位领域，再按需读 `docs/dev/debug-patterns/` 下对应领域文件 | 新踩坑后提炼为模式（规律 → 弯路 → 案例证据），按领域归档到 `debug-patterns/` 并**登记一行到 debug-guide.md 索引**；详见其写作规范 |
| `docs/dev/performance-and-safety.md` | 涉及数据累积/缓冲、持久化写入策略、外部输入（agent 通知/用户输入/文件内容）、命令执行、跨层数据传输或吞吐量相关的代码前**必读** | 新增性能/安全红线、检查项调整、补充新案例 |
| `docs/reference/requirements.md` | 规划新功能、确认待办优先级 | 新增/变更功能需求、标记需求完成 |
| `docs/reference/auth-not-enforced.md` | 修改鉴权/认证相关代码（auth 路由、`require_auth_mw`、登录限流、前端登录 UI）、部署公网前的安全评审 | 鉴权架构变更、安全机制启用/关闭逻辑调整 |
| `docs/reference/references.md` | 需要查看外部参考实现或 License 合规规则 | 新增参考仓库、License 规则变更 |
| `docs/reference/chat-history-loading-comparison.md` | 调整聊天历史加载策略（分页阈值、触顶加载、前插锚点、正文限界）前读 | 新增参考实现对比、本项目阈值变更 |
| `docs/dev/plans/archive/2026-07-30-ui-polish.md` | 修改侧栏宽度/行布局、Modal 体系、文件表格列宽、像素控件（range/toast/badge）前参考其 ADR（D1-D7） | ADR 决策被推翻或翻盘条件触发时更新状态 |
| `docs/dev/plans/2026-08-10-acp-session-reliability.md` | 修改 `turn_accumulator.rs` / `chat_persistence.rs` / `useAcpChat.ts` / `ChatView.tsx` 任一项前**必读** | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/2026-08-13-port-forward-proxy.md` | 修改 `src/proxy/`、`src/api/mod.rs`（路由挂载）、`src/main.rs`（`AppState`）、`frontend/vite.config.ts`（代理）、`frontend/src/utils/proxyUrl.ts`、终端/聊天链接重写逻辑任一项前**必读** | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/2026-08-16-files-watch-hardening.md` | 修改 `src/api/files_watch.rs`、`src/fs/mod.rs` 的 ignore 规则、`frontend/src/hooks/useFileWatcher.ts`、`FileManager.tsx` 文件变更刷新链路任一项前**必读** | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/archive/2026-08-18-permission-recycle-notice.md` | 修改 `src/acp/reaper.rs`（回收分支）、`src/acp/client.rs`（system 通知通道）、`src/ws/acp.rs`（system_message 帧）、`chat_messages.role` 语义任一项前**必读** | 行为变更、勘误时更新 |
| `docs/dev/plans/2026-08-18-ghost-message-and-known-issues.md` | 修改 `useAcpChat.ts`（replay 帧门控 / hydrate 收敛）、`chatStore.ts`（sync 路径）、`chat_persistence.rs`（sync_messages 匹配）、`turn_accumulator.rs`（text 语义）前**必读** | Phase 推进、方案实施后更新状态 |
| `docs/dev/plans/archive/2026-08-30-acp-work-time.md` | 修改 `turn_accumulator.rs`（`WriterCmd` / `finalize_turn` 记账 / 速率与工具估算）、`chat_persistence.rs`（`finalize_message` / `ChatMessageRow`）、`client.rs`（审批 pause / shutdown 收尾 / `live_turn_stats`）、`chat_messages` 读数列、`ws/acp.rs`（`turn_stats` 推送 / `prompt_done.duration`）、`ChatMessage` 读数显示、`utils/turnStats.ts`（推送读数缓存）任一项前**必读**——三项读数的结算口径（tps 白名单 / 工具并集封口 / 审批冻表）与落库常驻见 E12–E24（计算已整体迁后端，前端只显示，旧 `turnClock.ts` 已删除；读数文案去掉「约/估算」前缀、诚实口径收进 hover 见 E24；tps 分子按字符类别加权修正中文低报见 E27；TTFT 首字延迟见 E28） | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/archive/2026-09-03-pty-viewport-fingerprint-anchor.md` | 修改 pty 历史视口锚定相关代码前**必读**——「距底偏移 y 不是稳定标识」这条结论是两轮排查的产出，不看方案容易退回按位置换算的老路；其 D1-D5 指纹重定位机制已被 09-12 有状态锚取代（文末勘误），仅作历史决策与结论来源 | 勘误已闭环（2026-09-12 机制被取代）；如再翻盘按惯例就地加「勘误」块 |
| `docs/dev/plans/archive/2026-09-08-pty-incremental-sync-hardening.md` | 修改 cell_frame 增量同步链路（`src/engine/pty/vt.rs` 的 `encode_cell_frame`/帧序号、`terminal_ws.rs` 转发循环、`frame.rs` 的 `CellFrame.seq`、`frontend/src/hooks/useCellFrame.ts` 队列、`useTerminal.ts` 状态行写入）前**必读**——「无校准的增量镜像必不自愈」是六轮修后仍复发的结论，止血方案 A（周期全帧+seq）+C（状态行 resync）在此 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/archive/2026-09-12-pty-viewport-stateful-anchor.md` | 修改 pty 历史视口锚定相关代码（`src/engine/pty/vt.rs` 的 `encode_viewport_frame`/滚移检测、`src/ws/terminal.rs` 的 `ViewportRequest` 协议、`frontend/src/utils/viewportController.ts` 的请求意图链路）前**必读**——「指纹重定位在周期性内容上必棘轮/滑移（p<2k），重定位型锚点必须有位置记忆」的实证结论与修复设计（后端有状态锚+滚移检测）在此，取代 09-03 指纹机制 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/archive/2026-09-10-chat-file-attachments.md` | 修改聊天输入框附件链路（`ChatInput` 的 + 按钮/隐藏 input/文件 chip、`ChatAttachDrawer.tsx`、`fileAttachment.ts`、WS `prompt.files` 帧、`build_prompt_blocks`）前**必读**——「文件走 base64 blob 内联、落库只存元数据、能力缺失即拒绝」三条决策及翻盘条件在此 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/archive/2026-09-10-sidebar-session-context-menu.md` | 修改 Sidebar 会话行（`ProjectCard.tsx` 的 `SessionRow`、`SessionContextMenu.tsx`、`BatchActionBar.tsx`、`BatchSessionDialog.tsx`：右键/长按菜单、批量选择模式、归档/释放/删除跳过语义）前**必读**——D1-D7 决策（含长按补发 click 抑制、释放池幂等依据）在此 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/2026-09-19-acp-failure-visibility.md` | 修改 turn 结束语义（`src/ws/acp.rs` 的 `dispatch_prompt`、`src/acp/turn_accumulator.rs` 定稿状态、`src/acp/chat_persistence.rs` 的 `sync_messages` 匹配、`frontend/src/hooks/useAcpChat.ts` 的 `prompt_done`/`replay_end` 分支）前**必读**——「协议合法值 ≠ 成功语义：`end_turn` 之外的非正常终态必须留痕」「手动恢复重放绕过 hydrate 门控会产生重复行」两条实证结论与 D1-D4 决策在此 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/archive/2026-09-21-acp-agent-connection-cpu-spin.md` | 修改 `src/acp/client.rs` 的 `shutdown`/`disconnect`/连接任务生命周期、`src/api/sessions.rs` 的 release/archive 路径，或排查「恢复 ACP 会话后后端 CPU 飙高」前**必读**——「连接 poll 卡死时优雅关闭路径永远走不到、release 注释声称杀进程实际没有」的结构性缺陷与 D1-D5 决策（含交接说明）在此；完整证据链先读 `docs/dev/diagnostics/2026-09-21-omniterm-cpu-spike.md` | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/archive/2026-09-22-tmux-server-shutdown-hang.md` | 修改 `src/engine/tmux/control_mode.rs`（`ControlModeClient` spawn/`stop()`/`Drop`）、`src/engine/tmux/terminal_ws.rs`、`src/engine/tmux/engine.rs`/`mod.rs` 的 tmux 子进程生命周期，或排查「tmux 命令报 `server exited unexpectedly` / tmux server 假死 / `tmux -C` 孤儿客户端堆积」前**必读**——「SIGTERM（来源未确证）后 tmux 关闭流程被停止 drain 的孤儿 control 客户端无限期冻结（`control_all_done` 无超时）+ omniterm 崩溃路径不收尸约 4.5 周积 28 个孤儿」双缺陷根因与 PDEATHSIG/启动对账/聋 server 自愈方案（含 ADR D1-D4）在此 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/2026-09-19-ws-idle-disconnect-heartbeat.md` | 修改 WS 保活/心跳（`src/ws/terminal.rs` 的 `ClientControl::Ping`/`ServerControl::Pong`、`src/ws/acp.rs`、`src/engine/*/terminal_ws.rs` 读写循环、前端连接保活与重连），或准备调整 cloudflared/反代超时前**必读**——「ACP WS 释放态寿命稳定 125.2s、终端 WS 寿命离散、两端均无心跳、前提未确证须先跑 Phase 0 四格探针」的实测数据与判定表在此 | Phase 0 结论回写、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/archive/2026-09-21-permission-timeout-modes.md` | 修改权限请求超时行为/设置（`src/acp/reaper.rs` 超时三分支、`src/acp/permission.rs` 的 `pick_auto_option`/请求摘要、`src/api/settings.rs` 的 permission-timeout 路由、`src/main.rs` 的 `PermissionTimeoutConfig`、`Settings.tsx` 的 `PermissionTimeoutSection`、system 消息 detail 渲染、`useAcpChat.ts` 的权限帧处理（banner 挂起/清除））任一项前**必读**——「abort/auto/wait 三模式语义、auto 选项优先级 allow_always→allow_once（用户拍板）、告知载荷 label+detail、wait 跳过 prompt-stale、resolve 优先 tombstone（resolved 帧可先于 request 到达）」的决策与已知边界在此 | Phase 推进、决策翻盘（尤其 D2 选择规则）、实施偏差（就地加「勘误」块） |
| `docs/dev/reference/PLAN-TEMPLATE.md` | 在 `docs/dev/plans/` 下新建实施/设计计划文档前，过一遍其检查点清单（非强制结构，按任务裁剪） | 检查点需调整时更新 |
| `docs/dev/plans/2026-09-26-security-hardening-batch.md` | 推进安全加固（S1 非回环 fail-closed、S2' 主 WS Origin 校验收敛、S3 CORS 收紧、S5 审计表、S6 端点限流评估）任一项前**必读**——五个 Phase 的 ADR（含「CORS 收紧不能替代 WS Origin 校验」「LoginGuard 失败计数语义不适配频次限流」「代理端口无开通原子事件」三条勘察校正）与验收清单在此 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/2026-09-27-auth-username-local-bypass.md` | 修改 auth 链路（`src/api/auth.rs`、`src/auth/*`、`src/main.rs` 的 auth 初始化、`src/proxy/mod.rs` 的子域鉴权调用点、`src/ws/origin_guard.rs` 的 host/origin 解析、`tests/agent_hook_integration.rs` 的测试库回退、`users` 表结构、`AuthPage.tsx`、`AuthSection.tsx`）前**必读**——本地免密四条件判据与穿透威胁模型（**含 `Host` 客户端可控的信任前提**：透传 Host 且不注入转发头的同机代理下可被伪造命中 / 反代改写 / CSRF / SSH 隧道）、username 单账号模型与 `token_version` 撤销决策在此 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/2026-10-11-auth-audit-logging.md` | 修改 `src/api/audit.rs`（`AuditAction`）、`src/api/auth.rs`（审计写入点）、`src/auth/rate_limit.rs`（`record_failure` 返回值），或改动审计读口 / 前端 `AuditLogSection` 前**必读**——「无认证端点不落审计（logout 仅有效 token 才记）」「auth 事件 target 语义」「限流触发每 IP 每窗口一条（`record_failure` 返回首次到达阈值去重）」三条决策在此 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
|`docs/dev/plans/2026-10-01-acp-sdk-v2-upgrade.md`|修改 `Cargo.toml` 的 `agent-client-protocol` 依赖、`src/acp/client.rs` 的 builder/handler 注册或发送链路、`src/acp/supervisor.rs` / `terminal.rs` / `permission.rs`，或排查「SDK 升级后 ACP 行为差异」前**必读**——1.3→2.2 的三项行为差异取证结论（通知串行语义未变、env 重复键等价、有序派发不适用）与补测形态决策在此|Phase 推进、决策翻盘、实施偏差（就地加「勘误」块）|
|`docs/dev/plans/2026-10-01-acp-refocus-latest-merge.md`|修改 ACP 聚焦/可见性恢复时的历史补拉链路（`chatStore` 的 `needsCatchUp` / `mergeLatestMessages`、`useAcpChat` 断连标记与 `markDone` 的 `rowId`、`ChatView` 补拉 effect）前**必读**——「断连才刷、跳过 streaming 行、同 dbId DB 权威覆盖、user echo 去重、interrupted-turn 精确前缀对账、失配宁添不缺」六条决策与取舍在此|Phase 推进、决策翻盘、实施偏差（就地加「勘误」块）|
|`docs/dev/plans/2026-10-04-acp-session-history-management.md`|补足 / 修改 agent 侧 ACP 会话历史的发现（`session/list`）、外部会话载入（绑定既有 `acp_session_id` 建会话）、agent 侧清理（`session/delete` + 删除确认勾选）任一项前**必读**——三入口触发链路（Sidebar「Agent 历史」弹出面板 / 删除确认三态勾选）、「载入=建库行+复用 restore 重放」「list 短命进程现拉+显式上限」「delete 能力现场 gate 不落库」ADR 与 Phase 0 实探前置在此|Phase 推进、决策翻盘、实施偏差（就地加「勘误」块）；Phase 0 探明 agent 能力后回写结论|
| `docs/dev/plans/2026-10-16-session-title-backfill.md` | 改会话显示名 / `sessions.name` 与 `agent_title` 语义 / ACP `session_info_update` 与 `session/list` 处理 / 「Agent 历史」面板任一项前**必读**——「用户手写名永不被 agent 自动标题覆盖」由 `name` 非空即手写这一 schema 级不变式保证（勿改回 provenance 标记列或后端重算比对：前端默认名用本地时间、后端 `created_at` 是 UTC，重算永不相等会静默失效）；`SessionInfo.title` 缺省 ≠ `SessionInfoUpdate.title: null` 的清除语义；终端 OSC 标题刻意不用作会话名的实测结论在此 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/2026-10-17-windows-desktop-first.md` | 推进 Windows 桌面版（Tauri 壳 / sidecar 生命周期 / Windows ACP 进程宿主 / `.cmd` 解析 / Job Object / psmux 策略 / Windows hook）任一项前**必读**——「ACP 协议本身支持 Windows、POSIX-only 只指现有 shell wrapper/pid/kill 实现」的勘误、固定 origin/独立 DB 决策、Windows ACP 的 cwd/命令解析/进程树/关闭端点设计与分期验收清单在此 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/2026-10-26-perm-notice-turn-attribution.md` | 修改 `src/acp/turn_accumulator.rs`（帧窗口驱逐 / `append_host_update` / pin 区）、`src/acp/chat_persistence.rs`（`insert_message` / 读口）、`src/acp/reaper.rs`（`persist_system_row`）、`frontend/src/stores/chatStore.ts`（`absorbSystemNotices` / 归块）、`frontend/src/utils/storedMessages.ts`，或排查「SYSTEM 告知沉底、agent 最终输出被顶出视野」前**必读**——「内联帧会被帧窗口驱逐、noticeId 去重在长 turn 下必失效」的实证结论与「pin 化豁免驱逐 + `turn_row_id` 归属 + 归块进过程容器」双层修复（含历史行启发式与终态告知不归块的白名单）在此 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/2026-07-27-acp-session-enhancements.md` | 改 ACP 会话功能增强项（F01 审批 diff / F02 重新生成 / F03 图片附件 / F04 @ 引用 / F05 检查点 / F06 搜索 / F07 桌面通知 / F08 导出 / F09 自动标题 / F10 用量组成）任一项前**必读**——F01–F04 已落地、F09 被标题回填计划重做、**F05–F08 已拆为四份独立计划**（见下三行），本文只作索引与勘误记录；F02 编辑入口移除 / F03 内容层限制放开两条勘误在此 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/archive/2026-10-21-acp-session-markdown-export.md` | 改 `frontend/src/utils/messageMarkdown.ts` / `sessionMarkdown.ts` / `sessionExport.ts` / `hooks/useSessionExport.ts` / 新增会话级 Markdown 导出 / 动侧栏会话右键菜单或消息分页链路前**必读**（**已实施 2026-10-21**；入口=侧栏会话右键/长按菜单，**仅 ACP 会话显示**）——「复用单条 `messageToMarkdown` 不新造序列化器」「导出独立分页拉全量不复用 store」「图片只有缩略图（原图不落库，F03 勘误）」「条数+字节双上限且显式标注省略量」四条决策 + 「拉取阶段另设原始载荷预算（渲染上限之外的第二道闸）」「导出件文案跟随界面语言（序列化器保持纯函数，文案经 markers/labels 参数注入，i18n 接线集中在 utils/markdownI18n.ts；`## Agent:`/`## Turn:` 是格式字段名不本地化）」两条实施补充在此；通用形态见 frontend-patterns「导出类工具的两级载体」 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/archive/2026-10-21-browser-desktop-notification.md` | 改 `AttentionProvider` / `utils/desktopNotification.ts` / `useAcpChat` 的 attention 触发点 / 新增浏览器通知能力 / 动 Settings 通知开关前**必读**（**已实施 2026-10-21**）——「`Notification` API 仅在 secure context 可用，主部署形态（0.0.0.0 + 明文 http）不是 secure context，故能力探测+如实降级是 P0 而非可选项」「通知只含会话名+事件类型不带正文」「多标签页 BroadcastChannel 去重」「开关走 localStorage 不落 settings（绕开 X11）」在此 + **实施偏差（§0.2-1，勿回退）**：「D6 只按『非当前会话』判会误杀主场景——ACP 的 WS 按会话建立、回合事件只在用户正看着该会话时到达，故判据改为『用户是否在眼前』（非当前会话 **或** `document.hidden`）」「开关=用户意图、状态行=权限现实，两件事分开陈述」「去重表有容量上限（§P1）」 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/archive/2026-10-21-acp-chat-fulltext-search.md` | 改 `chat_messages` 查询 / 分页游标 / 新增检索端点 / 动聊天面板搜索与消息定位链路前**必读**（**已实施 2026-10-21**）——「搜索用 LIKE + 扫描预算，**不用 FTS5**（实测 LIKE 5000行/20MB=28ms、20000行/77MB=51ms；trigram 建索引后 DB 涨 6.7×；LIKE 天然支持中文子串）」「FTS5 升级条件是量化阈值 p99>20MB 或检索 p99>200ms」「命中未加载消息需 `?at=` 定位页端点」「只搜 `text` 不搜 `blocks`」在此 + **实施偏差（§0.2，勿回退）**：「D9 的 `chat-msg-flash` 只覆盖用户气泡，助手消息另立 `.chat-msg-row-flash`（助手正文是多 block 堆叠、无单一气泡外壳）」「检索实现成两步（候选窗口只取 LENGTH 不取文本本体 → 范围内 LIKE）」「响应字段 camelCase 由 serde 决定，不手工 json! 映射」「**定位页替换窗口后更新的消息不在窗口内**，故标题栏有「回到最新消息」出口」 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/backlog/2026-10-21-acp-turn-checkpoint-rollback.md` | 重启实施检查点/回滚、或改 `src/git/repo.rs` / ACP turn 派发路径（`dispatch_prompt`）/ 新增检查点存储或回滚端点前**必读**（**已搁置 2026-10-25，评估结论与重启条件见该文 §0**：git 救不了未提交中间态故非多此一举，但 agent 原生 rewind 在普及、本方案另有「回滚后 agent 记忆与磁盘失配」未处理缺口）——**原 F05 方案（`git stash create` + `stash apply/drop` + 追 tool_call kind）的 git 语义与触发时机均已被实测证伪**；重做方案为「turn 边界快照 + `git restore --source` 回滚 + `refs/omniterm/checkpoints/*` 锚定 + 落库 + 双上限」在此 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/backlog/2026-10-26-acp-adopt-history-empty-state.md` | 补「载入 agent 侧历史会话」能力（改 `src/ws/acp.rs::restore_acp_session` / ACP 会话创建与改绑链路 / 聊天面板空态 `chat.empty` / `capabilities` 帧）前**必读**（**已搁置 2026-10-26，需求强度不足，结论与重启条件见该文 §0**）——「空态中央挂『载入历史会话』→ 就地展开 agent 侧历史 → 点条即**改绑当前会话**并复用既有 restore 链路重放」这一形态的十条 ADR（D1 改绑而非建行 / D3 只允许同 cwd / D6 同 id 不得被两行绑定 / D7 不提前 dispose 旧 client 否则进程残留 / D9 列表数据层须与侧栏 `AgentHistory` 共用）在；**前置未做**：`session/load` 的实现支持度**零实测记载**（协议参考只记 v2 的 `session/resume`，语义不同），且 `capabilities` 帧**无 list/load 能力位**；**同批必修** `restore_acp_session` 的 SELECT 补 `archived_at IS NULL`（X18 缺口②） | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/backlog/improvement-directions-remaining.md` | 排期体验向改进项（X01 通知 / X02 搜索+导出 / X03 命令面板 / X04-D1 HTTPS / X07-D4 亮色终端 / X08-D5 内联编辑 等）前 | 项状态变更、新触点发现、排期调整 |
| `docs/dev/plans/backlog/2026-12-12-frontend-ui-review.md` | 排期前端交互/审美改进项，或修改该文所列文件（侧栏会话行与 `--session-age-width`、`.logo-wordmark` / 侧栏默认宽、设置面板导航与 `SettingsPopup` 宽高、`fileTableLayout` mtime 分配、项目卡路径与 `--text-faint` / `--accent` / `--accent-text` 对比度、终端与聊天标题栏、`activateSession` 的移动端 tab 切换、`ChatView` 上次输入卡、文件表行内动作、`MobileNav`）前**必读**（**U01–U20 全部已实施 2026-12-13；四个阶段均完成「独立子代理审核→修复→同一审查者复查」闭环（P2 见 §12/§13）**）——U01–U20 的实测证据（尺寸/对比度/位置）、建议与实施记录在此 | 项状态变更、实施偏差（就地加「勘误」块） |
| `docs/dev/plans/2026-12-14-chat-prompt-nav.md` | 修改 ACP 提问导航（`ChatPromptRail.tsx` / `ChatPromptHandle.tsx` / `usePromptNav.ts` / `utils/promptNavMode.ts` / `ChatView.tsx` 的 rail/card/off 分支 / Settings 三态选择）前**必读**——三态互斥、旧布尔键迁移、桌面 44px 预留槽与移动端 S2 18×54 把手、50 条上限与 active 判定、跳转复用 `flashMessage` 的决策在此 | Phase 推进、决策翻盘、实施偏差（就地加「勘误」块） |
|`docs/dev/plans/archive/2026-10-10-acp-resume-jank-followups.md`|改 `useAcpChat.sendPrompt` 失败路径、`ChatView` 聚焦补拉触发时机、`chatStore.mergeLatestMessages` 扫描预算、`FileEditor` 内建搜索、侧栏/健康检查轮询矩阵，或推进终端 WS 侧心跳前**必读**（**已实施并归档 2026-10-25**）——①-④⑨ 的 ADR 与三条实施偏差（互斥用双向守卫不动 loadingHistory、扫描共享常量不共享函数体、preHydrate 超限丢最旧+置补拉标记）在此；未实施项已移交：⑤ 轮询矩阵 / ⑧ WS 测试脚手架 → `backlog/improvement-directions-remaining.md` X19/X20，⑥ 终端心跳 / ⑦ Phase 0 探针 → `2026-09-19-ws-idle-disconnect-heartbeat.md`|项状态变更、实施偏差（就地加「勘误」块）|
|`docs/dev/plans/archive/2026-10-15-git-capability-upgrade.md`|修改 git 面板核心链路（`src/git/repo.rs`、`src/api/git.rs`、`frontend/src/components/GitPanel/`、`gitStore.ts`）前参考历史决策与踩坑；**新增 git 能力另立计划**——D1-D8 决策（index.lock 限次重试不删锁、hunk canonical 防 stale、reset 只 soft/mixed、中断态横幅边界）、「不做 GitHub 集成/凭据 broker」的排除理由与已实施记录在此；文末 P2 候补 graph / split view 未承诺|决策翻盘或发现勘误时就地加「勘误」块；新能力扩展另立计划，不再往本文追加 Phase|
| `docs/dev/plans/backlog/qa-quality-gates-followups.md` | 推进质量门禁 P2 项（warn→deny、CI 耗时、`dev.sh check`）时 | P2 项状态变更、dead-code allow 清理 |
| `docs/dev/plans/backlog/debug-patterns-terminal-split.md` | 需要往 `docs/dev/debug-patterns/terminal-pty.md` 新增规律前（该文件已超 30KB 体积上限，**先拆再加**）、或推进 debug-patterns 领域拆分时 | 拆分实施后更新状态、触发条件变更时更新 |
| `CHANGELOG.md` | 查看面向用户的版本变更历史 | 有实质性的新功能/修复/重构/破坏性变更后**必须添加条目**（核心规则 2） |

## 有意为之的「反常」点（勿顺手修正）

- `dev.sh` 刻意不 export 后端配置环境变量，只用命令行参数传端口/`--db`（原因见「配置统一管理」）。
- `src/engine/pty/bench.rs` 是独立研究二进制 `bench-frames`，不进生产路径。
- 开发期前端暴露 `window.__appStore` 调试钩子，是刻意的。
- `.env.local` 在仓内但被 gitignore：各 worktree 身份不同，禁止提交或同步。

---

**复核说明**：以下内容因会过时或可从配置推断而**故意未写入**——具体端口号（在 `.env.local`）、`.env.local` 变量逐项表格（文件自身注释即清单）、依赖与技术栈版本（`Cargo.toml` / `package.json`）、CI job 步骤（`.github/workflows/ci.yml`）、pre-commit 具体检查项（`scripts/hooks/pre-commit`）、README 的产品介绍、`dev.sh` 内部实现细节。
