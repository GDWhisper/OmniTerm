# ACP 失败可见化与恢复重放收敛

> 状态：实施完成（2026-09-19 设计稿；2026-09-26 Phase 1-4 全部落地并入 dev）
> 触发条件：修改 `src/ws/acp.rs`（`dispatch_prompt` / turn 结束呈现）、`src/acp/turn_accumulator.rs`（定稿状态语义）、`src/acp/chat_persistence.rs`（`sync_messages` 匹配）、`frontend/src/hooks/useAcpChat.ts`（`prompt_done` / `replay_end` 分支）前**必读**
> 关联：`docs/reference/acp-protocol-reference.md` §6.8（stopReason 与实现差异）、`docs/dev/plans/2026-08-18-ghost-message-and-known-issues.md`（幽灵行 P0 方案 A/B，本计划是其在「手动恢复」入口的补漏）、`docs/dev/plans/2026-08-10-acp-session-reliability.md`（turn 落库与 sync 语义）
> 来源：正式库会话 `codebuddy_0919-0946`（`0c7ec3ec-df7b-4ec6-b228-6ceb0e9a0e23`）2026-09-19 排查；证据全部取自 `~/.omniterm/omniterm.db`、`~/.omniterm/omniterm.log`、`~/.codebuddy/logs/2026-09-19/*.log` 与 `~/.codebuddy/projects/home-pax-coding-OmniTerm-dev/01a0b757-ae8b-7b48-959c-867f8950d404.jsonl`

## 背景

该会话 turn 2（01:48:10 → 02:04:39，16m29s）被 agent 侧工具执行异常中止：

- agent 日志 `02:04:38.558`：`[Interruption] Catch block entered, error: Failed to run function tools: Error: Bad substitution: createHmac`；agent 会话文件同一时刻落 `status:"incomplete"` + `providerData.error`。
- ACP 层 `02:04:39.771`：`stopReason: refusal`（`rpcCode=-32603 / category=internal` 只进 agent 自己的日志）。
- OmniTerm 侧同一时刻把该 turn 定稿为 **complete**（`duration_ms=989637`），`blocks` 尾部残留一条 `status:"running"` 的 tool_call，**聊天流里没有任何失败痕迹**。

用户在移动端 + CF 公网下看到的现象是「运行中断」，无错误提示、无重试入口。三个叠加因素：

| # | 问题 | 严重度 | 证据 |
|---|------|--------|------|
| P0-1 | 非正常 stopReason 被当作正常完成，错误不下发、不落库 | 高（用户无法得知失败原因，误判为宿主/网络故障） | `useAcpChat.ts:863`（仅排除 `cancel`）；`src/ws/acp.rs:497-522`（只有 `send_prompt` 返回 `Err` 才走 `TurnEndEvent::Error`）；v0.2.22 同码 |
| P0-2 | 失败期间的 WS 掉线使 `prompt_done`/错误帧无人接收，且 broadcast 无历史、重连不补发 | 高（同一失败在「在线」与「离线」两种时序下表现完全不同） | ACP WS 离线 02:01:34 → 02:36:09（34m35s）；`turn_end_tx` 为 broadcast |
| P1 | 手动恢复（`session/load`）重放历史后全量 `syncToDb`，文本匹配失败 → INSERT 重复 assistant 行（幽灵行家族的手动恢复入口） | 中（数据污染 + 误读为「两条中断记录」） | `useAcpChat.ts:906`（`!isManualRestore.current` 使 `suppressReplay=false` → replay_end 走 `commitReplay + syncToDb`）；03:09:21 新增 `5200e835`（尾部文本 `Interrupted by user`）、`bbd3e319`（136 cooked blocks，原行仅 2 块） |

**根因归纳**：OmniTerm 把「协议返回成功」等同于「turn 成功」，而协议只承诺 stopReason 字段存在（`docs/reference/acp-protocol-reference.md` §6.8），失败语义由实现自定且可以不随消息流下发。

## 范围与优先级

| 优先级 | 目标 | 要点 |
|--------|------|------|
| P0 | 非正常结束必须可见 | 判定口径 + system 消息落库 + 前端呈现 + 离线补发 |
| P1 | 手动恢复不再产生重复行 | 重放消息与 DB 行对齐后按 id 回写，或放弃写回 |
| P2 | 失败可重试 | 失败 system 消息附「重发上一条」入口（依赖 P0 的消息形态） |

### 不纳入范围

- **修 codebuddy 的 `Bad substitution` 缺陷**：上游问题（`shell-quote` 解析 `${expr}`），本项目只能兜底与上报；上报与否由维护者决定。
- **WS 心跳/空闲断连**：属传输层，另立 `2026-09-19-ws-idle-disconnect-heartbeat.md`。
- **存量重复行清理**：用户可删会话；如需批量清理另立（沿用 08-18 计划的排除理由）。

## 设计决策（ADR）

### D1：判定口径 —— 白名单「正常值」，其余（含未知）按非正常处理

- **决策**：正常结束 = `end_turn` / `max_tokens` / `max_turn_requests`；`refusal`、`cancelled`、`_` 前缀自定义值、以及**无法识别的值**一律按「非正常结束」留痕（`cancelled` 单独文案，不算错误）。
- **理由**：AGENTS.md §8 要求可选/未知字段必须显式回退兜底。把未知值当正常 = 静默失败（即本次事故）；把未知值当异常 = 多一条提示，但可发现、可修。
- **否决项**：只把 `refusal` 列入异常（漏掉 `_` 前缀自定义值与未来新增值，等于把同一个坑留给下一个实现）。
- **翻盘条件**：若某实现把大量正常结束也标成 `_` 前缀值，导致误报成灾 → 改为「仅 `refusal` + 未知值且 turn 无 assistant 文本」的窄口径。**2026-10-09：该方向被真实事故命中并落地，但收窄的观测量从「无 assistant 文本」换成「无可见产出帧」（文本为空却有工具卡是正常形态，见下方勘误）。**

### D2：呈现载体 —— 复用既有 system 消息通道，不污染 assistant 行状态

- **决策**：失败原因作为 `role='system'` 消息落库 + 广播（`chat_persistence::insert_message` + `notify_system_message`），前端沿用 `system_message` 帧呈现；assistant 行的 `status` 维持 `complete`。
- **理由**：assistant 行的语义是「agent 说了什么」（由累积器从消息流落库），失败原因是**宿主对终态的判定**，两者混在一行会让 hydrate/replay 的匹配与体积收敛更难；且系统通知通道已有先例（`src/acp/reaper.rs:94-113` 权限超时告知）与现成前端分支（`useAcpChat.ts:875`），零新增协议帧。
- **否决项**：把 turn 行 `status` 改成 `error`（需改 `turn_accumulator` 定稿与 hydrate 语义、污染历史行状态、且离线后仍不可见）。
- **翻盘条件**：若产品要求「失败气泡可折叠进对应 assistant 行」，则改为在 assistant 行 `blocks` 追加一个 system block（需同时处理 `sync_messages` 的 text 匹配）。

### D3：执行位置 —— `dispatch_prompt` 下沉 db 句柄，判定与写入同处

- **决策**：`dispatch_prompt`（`src/ws/acp.rs:486`）现无 db 参数；把 `db` 传入该函数，在 `Ok(resp)` 分支按 D1 判定、按 D2 写库并广播。
- **理由**：判定所需的一切（`resp.stop_reason`）都在此；移到调用方会复制两条路径的判断（「连接存活即时发送」与「自动恢复后延迟发送」复用同一实现，见该函数文档注释）。
- **注意**：`c.mark_prompt_idle()` 已先行定稿累积器，写入 system 消息必须在其后（顺序影响 hydrate 的 created_at 排序），需在实现时确认前端渲染顺序不出现「失败提示在正文之前」。

### D4（P1）：手动恢复重放的收敛策略

- **决策（倾向 b）**：手动恢复保留完整重放（`suppressReplay=false` 的既有理由成立：DB 快照可能只有累积器文本、缺 thought/tool 块），但 `replay_end` 不再走无 id 的全量 `syncToDb`；改为把重放消息按**位置 + 角色**与 DB 既有行对齐，命中则按 id UPDATE（复用 `storedRawRowToSyncPayload` 同构路径），只在数量超出时才 INSERT。
- **否决项**：a) 手动恢复不再写库（丢重放带来的 blocks 补全，且刷新即丢）；c) 先删该会话 assistant 行再重建（破坏性、且离线期新 turn 有被误删风险）。
- **翻盘条件**：若各实现的 `session/load` 重放长度/顺序与累积器行无法稳定对齐（多实现差异），退化为 a 并在 UI 明示「本次恢复仅在内存展示」。

#### D4 实施记录（2026-09-26 落地）

**为什么 b 方案需要先取基线快照才能工作**：`commitReplay` 是从空白重建 store 的，hydrate 行的
`dbId` 在这一步全部丢失——所以在 `replay_end` 里「按 id 写回」需要一个**早于**那次重建的
快照。快照点取 `replay_start`：它早于任何重放内容帧，且与 `replay_end` 同在
`HYDRATE_GATED_FRAMES` 中，hydrate 必已落定，此刻 store 里就是带 `dbId` 的权威历史。
`abortReplay`（load 失败 / 重放中 WS 断开）一并清空，失败的恢复不得把陈旧基线泄漏给
下一次成功的恢复。

**匹配规则**（`chatStore.ts` 的 `alignReplaySyncPayload`，纯函数）：对每条重放消息，从
`cursor` 起**只读**扫描基线，候选行须角色相同且通过**前缀守卫**（基线 text 是重放 text 的
前缀，含相等；基线 text 为空时要求重放 text 也为空，否则空串是一切串的前缀、等于没有守卫）。
**只有在命中时才推进 cursor**，由此得到两条不变式：① 已配对基线下标严格递增 ⇒ 更晚的重放
消息不可能被配到更早的行（这是「误 UPDATE 不可能」的机制保证，而非数据巧合）；② 一行只被
消费一次 ⇒ 同一个 DB 行不会被两条载荷 UPDATE 两次。

**失配一律降级为无 id**，即回落到后端既有 `(session, role, text)` 文本匹配 / INSERT 路径，
与改动前完全一致。降级粒度是**单条消息**而非整份载荷；`alignedSync.length > 0` 的调用点
分支还保证空对齐回退 `syncToDb()` 而不是 POST 空数组。

**为什么前缀守卫而不是纯位置对齐**：重放是权威完整历史，DB 基线行则可能因后端帧窗口从头部
驱逐而只剩后缀、或被 `MAX_TEXT_BYTES` 头尾折叠。纯位置对齐在错位时会把 cooked blocks
UPDATE 到**错误的行**上——静默且不可恢复；而今天的无 id 行为 worst case 只是 INSERT 一条
重复行（可发现、可删会话）。宁要可恢复的污染，不要不可恢复的损坏。

**性能边界**（红线 §P1 三问）：扫描形状为 O(replay × baseline)，最坏情况（全量漂移、用户上拉
过多页）在主线程上是可感知的同步开销，故设显式候选预算 `ALIGN_SCAN_BUDGET`：超出即把该条
消息降级为无 id，不中断整场对齐、不抛异常。取值 = 后端**默认**每页行数
（`MESSAGES_PAGE_DEFAULT_LIMIT`=100；前端拉 `/messages` 不传 limit，故基线通常就是约一页）——
与 `MESSAGES_PAGE_MAX_LIMIT`(500) 无直接关系。`examined` 每条消息重新计数且命中即 break，
故 1:1 形态下计数器恒为 1，与页数无关（实测 300 条完全对齐多页重放全部命中）。它是病态
漂移情形的保险，不是正确性机制。基线 ref 自身不设独立 cap：它与 `store.messages` 同源
（后端分页预算），且写入点只有整份覆盖/整份清空，非 push 型累积。

**实施期间抓到的两个真问题（值得留档）**：
1. 第一版 cursor 在**失配时**推进，导致单条文本漂移污染其后所有消息，且「重放是基线的后缀」
   这一常见形态（后端从头部驱逐帧）下整场降级——即修复完全无效。改为「只在命中时推进」
   才同时修复两者。**教训：位置对齐的指针推进条件必须与「命中」绑定，不能与「失败」绑定。**
2. 第一版集成测试直接注入 `replay_start` 帧，而 `isManualRestore` 只由 hook 的 `restore()`
   设置（无任何帧携带该语义）⇒ 对齐分支从未执行、测试空转却全绿。改为驱动真实入口后才
   暴露问题。**教训：门控 flag 由用户操作设置的路径，测试必须走该操作。**

## 多实现差异与降级（AGENTS.md §8）

| 实现 | 重放行为 | 本计划姿态 |
|------|---------|-----------|
| codebuddy | `session/load` 重放含 thought/tool 块的完整历史；失败只留自己的日志（不下发） | 失败兜底不能依赖消息流文本，只能靠 stopReason |
| 其他 ACP agent | 可能不重放历史、或不支持 `session/load` | P1 的对齐必须在「重放为空」时保持现状（既有分支已处理，`useAcpChat.ts:927-943`） |

## 实施分期

| Phase | 产出 | 改动文件 | 依赖 |
|-------|------|---------|------|
| 1（P0 后端） | stopReason 判定 + system 消息落库/广播 | `src/ws/acp.rs`、可能的 `src/acp/chat_persistence.rs` helper | D1/D2/D3 |
| 2（P0 前端） | `prompt_done` 非正常分支呈现 + attention 用 error 语义 | `frontend/src/hooks/useAcpChat.ts`、`frontend/src/locales/{zh,en}/translation.json` | Phase 1 的消息文案 i18n key 约定 |
| 3（P0 验证） | 离线失败 + 重连后 hydrate 仍可见 | 前端集成测试（mock 帧序） | Phase 1-2 |
| 4（P1） | 手动恢复按 id 收敛 | `frontend/src/hooks/useAcpChat.ts`、`frontend/src/stores/chatStore.ts` | D4 定稿 |

## 验收标准

- [x] 后端单测：`end_turn` 不写入 system 消息；`refusal` / 未知值写入且只写一条（重复定稿不重复写）——`ws::acp::notice_tests::{normal_stop_reasons_write_no_system_row, refusal_writes_exactly_one_row_even_when_repeated_for_same_turn, next_generation_gets_its_own_notice}`。
- [x] 前端单测：`prompt_done{stop_reason:'refusal'}` 呈现失败提示且 `attention` 走 error（不复用 done）——`useAcpChat.turnfailure.test.tsx`（提示由后端 `system_message` 帧承载，前端不自行合成）。
- [x] 前端集成测试：失败发生时 WS 离线 → 重连 hydrate 后失败提示仍可见（覆盖 P0-2）——已覆盖「离线 + 刷新」与「在线」两种可达时序；「仅重连不刷新」的残余见文末勘误。
- [x] 手动回归：`docs/reference/archive/user-testing.md` §12.7 / T39（用可稳定复现的 `${expr}` heredoc 命令构造，见协议参考 §6.8）。
- [x] 质量门禁：`cargo clippy -D warnings`（0 警告）/ `tsc -b`（干净）/ `pnpm lint`（18 个改动前既有告警，0 新增）。
- [ ] 正式库核对：新发生的非正常结束在 `chat_messages` 中留下 `role='system'` 行，且不再出现「turn 定稿但无任何提示」。**需在真实环境跑一次 §12.7 后回填。** 2026-10-09 补记：这条验收当时被证伪过一次——正式库会话 `Pi ACP_1009-1438` 出现「turn 定稿但无任何提示」，但不是留痕链路坏了，而是 D1 的判定口径漏了「协议值合法 + 零产出」这一形态（见上方勘误，已修）。修后仍未在真实环境复核过，勾选需等新二进制上线后一次实际命中。
- [x] P1 验收：手动恢复不再产生重复行 —— `useAcpChat.alignreplay.test.tsx` 断言对齐载荷带既有行 id；「后端确实不再 INSERT」需真实库手动回归回填。

## 风险与降级

| 风险 | 缓解 |
|------|------|
| 判定口径过宽导致噪音（把 `max_tokens` 之类当成失败） | D1 白名单 + P2 之前不弹窗、只留痕 |
| system 消息与 assistant 行排序错位 | 实现时在 `created_at` 上显式串行并在测试中断言顺序 |
| 未知 stopReason 文案无 i18n key | 沿用 reaper system 消息约定（2026-09-21 起为 `label` 存 i18n key + `detail` 结构化载荷）：未命中 key 原样显示 |

### 勘误（2026-09-26 Phase 1-4 实施后）

**P0-2 仅完成「落库」半，前端补发半未实现——离线期间若不刷新页面，失败提示在当前标签页不可见。**

- 现象：WS 离线期间发生的非正常结束，后端已把 `role='system'` 行写进 `chat_messages`（D2），
  但 `system_notice_tx` / `turn_end_tx` 都是普通 broadcast（无历史、无补发），前台 frontend
  在重连后**不会**重新 hydrate，因此看不到这条提示，直到用户整页刷新。
- 根因是两条既有机制叠加（均非本计划引入）：① `ChatView.tsx:210` 的 `if (states[sid]?.hydrated) return`
  守卫使 `GET /messages` 每会话只跑一次，而 `chatStore` 无持久化 ⇒ 重连（无 remount）时
  `hydrated` 仍为 true；② `useAcpChat` 的 `hydratedRef.current` 只在 effect 里写 true、无任何
  一处写 false（`setHydrated(false)` 在 `src/` 下零调用）。
- **同一缺口影响已上线的权限超时告知**（`src/acp/reaper.rs:230` insert_message + `:239`
  notify_system_message，DB 与广播同源）。即「离线期间错过的 system 通知」是通道级问题，
  不限 turn 失败这一类。
- 补法需在后端（超出本计划 Phase 1-3 的前端边界）：给 system notice 加游标/补发机制
  （如连接时下发「上次未见的最新 N 条 system 行」），前端接 `connect()` 复位 `hydratedRef`
  或单独拉一次增量。**建议单独立项**，勿塞进本计划收尾。
- 已由 `frontend/src/hooks/useAcpChat.turnfailure.test.tsx` 固化为两个可达形态
  （在线失败只见 live frame / 离线+刷新只见 hydrate 行）与一条残余说明（重连不重 hydrate）。

**手动恢复会丢掉历史 system 通知的可见性（D4 已知残留，非本次回归）。**

- `commitReplay` 从空白重建 store，历史 `system` 行（权限超时告知 / 上一次的失败提示）不从
  重放帧里回来，而 DB 里仍在。故手动恢复后到下次整页刷新前，这些历史提示在 UI 上不可见。
- 基线 `0eea50d` 的 `commitReplay` 即此语义，D4 未改它（D4 只改「写回 DB 的载荷带不带 id」）。
  用户可能误以为「提示被清掉了」，故如实记录在此与 `user-testing.md` §12.7。
- 若要修：让 `commitReplay` 保留非重放来源的 system 行，或恢复后补拉一次。属 D4 之外的 UI 取舍，
  本计划不做。

**D1 的 `cancelled` 类目在留痕之前多了一道「本轮是否用户取消」的对账（2026-10-06 补充，非本计划实施偏差）。**

- 现场：用户点聊天队列 chip 的「立即发送」→ 当前 turn 被 cancel（D1 判为 Cancelled，写一条留痕，
  符合预期）→ `prompt_done` 触发 drain 发出排队消息 → **那条新消息也在 10ms 内被回 `cancelled`**，
  于是聊天流出现两条相同提示且用户那句话石沉大海。DB 时间线（`system / user / system` 交替、
  间隔 10ms）是判据：两条留痕分属两个 prompt 世代，不是重复渲染。
- 根因在 agent 侧（实测 codebuddy 2.161.4 的 cancel 粘滞窗口，见
  `docs/dev/debug-patterns/platform-protocol.md` 模式 13），但**它暴露的正是 D1 判定口径的盲区**：
  D1 只回答「这个 stopReason 算不算正常」，而 `cancelled` 的语义还取决于「这一轮是不是用户自己要取消的」。
  同一份协议值在两个世代上含义不同，只看值不看世代就会把实现缺陷写成「用户主动取消」。
- 修在留痕**之前**：`send_prompt` 内按 `cancel_requested_generation` 对账，粘滞取消有界重发，
  因此正常路径下根本不会产生第二条 Cancelled 留痕。D1 的白名单与留痕形态本身不变。

**D1 的白名单在 2026-10-09 被第二种形态击穿，已按 D1 预留的翻盘条件收窄（2026-10-09 补，非本计划原实施范围）。**

- 现场：正式库会话 `Pi ACP_1009-1438`（`830eebeb-b282-4b84-bf09-b319d75e9f58`）用户发「看下有什么未发布的改动」，150ms 后定稿一条 `text=''`、`duration_ms=400` 的 assistant 行，`blocks` 只有 `session_info_update(running:true)` + `usage_update` + `session_info_update(running:false)` 三帧 —— 聊天流是一个空气泡加**零提示**，正是本计划要消灭的形态。
- 根因不在宿主也不在链路：stepfun 提供方返回 403 `real_name_required`（Pi 会话文件 `~/.pi/agent/sessions/.../2026-10-09T06-38-46-431Z_01a11f62-ba9d-77a9-8478-a3700a863be8.jsonl` 末条 assistant 消息 `content: []`、`usage` 全 0、`stopReason:"error"` + `errorMessage`），而 **pi-acp 0.0.34 把它折成合法的 `end_turn`**（`agent_settled` → `settleTurn()` 的 `cancelRequested ? "cancelled" : "end_turn"`；`prompt()` 出口同样 `result === "error" ? … : "end_turn"`）。协议层看不出任何异常，D1 的「按协议值分类」在这条路径上是**结构性盲区**——不是判得太宽或太窄，而是观测量不够。
- 修复即 D1 的翻盘条件形态（当时写的是「无 assistant 文本」）：判定加一条**独立观测量**「本轮是否折叠过可见产出帧」（正文/思考/工具/计划；`turn_accumulator::output_seen`，按 `SessionUpdate` 变体判定，未知变体按「有产出」以免把正常 turn 判成失败）。白名单值 + 零产出 → 新类目 `StopEndClass::Empty`，走既有 D2 通道留痕（`system.turnFailed.empty`）、`prompt_done.abnormal=true`。`cancelled` / `refusal` 不改判：它们已有更准确的文案，改判反而丢信息。
- 取舍与残留：
  - 只留痕、**不抑制空气泡本身**（空的 assistant 行仍在流里）。抑制要动 `finalize_turn` 的行语义与 hydrate/sync 匹配（见 08-18 / 10-01 两份计划的约束），收益仅是少一行空白，代价是把存储语义搅进来。
  - 「无产出」的依据是累积器的 `output_seen`（fold 时置位、`begin_turn` 清零、`finalize_turn` 不清），**不看 `blocks` 帧窗**：窗口是有界驱逐（08-10 计划 D2），拿它当依据会把长 turn 误判成空。
  - 帧若晚于定稿才 fold（turn 已 inactive）会被判成空 turn —— 与改动前相比这是「多一条提示」，且那种帧本来也没进聊天流，判定与用户所见一致。
- 覆盖：`acp::turn_accumulator::tests::{visible_output_classification_follows_the_variant_table, bookkeeping_only_turn_reports_no_visible_output, visible_output_latches_once_seen_and_resets_on_begin_turn, visible_output_survives_frame_eviction}`；`ws::acp::tests::{classify_turn_end_narrows_only_the_normal_class, empty_turn_notice_has_its_own_copy_and_wire_reason, only_abnormal_class_maps_to_frame_abnormal}`；真实链路 `ws::acp::notice_tests::{dispatch_prompt_silent_end_turn_notices_empty_and_marks_abnormal, dispatch_prompt_end_turn_writes_no_notice_and_not_abnormal, whitelist_stop_reason_without_output_gets_one_empty_notice}` —— fake agent 的 `@PUSH@` 对照组分别复刻「有正文」与「只有记账帧」两种帧序。原 `normal_stop_reasons_write_no_system_row` 用例的前提（一个未折叠任何帧的 client）现在正是空 turn 的输入，已改名并改为断言 `Empty`；「正常结束不留痕」的防线移交真实链路的正文对照用例。
- 上游缺陷（pi-acp，非本项目）：provider error 应映射为 ACP 非正常终态（`refusal` 或 `_` 前缀自定义值），或至少把 `errorMessage` 作为 `agent_message_chunk` 下发；否则宿主永远只能报「什么都没给」而给不出原因。

**迟到帧孤儿气泡与「顶替定稿」：turn 结束信号缺失的多实现兜底（2026-10-11 补，非本计划原实施范围）。**

- 现场：用户报告 oh-my-pi 的 `/compact` 之后一个气泡永久停在「工作中 N秒·估算 X t/s」，同一会话下方还有第二个流式 turn，怀疑 agent 没发结束信号。
- 排查结论分两层。**表层是前端迟到帧竞态**（本次修复主对象）：每个 WS 连接的通知走同一条 `notify_tx`（cap 64），而投递方是多个独立 task（session_update / turn 事件 / crash / system notice）——**通道间无顺序保证**。turn 只推一帧正文（compact 的典型形态）时终态帧可能先到；此后迟到的正文帧按流式语义新建 `streaming: true` 气泡，而 `prompt_done` 不会来第二次——永久实时计时。**深层是真实缺口**：这类回合在协议层确实没有可观测终态，宿主不能把「agent 会回 PromptResponse」当约定的全部事实（工程准则 8），必须有兜底。
- 修复三层（与 D1 判定口径正交，不改留痕语义）：
  1. **前端 settled 收敛**（`chatStore.applySessionUpdate`）：`sending === false`（无活跃 turn）时迟到帧按「已定稿」落地——绝不铸 `streaming` 气泡；尾部可并入的 assistant 消息排除 **DB 权威行**（`id === dbId`，hydrate / `turn_snapshot` 生成，内容权威在库且原文很可能已折进该行），只收编本端 live 帧铸出的消息（`id=genId`），防重复/错拼。活跃 turn（`sending === true`）流式语义不变。
  2. **`turn_state` 全生命周期广播**：原 `TurnEndEvent` 改名 `TurnEvent` 并新增 `Started` 变体——所有 WS 连接在 turn 开始时实时收到 `turn_state{active:true}`（此前该帧只在「先 subscribe 再 snapshot」的连接路径下发快照值；`active:false` 有兜底分支、`active:true` 没有实时来源）。第二标签页与迟到订阅者的计时/`sending` 指示由此以真实 turn 开始为准。
  3. **顶替定稿（supersede）**：新 prompt 到达而无终态的旧 turn 被合成 `Done{stop_reason: "Superseded", duration: Some(timing)}`——不写 system 留痕（这不是失败；与 `InactivityTimeout` / cancel 兜底的 `Cancelled` 同属宿主合成终态，D2 载体沿用、D1 判定不变），前端 `Superseded` 分支只让 `markDone` 停表定稿、**不** fire attention（用户正在输入，假提醒只会打扰）。世代守卫原子化：`mark_prompt_idle_for_generation` 在 `activity` 锁内完成「世代比对 + 定稿」，杜绝旧 turn 的定稿者杀掉新 turn 的 TOCTOU（否则新 turn 的帧全部 fold 失败，计时与持久化双丢）；与 `claim_turn_end_notice_for_current_turn` 同一先例（取世代、比较、赋值在同一次持锁中完成）。`finalize_turn` 改为返回 `Option<TurnTiming>`（谁赢得跃迁），supersede 与各守卫靠它区分「我收的尾」与「轮不到我」。
- 覆盖：后端 `ws::acp::notice_tests::{new_prompt_supersedes_unfinalized_turn_with_synthetic_done（事件序 Started → Done{Superseded} → Started）, stale_generation_cannot_finalize_the_new_turn}`、`ws::acp::tests::turn_state_frame_serializes_with_type_tag_and_active`、`acp::turn_accumulator::tests::repeated_finalize_turn_emits_exactly_one_end_turn`（首个定稿调用赢得跃迁、后续为无操作）；前端 `useAcpChat.lateframe.test.tsx` 四条（终态先到 → 迟到正文落为已定稿、正文→终态→再迟到帧全部并回同一条且 dbId 保留、活跃 turn 内流式语义不变、`Superseded` 停表定稿不提醒且随后 `turn_state{active:true}` 重开计时）、`chatStore.test.ts` settled 判定（含尾行 DB 权威不收编）。
- 上游/多实现观察（§8）：oh-my-pi `/compact` 的某类回合观测不到结束信号。宿主兜底序列现为「cancel 后无终态 → `spawn_cancel_turn_fallback` watchdog；有新 prompt 顶掉 → supersede；长时间无任何活动 → reaper prompt-stale」三条；理论残余为「不发终态 + 无新 prompt + cancel 不触发 + 活动持续」——该形态下 turn 语义上仍活着，不算挂死，接受。
- `docs/architecture/backend.md` 的 ACP 信道小节（「重连续接协议」的 `turn_state` 语义、「生命周期钩子」、`turn_end_tx`→`TurnEvent` cast）按本勘误需同步改写；该文件当时存在并行未提交改动，为避免混提交顺延到该改动落笔之后一并更新。

## 文档闭环

- `docs/reference/acp-protocol-reference.md` §6.8：本计划落地后把「宿主现状（静默）」更新为「已留痕」。
- `CHANGELOG.md`：按核心规则 2 在**功能落地**时补条目（本次仅设计稿，不写）。
- `docs/dev/plans/backlog/`：P2 可重试入口若本次不做，落入 backlog 而非留在本文件。

### 勘误（2026-10-18）— mid-turn SYSTEM 告知改为「assistant 行内联 + 独立行兜底」

D2 的载体决策对 **turn 结束类**告知仍然成立：失败提示发生在 assistant 行定稿之后，独立行本身就是正确位置。但 **mid-turn** 告知（权限超时 auto/abort）沿用独立行会结构性置底：

- assistant 行是「一 turn 一行」，`created_at` 固定在 turn 起点；任何中途插入的 system 行在 hydrate 时都排到整行之后（实测 15m22s 的 turn 后跟 54 条 system 行）。
- live 侧 `system_notice` 与 `session_update` 分属两条广播 + 两个 task；自动审批又先 `resolve` 再广播，告知常晚于 agent 的后续输出。

现行为：

- 活跃 turn 内的告知由 `TurnAccumulator::append_host_update` 追加一帧合成 `session_info_update`（`_meta.omnitermSystem{id,label,detail}`）到当前 turn 的**有序帧窗口**；不参与 `text`/`output_seen`/tps/工具记账。独立 system 行仍落，作为帧窗口驱逐兜底，blocks 带同一 `noticeId`。
- live 帧改走 `session_update` 同一有序通道；自动审批通过 `PermissionManager::resolve_with` 的 `before_respond` 钩子在 agent 收到应答前入队。
- 前端 `dropInlinedSystemMessages` 在 hydrate / 上拉前插 / turn_snapshot / 聚焦补拉时按 `noticeId` 去掉重复的独立行；assistant 行解不出该 id（帧被逐出 / 旧数据）时保留独立行。
- live 合成帧由 classifier 映射为 `appendSystemBlock`，**直接内联进尾部 assistant 消息**（不再铸独立 SYSTEM 消息）；过程容器把「结论之前」的 system 块收进折叠器，随工作块一起折叠（只读告知，不承载按钮；真正的权限审批 banner 在容器外，不受影响）。结论之后的 system 块仍留容器外原位。
- `sync_messages` 的 cooked 回写增加守卫：载荷缺少已有内联 `noticeId` 时保留原始帧（慢消费者丢帧不静默丢数据）。
- **历史数据不回填**：旧 system 行没有 turn 内位置锚点，无法无损重排；它们仍在原列表位置，新告知按上述路径有序。

> **扩展（2026-12-14）**：`prompt_error` 帧新增可选 `row_id`（`send_prompt` 失败分支与崩溃看护 `CrashEvent{message, row_id}` 都填，与 `prompt_done.row_id` 同源）。前端错误路径据此与 `prompt_done` 共用 `syncCompletedTurnOnTerminal`：立即回写 cooked blocks（含 live 图片缩略图/占位）并把 `row_id` 落到 `dbId`，迟到缩略图仍按 `completedTurnSyncs` 补写。见 `docs/architecture/backend.md` 重连续接协议与 `docs/architecture/frontend.md`「Agent 输出的图片」。
