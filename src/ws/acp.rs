use std::sync::Arc;
use std::time::Duration;

use agent_client_protocol::schema::v1::StopReason;
use axum::{
    extract::{
        Path, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::HeaderMap,
    response::IntoResponse,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tracing::{debug, info};

use crate::AppState;
use crate::acp::chat_persistence;
use crate::acp::permission::PermissionRequestEvent;
use crate::acp::terminal::TerminalActivity;
use crate::acp::turn_accumulator::{TurnStats, TurnTiming};
use crate::acp::{AcpClient, FileInput, ImageInput, ResourceInput, TurnEvent, client};
use crate::api::agents::load_agent;

/// 单条客户端帧的体积上限。这是管道自身的口径，不是内容判断：tungstenite 默认
/// `max_frame_size` 为 16MiB，超限会直接关掉连接（不是报错），所以在入口显式拦
/// 一道并给出可读错误。图片与附件文件都 base64 内联在帧里，是把帧撑大的东西。
const MAX_PROMPT_FRAME_BYTES: usize = 12 * 1024 * 1024;

/// 字节数 → MiB，仅用于错误文案。
fn mib(bytes: usize) -> f64 {
    bytes as f64 / (1024.0 * 1024.0)
}
/// 单次 prompt 的 `@` 文件引用上限。
const MAX_AT_REFERENCES: usize = 8;
/// 单个 `@` 引用文件注入内容上限（超出截断）。
const MAX_AT_FILE_BYTES: usize = 64 * 1024;

/// 从 prompt 文本提取 `@path` 引用。`@` 前必须是行首或空白（排除 email 等误报），
/// 去重保序，上限 [`MAX_AT_REFERENCES`]。
fn extract_at_paths(text: &str) -> Vec<String> {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"(?:^|\s)@([^\s@]+)").unwrap());
    let mut out: Vec<String> = Vec::new();
    for cap in re.captures_iter(text) {
        let p = &cap[1];
        if !out.iter().any(|e| e == p) {
            out.push(p.to_string());
            if out.len() >= MAX_AT_REFERENCES {
                break;
            }
        }
    }
    out
}

/// 解析 `@path` 引用为文件内容资源：workspace 内 sanitize + 读取（≤64KB 截断）。
/// 任何失败（越界/不存在/目录/非 UTF-8）静默跳过该引用 —— 引用是增强不是硬依赖。
async fn resolve_at_references(
    db: &sqlx::SqlitePool,
    session_id: &str,
    text: &str,
) -> Vec<ResourceInput> {
    let paths = extract_at_paths(text);
    if paths.is_empty() {
        return Vec::new();
    }
    let row: Option<(String,)> = sqlx::query_as("SELECT workspace_path FROM sessions WHERE id = ?")
        .bind(session_id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();
    let Some((ws_path,)) = row else {
        return Vec::new();
    };
    let base = std::path::PathBuf::from(ws_path);
    let mut out = Vec::new();
    for rel in paths {
        let abs = match crate::fs::sanitize_path(&base, &rel) {
            Ok(p) => p,
            Err(e) => {
                debug!("@ 引用跳过（路径无效）: {}: {}", rel, e);
                continue;
            }
        };
        if abs.is_dir() {
            debug!("@ 引用跳过（是目录）: {}", rel);
            continue;
        }
        let content = match tokio::fs::read_to_string(&abs).await {
            Ok(c) => c,
            Err(e) => {
                debug!("@ 引用跳过（读取失败）: {}: {}", rel, e);
                continue;
            }
        };
        let text = if content.len() > MAX_AT_FILE_BYTES {
            let mut end = MAX_AT_FILE_BYTES;
            while !content.is_char_boundary(end) {
                end -= 1;
            }
            format!("{}\n… [content truncated at 64KB]", &content[..end])
        } else {
            content
        };
        out.push(ResourceInput { uri: format!("file://{}", abs.display()), label: rel, text });
    }
    out
}

/// ACP WS 入口。CSWSH 防御见 `enforce_ws_origin`——ACP 入口能驱动 agent
/// 执行任意 prompt，跨站劫持后果比终端更重，故同样在升级前校验。
pub async fn ws_acp_handler(
    ws: WebSocketUpgrade,
    Path(session_id): Path<String>,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Some(rejected) = crate::ws::enforce_ws_origin(&headers) {
        return rejected;
    }
    info!("ACP WS upgrade request: session_id={}", session_id);
    ws.on_upgrade(move |socket| handle_acp_ws(socket, session_id, state))
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type")]
enum AcpClientMessage {
    #[serde(rename = "prompt")]
    Prompt {
        text: String,
        /// 图片附件（可选，旧前端不带此字段）。
        #[serde(default)]
        images: Vec<ImageInput>,
        /// 普通文件附件（可选，旧前端不带此字段）。与 images 同为内联转发，
        /// 需 agent 声明 `promptCapabilities.embeddedContext`。
        #[serde(default)]
        files: Vec<FileInput>,
    },
    #[serde(rename = "cancel")]
    Cancel,
    #[serde(rename = "load_session")]
    LoadSession,
    #[serde(rename = "permission_response")]
    PermissionResponse { id: String, option_id: String },
    #[serde(rename = "set_config_option")]
    SetConfigOption { config_id: String, value: String },
    /// 心跳探针（客户端发起）：服务端原样回一帧 `pong`。
    ///
    /// 为什么需要：ACP WS 两端此前都没有任何保活字节，释放态连接寿命稳定落在
    /// ~125s（隧道/承载网空闲重置，实测见 `docs/dev/plans/2026-09-19-ws-idle-disconnect-heartbeat.md`）。
    /// 重置形态是 `ResetWithoutClosingHandshake`，且**冻结页不补派 onclose**
    /// （移动端切后台 / bfcache），前端于是握着一条已死的 socket 而不自知：
    /// `sendPrompt` 见 `readyState !== OPEN` 直接静默 return —— 用户打字毫无反应，
    /// 即「假死」。有了 ping/pong，前端连续 N 个周期收不到 pong 即可主动断开重连。
    ///
    /// 间隔与判定阈值在前端（`useAcpChat` 的 `HEARTBEAT_*` 常量），服务端只做无状态
    /// 回包：不记连接、不起定时器——多一个服务端状态就多一处要收尸的生命周期。
    /// 页面隐藏时前端主动停发（移动端电量账），故服务端看不到持续 ping 也无需清理。
    #[serde(rename = "ping")]
    Ping,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type")]
enum AcpServerMessage<'a> {
    #[serde(rename = "error")]
    Error {
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<&'a str>,
        message: &'a str,
    },
    #[serde(rename = "session_update")]
    SessionUpdate {
        data: serde_json::Value,
        /// accumulator 赋予该帧的 turn 内单调 seq；非 turn 帧（config/commands/重放）为 None。
        /// 前端据此对进行中 turn 的 live 帧去重（见 turn_snapshot 帧与 useAcpChat 对账）。
        #[serde(skip_serializing_if = "Option::is_none")]
        seq: Option<u64>,
    },
    #[serde(rename = "prompt_done")]
    PromptDone {
        stop_reason: &'a str,
        /// 刚结束 turn 的 DB 行 id。前端据此把 cooked `blocks` 精确回写到那一行
        /// （后端落的是原始帧，体积大两个数量级）。`None` = 本 turn 未折叠任何帧，
        /// 无行可回写。与 `turn_snapshot.row_id` 同一个值。
        #[serde(skip_serializing_if = "Option::is_none")]
        row_id: Option<&'a str>,
        /// 刚结束 turn 的时长（`{ work_ms, wait_ms }`，与 `TurnTiming` 的 serde 输出
        /// 一致；camel 映射在前端做）。前端据此立刻给该条回复标上耗时，
        /// 不必等下次 hydrate 读 DB。`None` = 该 turn 未经累积器定稿。
        #[serde(skip_serializing_if = "Option::is_none")]
        duration: Option<&'a TurnTiming>,
        /// 本轮是否为**非正常结束**（error 语义；`false` 时整个字段省略，故
        /// 「字段缺失」= 正常，旧前端无需改动即可兼容）。
        ///
        /// 判定口径（stopReason 白名单 + 未知值一律按非正常）只在后端做一次并
        /// 由此下发：同一判断散在前后两端必然漂移，而漏判的代价是「turn 静默定稿、
        /// 无任何失败痕迹」（AGENTS.md 工程准则 7①，本次事故的直接根因）。
        /// 注意 `cancelled` 亦是非正常，但它是用户主动行为、不算错误，故为
        /// `false`；其留痕走 system 消息的单独文案（`system.turnFailed.cancelled`）。
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        abnormal: bool,
    },
    #[serde(rename = "prompt_error")]
    PromptError {
        message: &'a str,
        /// 刚定稿 turn 的 DB 行 id（`None` = 未折叠可见帧/无行可写，字段省略）。
        /// 前端据此在错误路径也立即回写 cooked blocks（含图片缩略图），刷新后
        /// 不丢 live 内存里的图片；与 `prompt_done.row_id` 同源同义。
        #[serde(skip_serializing_if = "Option::is_none")]
        row_id: Option<&'a str>,
    },
    /// 后端主动产生的系统通知（如权限超时回收告知）：在聊天流里以 system
    /// 消息显示，与 agent 崩溃（`prompt_error`）语义区分。`detail` 为可选
    /// 结构化详情（权限超时行动说明"错过了什么"，见 `SystemNotice`）。
    #[serde(rename = "system_message")]
    SystemMessage {
        label: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<&'a serde_json::Value>,
        /// mid-turn 内联告知的去重 id（与 assistant 帧 `_meta.omnitermSystem.id`
        /// 同值）；前端在 turn_snapshot / 聚焦补拉后据此去掉重复的独立 system
        /// 消息。独立 system 行（turn 失败等）缺省该字段。
        #[serde(skip_serializing_if = "Option::is_none")]
        notice_id: Option<&'a str>,
    },
    #[serde(rename = "terminal_activity")]
    TerminalActivity {
        id: String,
        command: String,
        args: Vec<String>,
        status: String,
        exit_code: Option<u32>,
    },
    #[serde(rename = "replay_start")]
    ReplayStart,
    #[serde(rename = "replay_end")]
    ReplayEnd,
    #[serde(rename = "process_alive")]
    ProcessAlive { alive: bool },
    #[serde(rename = "permission_request")]
    PermissionRequest { id: &'a str, request: &'a serde_json::Value },
    /// 审批已解决（用户在任一连接应答 / session cancel 批量取消）：所有连接
    /// 据此清除对应 banner（审批可能由其他标签页/设备应答）。
    #[serde(rename = "permission_resolved")]
    PermissionResolved { id: &'a str },
    /// 连接时 pending 审批重放完毕的标记帧：前端据此对账——内存中不在重放集合
    /// 里的 banner 是断连窗口过期项（错过了 permission_resolved 广播），应清除。
    #[serde(rename = "permissions_synced")]
    PermissionsSynced,
    /// agent 能力声明（prompt 图片 / 嵌入上下文 / 会话删除），client 就绪时推送，
    /// 前端据此显示/隐藏/置灰附件入口与「同时删除 agent 侧记录」勾选框。
    /// `agent_name` 为当前会话所用 agent 的 `display_name`，用于聊天气泡正确显示
    /// agent 身份（而非硬编码 "agent"）。
    /// `embedded_context` = `promptCapabilities.embeddedContext`（文件附件与
    /// @path 引用共用此门控）。
    /// `agent_delete` = `sessionCapabilities.delete`（存在即支持）：勾选框的唯一
    /// 实时真源，未收到该帧（本浏览器未连过该会话）时前端按「未知」禁用勾选
    /// （未知→不删的安全默认，见计划 D3）。
    #[serde(rename = "capabilities")]
    Capabilities { image: bool, embedded_context: bool, agent_delete: bool, agent_name: String },
    /// turn 活跃态。连接时下发快照（`active:false` 时前端定稿任何残留的 streaming
    /// 消息，兜底「turn 在 WS 断开期间已结束」）；此后随 turn 生命周期实时广播
    /// `active:true`（`TurnEvent::Started` → 本帧）：所有标签页——不只发 prompt
    /// 的那个——据此显示思考指示/计时，迟到帧的定稿/流式归属判定也有可靠的真值。
    #[serde(rename = "turn_state")]
    TurnState { active: bool },
    /// 连接时下发进行中 turn 的快照，供重连客户端无缝续接（仅 active 且已折叠过帧时）。
    /// `blocks` 是 `{"v":1,"frames":[...]}` 原始帧包裹（含图片侧存合并回来的大图帧）；
    /// `seq` 为已折叠进该行的最高水位，后续 live 帧 seq 大于它才应用（见 useAcpChat
    /// 对账）。`complete` 为 true 表示快照覆盖整轮结构（无结构帧被驱逐/丢弃），前端
    /// 可以正常做 cooked 回写；false/缺省则只持有残片，须跳过回写。
    #[serde(rename = "turn_snapshot")]
    TurnSnapshot {
        row_id: String,
        text: String,
        blocks: String,
        seq: u64,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        complete: bool,
        /// 被后端图片预算拒收的图片张数（0 省略）；前端据此恢复合并 limit 占位块。
        #[serde(skip_serializing_if = "Option::is_none")]
        omitted_images: Option<usize>,
    },
    /// 进行中 turn 的实时读数（工作 / 工具耗时 / 估算速度），后端结算、前端只显示。
    /// turn 激活期间按秒推送（`TurnEvent::Started` 后立刻推一帧，连接时若 turn
    /// 活跃也由首个 tick 立即推）；`tool_ms` = 0 或字段缺省在前端同样不渲染。
    #[serde(rename = "turn_stats")]
    TurnStats {
        work_ms: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_ms: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tps: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        ttft_ms: Option<u64>,
    },
    /// 心跳应答（`ping` 的回复）。无载荷、无状态，前端只据此复位「未收到 pong」计数。
    #[serde(rename = "pong")]
    Pong,
}

/// 把一条 session_update 通知序列化为 WS 帧并经 notify_tx 发出。
/// 返回 false 表示通道已关闭（WS 断开），调用方可据此提前退出。
async fn forward_session_update(
    tx: &tokio::sync::mpsc::Sender<Message>,
    notif: &crate::acp::handler::SeqNotification,
) -> bool {
    let data = serde_json::to_value(&notif.notification).unwrap_or_default();
    let frame = serde_json::to_string(&AcpServerMessage::SessionUpdate { data, seq: notif.seq })
        .unwrap_or_default();
    tx.send(Message::Text(frame.into())).await.is_ok()
}

async fn spawn_notify_task(
    session_id: &str,
    mut rx: tokio::sync::broadcast::Receiver<crate::acp::handler::SeqNotification>,
    notify_tx: tokio::sync::mpsc::Sender<Message>,
) {
    let session_id = session_id.to_string();
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(seq_notif) => {
                    let data = serde_json::to_value(&seq_notif.notification).unwrap_or_default();
                    let msg = serde_json::to_string(&AcpServerMessage::SessionUpdate {
                        data,
                        seq: seq_notif.seq,
                    })
                    .unwrap_or_default();
                    tracing::debug!(
                        session_id = %session_id,
                        "ACP notify task: forwarding session_update seq={:?}",
                        seq_notif.seq
                    );
                    if notify_tx.send(Message::Text(msg.into())).await.is_err() {
                        tracing::warn!(session_id = %session_id, "ACP notify task: notify_tx closed (WS gone), exiting");
                        break;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                    tracing::warn!(
                        session_id = %session_id,
                        "ACP notify task: session_update broadcast closed (client dropped), exiting"
                    );
                    break;
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    tracing::warn!(
                        session_id = %session_id,
                        "ACP WS subscriber lagged by {} messages; dropped stale updates",
                        n
                    );
                }
            }
        }
    });
}

/// 实时读数（`turn_stats`）推送间隔。与旧前端本地计时的 1s 跳动同频——秒级读数
/// 不需要更密，且读数在后端结算，前端只做显示（见 work-time 计划 E23）。
const TURN_STATS_PUSH_INTERVAL: Duration = Duration::from_secs(1);

/// 序列化一帧实时读数；无活跃 turn（`None`）时不发帧——空闲连接零流量。
fn turn_stats_frame(stats: Option<TurnStats>) -> Option<String> {
    let stats = stats?;
    Some(
        serde_json::to_string(&AcpServerMessage::TurnStats {
            work_ms: stats.work_ms,
            tool_ms: stats.tool_ms,
            tps: stats.tps,
            ttft_ms: stats.ttft_ms,
        })
        .unwrap_or_default(),
    )
}

/// 转发 turn 生命周期事件：`Started` → `turn_state{active:true}`，
/// `Done` → `prompt_done`，`Error` → `prompt_error`。经 broadcast 使所有连接
/// （含 prompt 进行中断线重连的新连接）都能收到结束信号；旧实现只发给发起
/// prompt 的连接，重连后前端永远停留在 running 态。`Started` 同样必须广播：
/// 非发起标签页只有收到它才知道 turn 已开始（连接快照只在连接那一刻下发）。
///
/// 本任务同时承担活跃 turn 的 `turn_stats` 按秒推送：首个 tick 立即就绪，故连接
/// 时 turn 已活跃也能马上收到一帧；`Started` 之后再补一帧（读数从 0 起跳，前端
/// 不必等满一秒）。无活跃 turn 时 tick 只是空查（`live_turn_stats` 返回 `None`），
/// 不产生流量。`MissedTickBehavior::Delay` 防任务被调度延迟后补偿式连发。
async fn spawn_turn_event_task(
    session_id: &str,
    mut rx: tokio::sync::broadcast::Receiver<TurnEvent>,
    notify_tx: tokio::sync::mpsc::Sender<Message>,
    client: Arc<AcpClient>,
) {
    let session_id = session_id.to_string();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(TURN_STATS_PUSH_INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            let msg = tokio::select! {
                biased;
                event = rx.recv() => match event {
                    Ok(TurnEvent::Started) => {
                        // turn 开始：广播 active 帧后立刻补一帧实时读数。begin_turn
                        // 发生在广播之前（mark_prompt_active），读到的即以本刻为起点的
                        // 活跃读数。
                        let active = serde_json::to_string(&AcpServerMessage::TurnState {
                            active: true,
                        })
                        .unwrap_or_default();
                        if notify_tx.send(Message::Text(active.into())).await.is_err() {
                            break;
                        }
                        match turn_stats_frame(client.live_turn_stats()) {
                            Some(msg) => msg,
                            None => continue,
                        }
                    }
                    Ok(TurnEvent::Done { stop_reason, row_id, duration, abnormal }) => {
                        serde_json::to_string(&AcpServerMessage::PromptDone {
                            stop_reason: &stop_reason,
                            row_id: row_id.as_deref(),
                            duration: duration.as_ref(),
                            abnormal,
                        })
                        .unwrap_or_default()
                    }
                    Ok(TurnEvent::Error { message, row_id }) => {
                        serde_json::to_string(&AcpServerMessage::PromptError {
                            message: &message,
                            row_id: row_id.as_deref(),
                        })
                        .unwrap_or_default()
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        tracing::warn!(
                            session_id = %session_id,
                            "ACP turn-event subscriber lagged by {} messages; dropped stale events",
                            n
                        );
                        continue;
                    }
                },
                _ = tick.tick() => match turn_stats_frame(client.live_turn_stats()) {
                    Some(msg) => msg,
                    None => continue,
                },
            };
            if notify_tx.send(Message::Text(msg.into())).await.is_err() {
                break;
            }
        }
    });
}

/// 转发 agent 进程崩溃错误：收到即作为 `prompt_error` 帧推给前端，
/// 使用户能看到崩溃原因而非仅连接断开。
async fn spawn_crash_task(
    session_id: &str,
    mut rx: tokio::sync::broadcast::Receiver<client::CrashEvent>,
    notify_tx: tokio::sync::mpsc::Sender<Message>,
) {
    let session_id = session_id.to_string();
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(event) => {
                    let msg = serde_json::to_string(&AcpServerMessage::PromptError {
                        message: &event.message,
                        row_id: event.row_id.as_deref(),
                    })
                    .unwrap_or_default();
                    if notify_tx.send(Message::Text(msg.into())).await.is_err() {
                        break;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    tracing::warn!(
                        session_id = %session_id,
                        "ACP crash-event subscriber lagged by {} messages; dropped stale events",
                        n
                    );
                }
            }
        }
    });
}

/// 转发后端主动产生的系统通知（权限超时回收告知等）：收到即作为
/// `system_message` 帧推给前端，在聊天流里显示（与崩溃的 `prompt_error` 区分）。
async fn spawn_system_notice_task(
    session_id: &str,
    mut rx: tokio::sync::broadcast::Receiver<crate::acp::client::SystemNotice>,
    notify_tx: tokio::sync::mpsc::Sender<Message>,
) {
    let session_id = session_id.to_string();
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(notice) => {
                    let msg = serde_json::to_string(&AcpServerMessage::SystemMessage {
                        label: &notice.label,
                        detail: notice.detail.as_ref(),
                        notice_id: notice.notice_id.as_deref(),
                    })
                    .unwrap_or_default();
                    if notify_tx.send(Message::Text(msg.into())).await.is_err() {
                        break;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    tracing::warn!(
                        session_id = %session_id,
                        "ACP system-notice subscriber lagged by {} messages; dropped stale notices",
                        n
                    );
                }
            }
        }
    });
}

/// 转发 agent 终端命令生命周期事件：创建/退出转为 `terminal_activity` 帧，
/// 使前端能感知 agent 在后台执行的命令（否则完全不可见）。
async fn spawn_terminal_task(
    session_id: &str,
    mut rx: tokio::sync::broadcast::Receiver<TerminalActivity>,
    notify_tx: tokio::sync::mpsc::Sender<Message>,
) {
    let session_id = session_id.to_string();
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(ev) => {
                    let (id, command, args, status, exit_code) = match ev {
                        TerminalActivity::Created { id, command, args } => {
                            (id, command, args, "created".to_string(), None)
                        }
                        TerminalActivity::Exited { id, exit_code } => {
                            (id, String::new(), Vec::new(), "exited".to_string(), exit_code)
                        }
                    };
                    let msg = serde_json::to_string(&AcpServerMessage::TerminalActivity {
                        id,
                        command,
                        args,
                        status,
                        exit_code,
                    })
                    .unwrap_or_default();
                    if notify_tx.send(Message::Text(msg.into())).await.is_err() {
                        break;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    tracing::warn!(
                        session_id = %session_id,
                        "ACP terminal-event subscriber lagged by {} messages; dropped stale events",
                        n
                    );
                }
            }
        }
    });
}

async fn spawn_permission_task(
    session_id: &str,
    mut rx: tokio::sync::broadcast::Receiver<PermissionRequestEvent>,
    notify_tx: tokio::sync::mpsc::Sender<Message>,
) {
    let session_id = session_id.to_string();
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(event) => {
                    let msg = serde_json::to_string(&AcpServerMessage::PermissionRequest {
                        id: &event.id,
                        request: &event.request,
                    })
                    .unwrap_or_default();
                    if notify_tx.send(Message::Text(msg.into())).await.is_err() {
                        break;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    tracing::warn!(
                        session_id = %session_id,
                        "ACP permission-event subscriber lagged by {} messages; dropped stale events",
                        n
                    );
                }
            }
        }
    });
}

/// 转发审批解决事件为 `permission_resolved` 帧：审批可能由其他标签页/设备
/// 应答（resolve）或经 session cancel 批量取消，所有连接都要即时清除 banner。
async fn spawn_permission_resolved_task(
    session_id: &str,
    mut rx: tokio::sync::broadcast::Receiver<String>,
    notify_tx: tokio::sync::mpsc::Sender<Message>,
) {
    let session_id = session_id.to_string();
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(id) => {
                    let msg =
                        serde_json::to_string(&AcpServerMessage::PermissionResolved { id: &id })
                            .unwrap_or_default();
                    if notify_tx.send(Message::Text(msg.into())).await.is_err() {
                        break;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    tracing::warn!(
                        session_id = %session_id,
                        "ACP permission-resolved subscriber lagged by {} messages; dropped stale events",
                        n
                    );
                }
            }
        }
    });
}

/// 查询 ACP 会话所用 agent 的 `display_name`（用于聊天气泡身份显示）。
/// 查不到（非 ACP 会话 / agent 缺失）时返回空串，前端回退到 "agent"。
async fn query_agent_name(db: &sqlx::SqlitePool, session_id: &str) -> String {
    let row: Option<(String,)> =
        sqlx::query_as("SELECT a.display_name FROM sessions s JOIN agents a ON a.id = s.agent_id WHERE s.id = ? AND s.runtime_kind = 'acp'")
            .bind(session_id)
            .fetch_optional(db)
            .await
            .ok()
            .flatten();
    row.map(|(name,)| name).unwrap_or_default()
}

/// D1 判定结果：turn 结束是否「正常」。
///
/// 与协议的 `StopReason` 不是一一对应：这里是**宿主对终态的语义判定**
/// （协议合法值 ≠ 成功语义，见计划 2026-09-19 D1）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StopEndClass {
    /// 白名单「正常值」且本轮确有可见产出：不留痕、不算错，前端按 done 处理。
    Normal,
    /// 用户主动取消：留痕（单独文案），但**不算错误**。
    Cancelled,
    /// 非正常结束（含一切未知值）：留痕 + error 语义。
    Abnormal,
    /// 协议回了白名单正常值，但本轮**一个可见产出帧都没有** —— 空气泡。
    /// 留痕（单独文案）+ error 语义：这是实现的失败被它自己收敛成了合法值，
    /// 见 [`classify_turn_end`] 与 `docs/reference/acp-protocol-reference.md` §6.8。
    Empty,
}

impl StopEndClass {
    /// 是否给前端下发 `prompt_done.abnormal`（error 语义：红色通知 + 回合错误态）。
    ///
    /// `Cancelled` 不是错误（用户自己按的），`Empty` 是（agent 什么都没交）。
    fn is_error_semantics(self) -> bool {
        matches!(self, Self::Abnormal | Self::Empty)
    }
}

/// D1：白名单「正常值」，其余（含未知）按非正常处理。
/// - `Normal`: EndTurn / MaxTokens / MaxTurnRequests → 不留痕
/// - `Cancelled`: Cancelled → 留痕（单独文案），不算错误
/// - `Abnormal`: Refusal / 未来新增变体（`_` 兜底臂）→ 留痕 + error 语义
///
/// 为什么按类型匹配而非按 wire 字符串：v1 schema 的 `StopReason` 是 `#[non_exhaustive]`
/// 闭枚举（无 `Other` 变体），未知值在反序列化阶段就失败并走 `TurnEvent::Error`；
/// 加 `_` 兜底臂是为 crate 升级到带 `Other(String)` 的 schema 预留（AGENTS.md §8：
/// 不得把单一实现的行为当作约定的全部事实）。
///
/// **覆盖面说明（诚实记录，勿伪造测试）**：截至 agent-client-protocol-schema 1.9.1
/// （2026-10-01 SDK 升级后本仓锁定版本，SDK 2.2.0），`StopReason` 仍只有五个单位变体，**`_` 兜底臂
/// 今天不可达**——unknown/`_` 前缀值在 JSON 反序列化阶段即失败，直接走
/// `dispatch_prompt` 的 `Err` 分支（`TurnEvent::Error`），到不了本函数。
/// 故本仓的单测只能覆盖五个已存在变体；兜底臂的价值在于未来 crate 升级时
/// 「未知值仍然按非正常」这一不变式不丢失（升级后应为其补一条测试）。
fn classify_stop_reason(r: &StopReason) -> StopEndClass {
    match r {
        // 协议文档把 max_tokens / max_turn_requests 列为合法终态：内容可能被截断，
        // 但那不是「失败」，用户能自行判断（计划 D1 白名单 + 风险表：判定过宽会
        // 把 token 上限之类当失败，造成噪音）。
        StopReason::EndTurn | StopReason::MaxTokens | StopReason::MaxTurnRequests => {
            StopEndClass::Normal
        }
        // 用户点了取消：必须留痕（否则表现为「这一轮凭空消失」），但不是错误。
        StopReason::Cancelled => StopEndClass::Cancelled,
        // `Refusal` 是本次事故的现场形态：agent 侧工具批次异常 → 协议回 refusal，
        // 失败原因只存在于 agent 自己的日志里（协议参考 §6.8）。宿主若不在此留痕，
        // 聊天流里表现为「turn 静默定稿」。
        StopReason::Refusal => StopEndClass::Abnormal,
        // 兜底臂：未来 schema 新增的变体一律按非正常处理。把未知值当正常 = 静默
        // 失败（本次事故的判决），当异常 = 多一条提示但可发现、可修。
        _ => StopEndClass::Abnormal,
    }
}

/// 宿主对 turn 终态的**最终**判定 = 协议值类目 + 本轮是否有可见产出。
///
/// 为什么还要看产出而不只看 stopReason：实现可以把失败收敛成一个合法值。实测
/// pi-acp 0.0.34 —— 模型提供方返回 403（stepfun 要求实名认证，token 消耗 0、
/// assistant 消息 `content: []` + `stopReason:"error"` + `errorMessage`），它把
/// `agent_settled` 无条件解析成 `end_turn`（其 `settleTurn()` 只看「有没有被取消」），
/// 错误文案只留在它自己的会话文件里，ACP 侧既没有 error 也没有任何内容帧。
/// 于是聊天流是一个 400ms 的空气泡 + 零提示（正式库会话 `Pi ACP_1009-1438`，
/// 2026-10-09）。这是计划 2026-09-19 D1「翻盘条件」里预留的窄化方向：
/// 合法 `end_turn` 且本轮无内容 ⇒ 判非正常。
///
/// 只在 `Normal` 上收窄，不动 `Cancelled` / `Abnormal`：那两类已有各自更准确的文案，
/// 把它们改判成「空 turn」会丢掉信息（取消的一轮无输出是用户按的，不是失败）。
fn classify_turn_end(r: &StopReason, has_visible_output: bool) -> StopEndClass {
    match classify_stop_reason(r) {
        StopEndClass::Normal if !has_visible_output => StopEndClass::Empty,
        other => other,
    }
}

/// 取协议 wire 形态（snake_case，如 `end_turn` / `_custom`），用于 system 消息的 detail
/// 与文案插值。与 `prompt_done.stop_reason` 的 Debug 形态刻意不同源、各司其职：
/// detail 面向人读（协议原文），stop_reason 面向既有前端 cancel 判定（勿改其格式）。
fn stop_reason_wire(r: &StopReason) -> String {
    // `serde_json` 对单位变体输出带引号的 snake_case 字符串，去引号即协议原文；
    // 序列化不可能失败（单位变体、无自定义 Serialize)，失败时退化 Debug 形态，
    // 保证任何情况下 detail 都有可读值（AGENTS.md §8 显式回退）。
    serde_json::to_string(r)
        .ok()
        .map(|s| s.trim_matches('"').to_string())
        .unwrap_or_else(|| format!("{:?}", r))
}

/// system 消息的 i18n key（label 列）：agent 拒绝继续。
///
/// 前端命中才翻译，未命中**原样显示** —— 2026-08-18 起的历史 system 行即靠该
/// 回退保持可读（见 reaper 的 `SYSTEM_LABEL_PERM_TIMEOUT_*` 同族约定）。
const SYSTEM_LABEL_TURN_FAILED_REFUSAL: &str = "system.turnFailed.refusal";

/// system 消息的 i18n key（label 列）：用户取消。
const SYSTEM_LABEL_TURN_FAILED_CANCELLED: &str = "system.turnFailed.cancelled";

/// system 消息的 i18n key（label 列）：其他非正常原因（含未来未知值）。
/// 文案经 `{{reason}}` 插值带出协议原文，未知值不吞（AGENTS.md §8）。
///
/// **不可达直到 crate 升级**：当前锁定的 agent-client-protocol-schema 1.9.1 里 v1
/// `StopReason` 是闭枚举（5 个单位变体、无 `Other`），未知值在反序列化阶段就失败并
/// 走 `TurnEvent::Error`，到不了这里。升级到带 `Other(String)` 的 schema 后：
/// ① 先补一条 `(Abnormal, Other)` 的用例（现有
/// `unknown_variant_is_unreachable_today_documented` 断言会随之转红，即是提醒）；
/// ② 确认 `stop_reason_wire` 对 `Other` 产出 `_` 前缀的自定义 wire 形态。
const SYSTEM_LABEL_TURN_FAILED_OTHER: &str = "system.turnFailed.other";

/// system 消息的 i18n key（label 列）：协议说正常结束，本轮却无任何可见产出。
const SYSTEM_LABEL_TURN_FAILED_EMPTY: &str = "system.turnFailed.empty";

/// 非正常/取消结束的留痕文案。label 是 i18n key（前端命中才翻译，未命中原样显示），
/// text 是中文兜底（text 列语义与 2026-08-18 起的 system 行一致），detail 带协议原文。
struct TurnEndNotice {
    label: &'static str,
    text: String,
    detail: serde_json::Value,
}

/// 非正常/取消/空 turn 结束的留痕文案。`Normal` 返回 `None`（正常结束不留痕）。
///
/// 三条文案都写成一句话并带上 `stopReason=<协议原文>`：让用户在**不查日志**时
/// 就能判断这一轮失败还是被取消、失败在协议层是什么形态；未知值同样走
/// [`SYSTEM_LABEL_TURN_FAILED_OTHER`] + `{{reason}}` 插值，绝不吞成通用文案
/// （吞了就退回本次事故的「无任何痕迹」）。
///
/// `Empty` 的文案必须自带「没有任何输出」这层意思并给出下一步（重试 / 查 agent
/// 侧配置）：它对应的是实现把失败写成合法 `end_turn` 的形态，协议原文本身
/// （`end_turn`）不携带任何失败信息，用户光看原文推不出问题。
///
/// 各条分支按**类型**而非 wire 字符串分流：字符串比对会在 `StopReason` 改名时
/// 静默失效（改 Debug/serde 形态，文案默默掉到 other 分支）。
fn build_turn_end_notice(r: &StopReason, class: StopEndClass) -> Option<TurnEndNotice> {
    let wire = stop_reason_wire(r);
    let (label, text) = match (class, r) {
        (StopEndClass::Normal, _) => return None,
        (StopEndClass::Cancelled, _) => {
            (SYSTEM_LABEL_TURN_FAILED_CANCELLED, format!("这一轮已被取消（stopReason={wire}）。"))
        }
        (StopEndClass::Empty, _) => (
            SYSTEM_LABEL_TURN_FAILED_EMPTY,
            format!(
                "这一轮没有任何输出（stopReason={wire}）：agent 未产出正文或工具调用，可能是对端静默失败，重试或检查 agent 侧配置。"
            ),
        ),
        (StopEndClass::Abnormal, StopReason::Refusal) => (
            SYSTEM_LABEL_TURN_FAILED_REFUSAL,
            format!("这一轮未正常完成：agent 拒绝继续（stopReason={wire}）。"),
        ),
        // 其余的 Abnormal（当前不可达，见 classify_stop_reason 的覆盖面说明）：
        // 统一走 other 文案 + 原文插值，让未知原因至少可见、可追。
        (StopEndClass::Abnormal, _) => (
            SYSTEM_LABEL_TURN_FAILED_OTHER,
            format!("这一轮以非正常原因结束（stopReason={wire}）。"),
        ),
    };
    Some(TurnEndNotice {
        label,
        text,
        // `stop_reason` 恒存在：三类都要能让前端插值出 `{{reason}}`/做诊断，
        // 缺字段会让 other 文案退化成无原文的通用提示（这正是要避免的）。
        detail: serde_json::json!({ "stop_reason": wire }),
    })
}

/// 落库（刷新/切设备/弱网后 hydrate 仍可见——这正修 P0-2）+ 广播给在线连接。
///
/// 结构上与 reaper 的 `persist_and_broadcast` 完全一致（同一载荷形状：
/// system block 裹 label + detail → 写 `chat_messages` → 广播 `system_message` 帧）。
/// DB 写失败只 `warn` 不 abort：turn 结束路径还有 `prompt_done` 帧与前端兜底，
/// 为一条告知消息把整个收尾链路炸掉比丢一条消息更糟（reaper 同款容错）。
///
/// 顺序要求：`mark_prompt_idle()` 必须在调用方**先**执行（D3 注意点）——它已定稿
/// 累积器的 assistant 行，本函数只追加 system 行，`created_at` 因此严格晚于正文行，
/// 前端渲染顺序即「正文 → 失败提示」，不会出现提示跑到正文之前。
async fn persist_and_broadcast_turn_end_notice(
    db: &sqlx::SqlitePool,
    session_id: &str,
    client: &AcpClient,
    notice: &TurnEndNotice,
) {
    let blocks = serde_json::json!([
        { "type": "system", "label": notice.label, "detail": notice.detail }
    ])
    .to_string();
    // 终态告知刻意不带 turn 归属：它是「turn 之后」的失败提示，必须留在消息流
    // 可见位（前端不把它折进过程容器），归块反而会弱化可见性（计划 D2）。
    if let Err(e) = chat_persistence::insert_message(
        db,
        session_id,
        "system",
        &notice.text,
        Some(&blocks),
        None,
    )
    .await
    {
        tracing::warn!(
            session_id = %session_id,
            error = %e,
            "turn-end: failed to persist abnormal-end system message"
        );
    }
    client.notify_system_message(client::SystemNotice {
        label: notice.label.to_string(),
        detail: Some(notice.detail.clone()),
        notice_id: None,
    });
}

/// D1 + D2 + 幂等的**单一切入点**：按 D1 判定终态（协议值 + 本轮可见产出），
/// 非正常/取消/空 turn 则写一条 system 留痕（落库 + 广播）。返回判定结果，
/// 供调用方填 `prompt_done.abnormal`。
///
/// 产出位必须在**定稿之后**读（调用方已 `mark_prompt_idle()`）：累积器的
/// `output_seen` 与 `row_id` 同样活到下一次 `begin_turn`，此刻读到的正是本轮的值。
///
/// 为什么抽成函数：同一判定 + 写库 + 世代去重的序列只应有一处实现（工程准则 7①），
/// 且这样才能在测试里对**同一世代**连调两次来验证「只写一条」——若这段内联在
/// `dispatch_prompt` 里，每次调用都会先 `mark_prompt_active()` 推进世代，测不到
/// 双终结者（reaper prompt-stale 定稿 vs `send_prompt` 返回）的竞态。
async fn notice_turn_end_if_abnormal(
    c: &AcpClient,
    db: &sqlx::SqlitePool,
    session_id: &str,
    stop_reason: &StopReason,
) -> StopEndClass {
    let class = classify_turn_end(stop_reason, c.turn_has_visible_output());
    let Some(notice) = build_turn_end_notice(stop_reason, class) else {
        // Normal（白名单值且本轮确有产出）：不留痕。
        return class;
    };
    // 世代幂等（只写一条）：同一 turn 的收尾可能被并发/重放触发两遍（reaper 的
    // prompt-stale 定稿与 `send_prompt` 返回是两个并存的收尾者，重连重放也可能让
    // 帧序重来）。重复执行会向用户展示两条相同的失败提示，故按世代去重；键取
    // prompt 世代而非 turn 行 id，覆盖「本 turn 未折叠任何帧」（row_id 为 None）。
    //
    // 必须用 `claim_turn_end_notice_for_current_turn` 而不是
    // `claim_turn_end_notice(c.prompt_generation())` 两步：后者先读世代再传给另一个
    // 方法 claim，两步之间不持同一把锁。并发发 prompt 时 `mark_prompt_active` 会推进
    // 世代，先读者可能读到**新**世代并去消耗新世代的留痕权，导致前一轮的留痕被静默
    // 吞掉（正是本计划要修的「turn 静默结束、无任何提示」）。新方法在 `AcpClient`
    // 内部锁内取世代后完成比较 + 赋值，不留这个窗口。
    if !c.claim_turn_end_notice_for_current_turn() {
        return class;
    }
    persist_and_broadcast_turn_end_notice(db, session_id, c, &notice).await;
    class
}

/// 向 agent 发送 prompt 并处理 turn 收尾（广播 prompt_done / prompt_error）。
/// 「连接存活即时发送」与「自动恢复后延迟发送」两条路径复用同一实现。
async fn dispatch_prompt(
    c: Arc<AcpClient>,
    db: sqlx::SqlitePool,
    session_id: String,
    text: String,
    images: Vec<ImageInput>,
    resources: Vec<ResourceInput>,
    files: Vec<FileInput>,
) {
    // 标记 prompt 进行中（活跃度守卫据此判断 agent 在工作中），并开启累积器
    // turn 门控；assistant 回复由累积器实时防抖落库（见 turn_accumulator）。
    // 返回的世代号用于收尾守卫：send_prompt 返回时若世代已被更晚的 prompt 推进
    // （本 turn 在飞行中被 supersede），本任务不得再定稿/广播——终态已由
    // `mark_prompt_active` 的 supersede 路径补发，再定稿会误杀新 turn。
    let generation = c.mark_prompt_active();
    match c.send_prompt(&text, images, resources, files).await {
        Ok(resp) => {
            // 定稿累积器进行中的 turn（世代匹配才动手，见其文档）。false = 本
            // turn 已被顶替、或已被别的终结者（reaper / cancel 兜底）收尾——两种
            // 情况下本任务都不再广播终态帧（重复帧或张冠李戴）。
            if !c.mark_prompt_idle_for_generation(generation) {
                return;
            }
            // D1/D3：协议合法值 ≠ 成功语义。白名单外的终态（refusal / 取消 / 未知值）
            // 必须在聊天流留痕——否则表现为「turn 静默定稿、无任何失败痕迹」；
            // 白名单内但本轮零可见产出的（实测 pi-acp 把 provider 403 折成 end_turn）
            // 同样留痕，见 `classify_turn_end`。
            // 必须先收尾再留痕（D3 注意点）：created_at 因此严格晚于正文行，
            // 前端渲染顺序即「正文 → 失败提示」。
            let class = notice_turn_end_if_abnormal(&c, &db, &session_id, &resp.stop_reason).await;
            // 经 broadcast 通知所有连接（发起连接可能已断开重连）。
            c.notify_turn_event(TurnEvent::Done {
                stop_reason: format!("{:?}", resp.stop_reason),
                // 收尾已定稿本 turn，但 row_id 要到下一次 begin_turn 才清 ——
                // 此处仍能读到本 turn 的行 id，交给前端做 cooked 回写。
                row_id: c.turn_row_id(),
                // 同理，定稿结算出的时长也在此刻读取，随帧下发使耗时立即显示。
                duration: c.turn_timing(),
                // 单一真源：终态判定只在这里做一次，前端读这个字段走 error 语义，
                // 不得自行解析 stop_reason（AGENTS.md 工程准则 7①）。cancelled
                // 不算错误，故为 false（其留痕是上面的 cancelled 文案）；
                // 空 turn 是错误（agent 什么都没交）。
                abnormal: class.is_error_semantics(),
            });
            // agent 侧标题的第二条通道（session/list 反查）在 turn 结束时自动补
            // 一次：opencode / qodercli / pi-acp 从不推 live 通知，只能靠反查。
            // 内部三道门控（已命名 / 已有标题 / 未声明 list 能力）命中即跳过，
            // 不产生 RPC；「用户已命名」的权威判据在 SQL 侧，与这里的竞态无关。
            // best-effort：Done 帧已发出，此后失败只 WARN。
            c.refresh_agent_title(&db, &session_id).await;
        }
        Err(e) => {
            // 同 Ok 分支：世代不匹配（supersede）或已被收尾时不重复报错。
            if !c.mark_prompt_idle_for_generation(generation) {
                return;
            }
            // 连接已被主动释放（reaper 回收 / 手动 release）时，库错误
            // "connection is no longer running" 对用户无意义且误导（看似发送功能
            // 坏了，实为进程已回收）——改为可操作提示：重新发送即自动恢复。
            // 连接仍存活时的 agent 侧错误原样透传。
            let message = if c.is_alive() {
                format!("{}", e)
            } else {
                "会话进程已释放，请重新发送以自动恢复连接".to_string()
            };
            // 错误同样带本 turn 行 id：前端据此回写 live 内存里的 cooked blocks
            // （图片缩略图/占位），刷新后不丢图。定稿后 row_id 仍可读（同 Done）。
            c.notify_turn_event(TurnEvent::Error { message, row_id: c.turn_row_id() });
        }
    }
}

/// 恢复 ACP 会话：spawn agent 子进程、注册 supervisor、挂接持久化与事件转发
/// 链路，并启动历史重放（session/load）。返回新 client 与重放任务句柄——
/// 重放任务负责转发 replay 帧、完成后发送 replay_end 并接管实时帧转发。
///
/// 供手动「恢复会话」（LoadSession 消息）与自动恢复（Prompt 到达时发现进程
/// 已释放 / 连接已死，F 方向）两条路径复用，避免复制粘贴。
/// 失败返回 Err(用户可读错误)。
async fn restore_acp_session(
    state: &AppState,
    db: &sqlx::SqlitePool,
    sid: &str,
    client: &mut Option<Arc<AcpClient>>,
    notify_tx: &tokio::sync::mpsc::Sender<Message>,
) -> Result<(Arc<AcpClient>, tokio::task::JoinHandle<Result<(), String>>), String> {
    let row: Option<(String, String, String)> = sqlx::query_as(
        "SELECT agent_id, acp_session_id, workspace_path FROM sessions WHERE id = ? AND runtime_kind = 'acp'",
    )
    .bind(sid)
    .fetch_optional(db)
    .await
    .ok()
    .flatten();
    let Some((agent_id, acp_sid, ws_path)) = row else {
        return Err("session row not found or not ACP".to_string());
    };
    let Some(agent) = load_agent(db, &agent_id).await else {
        return Err("agent config not found".to_string());
    };

    let cwd = std::path::PathBuf::from(&ws_path);
    let agent_display_name = agent.display_name.clone();
    let new_client =
        AcpClient::spawn_and_load(agent, cwd.clone(), acp_sid.clone(), &state.api_keys)
            .await
            .map_err(|e| format!("failed to spawn agent: {}", e))?;
    let new_client = Arc::new(new_client);

    if !new_client.supports_load_session() {
        new_client.shutdown().await;
        return Err("agent does not support session/load".to_string());
    }

    // 覆盖前先回收可能残留的旧 client，避免旧进程泄漏。用 shutdown（shared ref）
    // 而非 Arc::try_unwrap：同连接的 WS handler 持有旧 client 引用时 try_unwrap
    // 失败，旧进程会残留。
    if let Some(old) = state.acp_supervisor.dispose(sid).await {
        old.shutdown().await;
    }
    state.acp_supervisor.insert(sid.to_string(), new_client.clone()).await;
    // restore 出的新 client 绑定持久化：后续用户 prompt 的 assistant 回复由
    // 累积器实时防抖落库。
    new_client.attach_persistence(db.clone(), sid.to_string());
    // 权限超时配置同样绑定：权限请求到达即唤醒 reaper（「总是」档到达即应答）。
    new_client.attach_perm_timeout(state.acp_perm_timeout.clone());
    new_client.attach_config_prefs(db.clone(), sid.to_string(), agent_id).await;

    let perm_rx = new_client.permission_subscribe();
    spawn_permission_task(sid, perm_rx, notify_tx.clone()).await;
    spawn_permission_resolved_task(
        sid,
        new_client.permission_resolved_subscribe(),
        notify_tx.clone(),
    )
    .await;
    // 新 client 无未决审批：发标记帧让前端清掉旧 client 遗留的陈旧 banner
    // （旧进程已回收，其审批随之失效，但前端可能错过了 resolved 广播）。
    let synced = serde_json::to_string(&AcpServerMessage::PermissionsSynced).unwrap_or_default();
    let _ = notify_tx.send(Message::Text(synced.into())).await;
    let crash_rx = new_client.crash_subscribe();
    spawn_crash_task(sid, crash_rx, notify_tx.clone()).await;
    let system_notice_rx = new_client.system_notice_subscribe();
    spawn_system_notice_task(sid, system_notice_rx, notify_tx.clone()).await;
    let turn_event_rx = new_client.turn_event_subscribe();
    spawn_turn_event_task(sid, turn_event_rx, notify_tx.clone(), new_client.clone()).await;
    let term_rx = new_client.terminal_event_subscribe();
    spawn_terminal_task(sid, term_rx, notify_tx.clone()).await;
    *client = Some(new_client.clone());

    let cap_msg = serde_json::to_string(&AcpServerMessage::Capabilities {
        image: new_client.supports_image(),
        embedded_context: new_client.supports_embedded_context(),
        agent_delete: new_client.supports_delete_session(),
        agent_name: agent_display_name,
    })
    .unwrap_or_default();
    let _ = notify_tx.send(Message::Text(cap_msg.into())).await;

    let replay_msg = serde_json::to_string(&AcpServerMessage::ReplayStart).unwrap_or_default();
    let _ = notify_tx.send(Message::Text(replay_msg.into())).await;

    // 重放转发任务：与 load_session 并发转发重放帧，历史帧数可能远超 broadcast
    // 容量（256），若等 load 返回后再排空，缓冲溢出（Lagged）会静默丢帧（长会话
    // 恢复时曾导致一帧未发）。重放不经累积器落库（无 turn 门控，begin_turn 只由
    // 用户 prompt 触发）。完成后发送 replay_end 并复用 replay_rx 接管实时帧——
    // 避免重新订阅在排空与订阅之间产生丢帧窗口。
    // 任务返回 load 结果：Prompt 自动恢复路径据此决定是否发送（load 失败时不得
    // 向未加载/已死的会话发送，否则命中死连接报 connection is no longer running）。
    let task_client = new_client.clone();
    let tx = notify_tx.clone();
    let replay_sid = acp_sid.clone();
    let replay_cwd = cwd.clone();
    let restore_state = state.clone();
    let restore_sid = sid.to_string();
    let handle = tokio::spawn(async move {
        let mut replay_rx = task_client.session_update_subscribe();
        let load_fut = task_client.load_session(&replay_sid, replay_cwd);
        tokio::pin!(load_fut);
        let result = loop {
            tokio::select! {
                r = &mut load_fut => break r,
                recved = replay_rx.recv() => match recved {
                    Ok(notif) => {
                        // 发送失败说明 WS 已断：继续等 load 结束即可退出。
                        let _ = forward_session_update(&tx, &notif).await;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        tracing::warn!(session_id = %restore_sid, "ACP replay subscriber lagged by {} messages; dropped frames", n);
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        break (&mut load_fut).await;
                    }
                },
            }
        };
        let load_err: Option<String> =
            result.as_ref().err().map(|e| format!("session/load failed: {}", e));
        tracing::info!(session_id = %restore_sid, "ACP replay task: load_session done, ok={}", load_err.is_none());
        // 恢复配置偏好：必须在 load_session 返回后（缓存已填充）、排空缓冲前调用。
        // restore 发出的 ConfigOptionUpdate 广播会进 replay_rx → 前端 staging，
        // ReplayEnd 的 commitReplay 时恢复值覆盖重放默认值，配置栏最终显示用户
        // 上次的设置。
        if load_err.is_none() {
            // 锚定会话模型只在恢复可信时做（超时 / 读库失败时缓存不可信，见 RestoreReport）。
            let restore = task_client.restore_config_prefs().await;
            if restore.allows_pin() {
                // 锚定会话模型：新建时已锚定的会话此处为 no-op；升级前创建的旧会话
                // 没有 model 记录，这里用当前上报值补一次锚定，从此不再随全局默认漂移。
                task_client.pin_current_model(restore.model_invalidated).await;
            }
        }
        tracing::info!(
            session_id = %restore_sid,
            "ACP replay task: restore_config_prefs/pin_current_model done"
        );
        // load_session 返回即 agent 已推完全部历史。排空缓冲余量后经 notify_tx
        // 发 replay_end——notify_tx 为 FIFO，故 replay_end 必在最后一条重放帧之后
        // 到达前端（前端据此即时 sync 即可）。
        loop {
            match replay_rx.try_recv() {
                Ok(notif) => {
                    if !forward_session_update(&tx, &notif).await {
                        break;
                    }
                }
                Err(tokio::sync::broadcast::error::TryRecvError::Lagged(n)) => {
                    // 不中断：后续 try_recv 仍能取到缓冲里保留的帧。
                    tracing::warn!(session_id = %restore_sid, "ACP replay drain lagged by {} messages; dropped frames", n);
                }
                Err(_) => break, // Empty / Closed
            }
        }
        let msg = match &load_err {
            None => serde_json::to_string(&AcpServerMessage::ReplayEnd).unwrap_or_default(),
            Some(e) => serde_json::to_string(&AcpServerMessage::Error {
                code: Some("load_failed"),
                message: e,
            })
            .unwrap_or_default(),
        };
        let _ = tx.send(Message::Text(msg.into())).await;
        tracing::info!(session_id = %restore_sid, "ACP replay task: replay_end sent, moving replay_rx into notify task");
        // 复用 replay_rx 接管实时帧，避免重新订阅在排空与订阅之间产生丢帧窗口。
        spawn_notify_task(&restore_sid, replay_rx, tx.clone()).await;
        tracing::info!(session_id = %restore_sid, "ACP replay task: notify task spawned, replay task finishing");
        match load_err {
            None => Ok(()),
            Some(e) => {
                // load 失败清理：supervisor 中若仍是本 client（未被并发恢复替换），
                // 移除并回收进程，让下次发送/恢复从干净状态重试。否则死 client
                // 滞留：agent 存活但会话未 load 时 is_alive() 仍为 true，后续
                // prompt 会直接发进未加载的会话；agent 已死则命中死连接。
                if let Some(cur) = restore_state.acp_supervisor.get(&restore_sid).await
                    && Arc::ptr_eq(&cur, &task_client)
                {
                    let _ = restore_state.acp_supervisor.dispose(&restore_sid).await;
                    task_client.shutdown().await;
                }
                Err(e)
            }
        }
    });

    Ok((new_client, handle))
}

async fn handle_acp_ws(socket: WebSocket, session_id: String, state: AppState) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (notify_tx, mut notify_rx) = tokio::sync::mpsc::channel::<Message>(64);

    let mut client: Option<Arc<AcpClient>> = match state.acp_supervisor.get(&session_id).await {
        Some(c) => {
            info!("ACP WS connected: session_id={} (supervisor hit)", session_id);
            // subscribe-before-snapshot：先订阅再取快照，消除两者之间的丢帧 gap，
            // 把重叠窗退化为 seq 可解的重复窗（前端按 seq 去重，见 turn_snapshot 帧）。
            let rx = c.session_update_subscribe();
            // turn 生命周期事件也须在快照前订阅：若 turn 在快照与订阅之间结束，旧代码
            // 会发出陈旧的 turn_state{active:true} 且 prompt_done 事件无订阅者而丢失，
            // 前端永久卡在 running 态。订阅先于快照后，重叠窗内至多收到一个幂等的
            // prompt_done（markDone 可重入），不会造成状态错乱。反过来，turn 在快照与
            // 订阅之间**开始**时，TurnEvent::Started 也会被本订阅接到（快照先发
            // active:false、随后 Started 帧纠正，顺序由 notify_tx FIFO 保证：
            // 快照入队在前，broadcast 转发在后）。
            let turn_event_rx = c.turn_event_subscribe();
            // 快照与 turn 帧必须先经 notify_tx 入队，再 spawn_notify_task 转发 live 帧；
            // notify_tx 为 FIFO 单消费者，故快照帧保证先于任何 live 帧到达前端。
            // 先用轻量 active 查询跳过空闲会话的完整快照构造（无需序列化 text/帧窗）。
            let snap = c.is_turn_active().then(|| c.turn_snapshot());
            let active = snap.as_ref().is_some_and(|s| s.active);
            let ts_msg =
                serde_json::to_string(&AcpServerMessage::TurnState { active }).unwrap_or_default();
            let _ = notify_tx.send(Message::Text(ts_msg.into())).await;
            if let Some(snap) = snap
                && snap.active
                && let Some(row_id) = snap.row_id
            {
                let snap_msg = serde_json::to_string(&AcpServerMessage::TurnSnapshot {
                    row_id,
                    text: snap.text,
                    blocks: snap.blocks,
                    seq: snap.seq,
                    complete: snap.complete,
                    omitted_images: (snap.omitted_images > 0).then_some(snap.omitted_images),
                })
                .unwrap_or_default();
                let _ = notify_tx.send(Message::Text(snap_msg.into())).await;
            }
            spawn_notify_task(&session_id, rx, notify_tx.clone()).await;
            let perm_rx = c.permission_subscribe();
            spawn_permission_task(&session_id, perm_rx, notify_tx.clone()).await;
            spawn_permission_resolved_task(
                &session_id,
                c.permission_resolved_subscribe(),
                notify_tx.clone(),
            )
            .await;
            // broadcast 无历史：重放连接前已挂起的审批请求，恢复前端 banner
            // （审批不再超时自动应答，可能跨 WS 重连长期未决）。
            for event in c.pending_permission_events().await {
                let msg = serde_json::to_string(&AcpServerMessage::PermissionRequest {
                    id: &event.id,
                    request: &event.request,
                })
                .unwrap_or_default();
                let _ = notify_tx.send(Message::Text(msg.into())).await;
            }
            // 重放完毕的标记帧：前端清掉不在重放集合里的陈旧 banner（断连窗口
            // 错过 permission_resolved 广播的过期审批）。
            let synced =
                serde_json::to_string(&AcpServerMessage::PermissionsSynced).unwrap_or_default();
            let _ = notify_tx.send(Message::Text(synced.into())).await;
            let crash_rx = c.crash_subscribe();
            spawn_crash_task(&session_id, crash_rx, notify_tx.clone()).await;
            let system_notice_rx = c.system_notice_subscribe();
            spawn_system_notice_task(&session_id, system_notice_rx, notify_tx.clone()).await;
            spawn_turn_event_task(&session_id, turn_event_rx, notify_tx.clone(), c.clone()).await;
            let term_rx = c.terminal_event_subscribe();
            spawn_terminal_task(&session_id, term_rx, notify_tx.clone()).await;
            if let Some(notif) = c.initial_config_notification() {
                let data = serde_json::to_value(&notif).unwrap_or_default();
                let msg =
                    serde_json::to_string(&AcpServerMessage::SessionUpdate { data, seq: None })
                        .unwrap_or_default();
                let _ = notify_tx.send(Message::Text(msg.into())).await;
            }
            if let Some(notif) = c.initial_commands_notification() {
                let data = serde_json::to_value(&notif).unwrap_or_default();
                let msg =
                    serde_json::to_string(&AcpServerMessage::SessionUpdate { data, seq: None })
                        .unwrap_or_default();
                let _ = notify_tx.send(Message::Text(msg.into())).await;
            }
            let agent_name = query_agent_name(&state.db, &session_id).await;
            let msg = serde_json::to_string(&AcpServerMessage::Capabilities {
                image: c.supports_image(),
                embedded_context: c.supports_embedded_context(),
                agent_delete: c.supports_delete_session(),
                agent_name,
            })
            .unwrap_or_default();
            let _ = notify_tx.send(Message::Text(msg.into())).await;
            Some(c)
        }
        None => {
            info!("ACP WS: session_id={} not in supervisor, keeping alive for restore", session_id);
            // 区分「已释放但可恢复」与「会话已删除」：
            // - DB 行仍存在（reaper 回收 / 手动 release / 后端重启）→ 不发送
            //   session_not_found，前端保持 released 态（随后的 process_alive:false
            //   帧驱动）。用户可直接发送消息触发自动恢复（发送即恢复），无需先
            //   手动点「恢复会话」。
            // - DB 行已删除 → 发 session_not_found，前端 markEnded。
            let row_exists: bool =
                sqlx::query_scalar("SELECT COUNT(*) > 0 FROM sessions WHERE id = ?")
                    .bind(&session_id)
                    .fetch_one(&state.db)
                    .await
                    .unwrap_or(true); // 查询失败时保守不标记 ended，避免误伤
            if !row_exists {
                let msg = serde_json::to_string(&AcpServerMessage::Error {
                    code: Some("session_not_found"),
                    message: "ACP session not found",
                })
                .unwrap();
                let _ = ws_tx.send(Message::Text(msg.into())).await;
            }
            None
        }
    };

    // 订阅进程存活事件，向本连接转发对应会话的 process_alive 帧（事件驱动地
    // 替代前端对 acp_process_alive 的轮询）。
    let mut proc_rx = state.acp_supervisor.process_event_subscribe();
    // 连接建立即发一帧初始存活状态，作初始同步（broadcast 无历史，防止错过连接前事件）。
    let _ = notify_tx
        .send(Message::Text(
            serde_json::to_string(&AcpServerMessage::ProcessAlive { alive: client.is_some() })
                .unwrap_or_default()
                .into(),
        ))
        .await;

    let db = state.db.clone();
    let sid = session_id.clone();

    loop {
        tokio::select! {
            msg = ws_rx.next() => {
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        // 管道口径：让 tungstenite 撞上它会直接关连接，先拦下来给可读错误。
                        if text.len() > MAX_PROMPT_FRAME_BYTES {
                            let msg = serde_json::to_string(&AcpServerMessage::Error {
                                code: Some("message_too_large"),
                                message: &format!(
                                    "message too large ({:.1} MiB); the WebSocket pipe holds {:.1} MiB",
                                    mib(text.len()),
                                    mib(MAX_PROMPT_FRAME_BYTES),
                                ),
                            })
                            .unwrap_or_default();
                            let _ = ws_tx.send(Message::Text(msg.into())).await;
                            continue;
                        }

                        match serde_json::from_str::<AcpClientMessage>(&text) {
                            Ok(AcpClientMessage::Prompt { text: prompt_text, images, files }) => {
                                // 带附件时把结构化 blocks 一并落库（text + image + file），
                                // 刷新后 hydrate 能还原缩略图/文件 chip；纯文本保持 NULL 现状。
                                let blocks_json = if images.is_empty() && files.is_empty() {
                                    None
                                } else {
                                    let mut arr = Vec::new();
                                    if !prompt_text.is_empty() {
                                        arr.push(serde_json::json!({
                                            "type": "text", "text": prompt_text,
                                        }));
                                    }
                                    for img in &images {
                                        // 只落缩略图：历史气泡的显示尺寸是 240×200，存原图会让
                                        // 分页预算和首屏为一张图付出上百倍体积（一页只翻得出
                                        // 一条消息）。无缩略图时回退原图（直连 WS 的客户端）。
                                        let (data, mime_type) = match &img.thumb {
                                            Some(t) => (t.data.as_str(), t.mime_type.as_str()),
                                            None => (img.data.as_str(), img.mime_type.as_str()),
                                        };
                                        arr.push(serde_json::json!({
                                            "type": "image",
                                            "mimeType": mime_type,
                                            "data": data,
                                        }));
                                    }
                                    for f in &files {
                                        // 文件只落元数据（名/mime/大小）：内容可达成百 MiB，
                                        // 历史气泡只需文件名 chip 定位「当时发了什么」。
                                        arr.push(serde_json::json!({
                                            "type": "file",
                                            "name": f.name,
                                            "mimeType": f.mime_type,
                                            "size": f.size,
                                        }));
                                    }
                                    serde_json::to_string(&arr).ok()
                                };
                                let _ = chat_persistence::insert_message(
                                    &db, &sid, "user", &prompt_text, blocks_json.as_deref(), None,
                                ).await;

                                // 解析 @path 文件引用（失败静默跳过，不阻塞发送）
                                let resources = resolve_at_references(&db, &sid, &prompt_text).await;

                                // 确保存在可用 client：进程已被释放（reaper 回收 / 手动
                                // release / 后端重启）或连接已死（崩溃）时，自动恢复进程
                                // 后再发送——用户无需手动点「恢复会话」，「发送」本身即恢复。
                                // replay_handle 仅在本次走自动恢复时存在；若连接本就可活，
                                // 直接即时发送。
                                let (live, replay_handle) =
                                    match client.as_ref().and_then(|c| c.is_alive().then(|| c.clone())) {
                                        Some(c) => (c, None),
                                        None => match restore_acp_session(
                                            &state, &db, &sid, &mut client, &notify_tx,
                                        )
                                        .await
                                        {
                                            Ok((c, handle)) => (c, Some(handle)),
                                            Err(e) => {
                                                let msg = serde_json::to_string(
                                                    &AcpServerMessage::Error {
                                                        code: Some("session_released"),
                                                        message: &e,
                                                    },
                                                )
                                                .unwrap_or_default();
                                                let _ = ws_tx.send(Message::Text(msg.into())).await;
                                                continue;
                                            }
                                        },
                                    };

                                if !images.is_empty() && !live.supports_image() {
                                    let msg = serde_json::to_string(&AcpServerMessage::PromptError {
                                        message: "agent does not support image input",
                                        row_id: None,
                                    }).unwrap_or_default();
                                    let _ = ws_tx.send(Message::Text(msg.into())).await;
                                    continue;
                                }

                                // 文件附件需 embeddedContext 能力（§8 多实现兼容：
                                // 未声明时前端已置灰入口，这里兜底拒绝直连 WS 的请求）。
                                if !files.is_empty() && !live.supports_embedded_context() {
                                    let msg = serde_json::to_string(&AcpServerMessage::PromptError {
                                        message: "agent does not support file attachments (embedded context)",
                                        row_id: None,
                                    }).unwrap_or_default();
                                    let _ = ws_tx.send(Message::Text(msg.into())).await;
                                    continue;
                                }

                                if let Some(handle) = replay_handle {
                                    // 自动恢复路径：历史重放尚未完成。等重放结束
                                    // （agent 就绪、前端对账完成）再发送 prompt，避免
                                    // 与 replay 帧交错。发起连接已在等待（前端 sending
                                    // 已置位），prompt_done 到达前前端不会重发。
                                    // load 失败时不得发送：replay 任务已发 load_failed
                                    // error 帧并清理了死 client，重发即可重试恢复。
                                    let c = live;
                                    let tx = notify_tx.clone();
                                    // db/sid 在此克隆进 spawn 的 closure：留痕写入需要
                                    // 它们，而两者都是廉价句柄/字符串（SqlitePool 是
                                    // Arc 句柄），不必把整个 AppState 捕获进来。
                                    let db = db.clone();
                                    let sid = sid.clone();
                                    tokio::spawn(async move {
                                        match handle.await {
                                            Ok(Ok(())) => {
                                                dispatch_prompt(
                                                    c,
                                                    db,
                                                    sid,
                                                    prompt_text,
                                                    images,
                                                    resources,
                                                    files,
                                                )
                                                .await;
                                            }
                                            Ok(Err(_)) => {} // load_failed 帧已由 replay 任务发送
                                            Err(e) => {
                                                let err_msg = format!("replay task failed: {}", e);
                                                let msg = serde_json::to_string(
                                                    &AcpServerMessage::Error {
                                                        code: Some("load_failed"),
                                                        message: &err_msg,
                                                    },
                                                )
                                                .unwrap_or_default();
                                                let _ = tx.send(Message::Text(msg.into())).await;
                                            }
                                        }
                                    });
                                } else {
                                    // 连接本就可活：即时发送。db/sid 移进 spawned
                                    // task（此处不再使用），避免克隆。
                                    tokio::spawn(dispatch_prompt(
                                        live,
                                        db.clone(),
                                        sid.clone(),
                                        prompt_text,
                                        images,
                                        resources,
                                        files,
                                    ));
                                }
                            }
                            Ok(AcpClientMessage::Cancel) => {
                                if let Some(ref c) = client {
                                    // 不立即 mark_prompt_idle：合作的 agent 会让 send_prompt
                                    // 以 Cancelled 返回并走正常定稿路径，取消后补发的尾部帧
                                    // 得以落库；无视 cancel 的实现由兜底定时器强制收尾。
                                    c.spawn_cancel_turn_fallback();
                                    if let Err(e) = c.cancel() {
                                        let err_msg = format!("取消 agent 失败: {}", e);
                                        let msg = serde_json::to_string(&AcpServerMessage::Error {
                                            code: Some("cancel_failed"),
                                            message: &err_msg,
                                        })
                                        .unwrap_or_default();
                                        let _ = notify_tx.send(Message::Text(msg.into())).await;
                                    }
                                }
                            }
                            Ok(AcpClientMessage::LoadSession) => {
                                // 手动恢复会话：与 Prompt 的自动恢复共用 restore_acp_session
                                // （spawn agent + supervisor 注册 + 历史重放转发）。
                                if let Err(e) = restore_acp_session(
                                    &state, &db, &sid, &mut client, &notify_tx,
                                )
                                .await
                                {
                                    let msg = serde_json::to_string(&AcpServerMessage::Error {
                                        code: None,
                                        message: &e,
                                    })
                                    .unwrap_or_default();
                                    let _ = ws_tx.send(Message::Text(msg.into())).await;
                                }
                            }
                            Ok(AcpClientMessage::PermissionResponse { id, option_id }) => {
                                // resolve 成功时 resolved 广播已覆盖所有连接；失败（审批
                                // 已被其他连接应答 / cancel / 会话已释放）时向本连接回发
                                // permission_resolved，让陈旧 banner 收敛清除而非静默无响应。
                                let resolved = match client {
                                    Some(ref c) => c.resolve_permission(&id, &option_id).await,
                                    None => false,
                                };
                                if !resolved {
                                    let msg = serde_json::to_string(
                                        &AcpServerMessage::PermissionResolved { id: &id },
                                    )
                                    .unwrap_or_default();
                                    let _ = notify_tx.send(Message::Text(msg.into())).await;
                                }
                            }
                            Ok(AcpClientMessage::SetConfigOption { config_id, value }) => {
                                if let Some(ref c) = client
                                    && let Err(e) = c.set_config_option(&config_id, &value).await {
                                        let err_msg = format!("配置项 {} 设置失败: {}", config_id, e);
                                        let msg = serde_json::to_string(&AcpServerMessage::Error {
                                            code: Some("config_option_failed"),
                                            message: &err_msg,
                                        })
                                        .unwrap_or_default();
                                        let _ = notify_tx.send(Message::Text(msg.into())).await;
                                    }
                            }
                            Ok(AcpClientMessage::Ping) => {
                                // 心跳回包。写失败即对端已消失，与其它帧同一处置
                                // （break 由外层 ws_rx 关闭自然收尾）。
                                let msg = serde_json::to_string(&AcpServerMessage::Pong)
                                    .unwrap_or_default();
                                if ws_tx.send(Message::Text(msg.into())).await.is_err() {
                                    break;
                                }
                            }
                            Err(e) => {
                                let err_msg = format!("invalid message: {}", e);
                                let msg = serde_json::to_string(&AcpServerMessage::Error {
                                    code: None,
                                    message: &err_msg,
                                })
                                .unwrap_or_default();
                                if ws_tx.send(Message::Text(msg.into())).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    // 非文本、非 Close 的帧（如二进制帧）：当前协议不支持，记录以便发现
                    // 客户端/代理私自扩展或版本漂移，但不阻断连接。
                    other => {
                        tracing::warn!(
                            session_id = %session_id,
                            ?other,
                            "received unsupported websocket frame (non-text/non-close); ignoring"
                        );
                    }
                }
            }
            msg = notify_rx.recv() => {
                match msg {
                    Some(ws_msg) => {
                        if ws_tx.send(ws_msg).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                }
            }
            msg = proc_rx.recv() => {
                match msg {
                    Ok(evt) if evt.session_id == session_id => {
                        let frame = serde_json::to_string(&AcpServerMessage::ProcessAlive {
                            alive: evt.alive,
                        })
                        .unwrap_or_default();
                        if notify_tx.send(Message::Text(frame.into())).await.is_err() {
                            break;
                        }
                    }
                    // Lagged / Closed：订阅落后于发布端或通道已关闭，记录（但不阻断连接）。
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        tracing::warn!(
                            session_id = %session_id,
                            skipped = n,
                            "process-alive channel lagged; process events may be stale"
                        );
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        tracing::debug!(session_id = %session_id, "process-alive channel closed");
                    }
                    // 其他 Ok 事件（非本会话）直接忽略。
                    Ok(_) => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        AcpClientMessage, AcpServerMessage, SYSTEM_LABEL_TURN_FAILED_CANCELLED,
        SYSTEM_LABEL_TURN_FAILED_EMPTY, SYSTEM_LABEL_TURN_FAILED_OTHER,
        SYSTEM_LABEL_TURN_FAILED_REFUSAL, StopEndClass, build_turn_end_notice,
        classify_stop_reason, classify_turn_end, extract_at_paths, stop_reason_wire,
    };
    // 判定口径钉在协议类型上（v1 schema），不构造 wire 字符串。
    use crate::acp::turn_accumulator::{TurnStats, TurnTiming};
    use agent_client_protocol::schema::v1::StopReason;

    // ── 心跳帧（ping / pong）线格式 ─────────────────────────────────

    #[test]
    fn ping_frame_deserializes() {
        let msg: AcpClientMessage = serde_json::from_str(r#"{"type":"ping"}"#).unwrap();
        assert!(matches!(msg, AcpClientMessage::Ping));
    }

    #[test]
    fn pong_frame_serializes_with_type_tag() {
        // 前端按 `frame.type === 'pong'` 派发，tag 名是唯一契约。
        let json = serde_json::to_string(&AcpServerMessage::Pong).unwrap();
        assert_eq!(json, r#"{"type":"pong"}"#);
    }

    // ── turn 生命周期帧（turn_state / prompt_done）线格式 ─────────────

    #[test]
    fn turn_state_frame_serializes_with_type_tag_and_active() {
        // 前端按 `frame.type === 'turn_state'` 派发、读 `frame.active` 判定
        // sending/计时，两者都是唯一契约（TurnEvent::Started → active:true）。
        let json = serde_json::to_string(&AcpServerMessage::TurnState { active: true }).unwrap();
        assert_eq!(json, r#"{"type":"turn_state","active":true}"#);
        let json = serde_json::to_string(&AcpServerMessage::TurnState { active: false }).unwrap();
        assert_eq!(json, r#"{"type":"turn_state","active":false}"#);
    }

    #[test]
    fn turn_stats_frame_serializes_and_omits_absent_readings() {
        // 前端按 `frame.type === 'turn_stats'` 派发、读 work_ms/tool_ms/tps 直接显示。
        // 无值段必须整字段省略（与 duration 的 skip_serializing_if 同约定），前端按
        // 「字段缺省 = 无读数」处理，而不是读 0/null 三态。
        let json = serde_json::to_string(&AcpServerMessage::TurnStats {
            work_ms: 12_000,
            tool_ms: Some(3_000),
            tps: Some(42.5),
            ttft_ms: Some(850),
        })
        .unwrap();
        assert_eq!(
            json,
            r#"{"type":"turn_stats","work_ms":12000,"tool_ms":3000,"tps":42.5,"ttft_ms":850}"#
        );

        let json = serde_json::to_string(&AcpServerMessage::TurnStats {
            work_ms: 500,
            tool_ms: None,
            tps: None,
            ttft_ms: None,
        })
        .unwrap();
        assert_eq!(json, r#"{"type":"turn_stats","work_ms":500}"#);

        // 无活跃 turn（None）→ 不发帧：空闲连接按秒 tick 只是空查，零流量。
        assert!(super::turn_stats_frame(None).is_none());
        assert!(
            super::turn_stats_frame(Some(TurnStats {
                work_ms: 1_000,
                tool_ms: None,
                tps: None,
                ttft_ms: Some(120),
            }))
            .is_some()
        );
    }

    #[test]
    fn prompt_done_duration_carries_tool_and_rate_estimates() {
        // prompt_done 的 `duration` 就是 TurnTiming 的 serde 输出：工具耗时、速率、
        // TTFT 与定稿时刻（`finished_at`）随定稿帧当场下发（前端不必等刷新 hydrate），
        // 字段缺省 = 该 turn 无该读数。
        let timing = TurnTiming {
            work_ms: 5_000,
            wait_ms: 200,
            tool_ms: Some(1_100),
            tps: Some(38.2),
            ttft_ms: Some(850),
            finished_at: "2026-10-16T08:00:00+00:00".into(),
            row_id: Some("row-a".into()),
        };
        let json = serde_json::to_string(&AcpServerMessage::PromptDone {
            stop_reason: "end_turn",
            row_id: Some("row-a"),
            duration: Some(&timing),
            abnormal: false,
        })
        .unwrap();
        assert_eq!(
            json,
            r#"{"type":"prompt_done","stop_reason":"end_turn","row_id":"row-a","duration":{"work_ms":5000,"wait_ms":200,"tool_ms":1100,"tps":38.2,"ttft_ms":850,"finished_at":"2026-10-16T08:00:00+00:00"}}"#
        );

        let bare = TurnTiming {
            work_ms: 10,
            wait_ms: 0,
            tool_ms: None,
            tps: None,
            ttft_ms: None,
            finished_at: "2026-10-16T08:00:00+00:00".into(),
            row_id: None,
        };
        let json = serde_json::to_string(&AcpServerMessage::PromptDone {
            stop_reason: "end_turn",
            row_id: None,
            duration: Some(&bare),
            abnormal: false,
        })
        .unwrap();
        assert_eq!(
            json,
            r#"{"type":"prompt_done","stop_reason":"end_turn","duration":{"work_ms":10,"wait_ms":0,"finished_at":"2026-10-16T08:00:00+00:00"}}"#
        );
    }

    #[test]
    fn prompt_error_carries_optional_row_id() {
        let with_row = serde_json::to_string(&AcpServerMessage::PromptError {
            message: "boom",
            row_id: Some("row-err"),
        })
        .unwrap();
        assert_eq!(with_row, r#"{"type":"prompt_error","message":"boom","row_id":"row-err"}"#);

        let without_row =
            serde_json::to_string(&AcpServerMessage::PromptError { message: "boom", row_id: None })
                .unwrap();
        assert_eq!(without_row, r#"{"type":"prompt_error","message":"boom"}"#);
    }

    #[test]
    fn turn_snapshot_omits_complete_when_false_and_serializes_true() {
        let complete = serde_json::to_string(&AcpServerMessage::TurnSnapshot {
            row_id: "row-1".into(),
            text: "hi".into(),
            blocks: "{\"v\":1,\"frames\":[]}".into(),
            seq: 7,
            complete: true,
            omitted_images: Some(2),
        })
        .unwrap();
        assert_eq!(
            complete,
            r#"{"type":"turn_snapshot","row_id":"row-1","text":"hi","blocks":"{\"v\":1,\"frames\":[]}","seq":7,"complete":true,"omitted_images":2}"#
        );

        let incomplete = serde_json::to_string(&AcpServerMessage::TurnSnapshot {
            row_id: "row-1".into(),
            text: "hi".into(),
            blocks: "{\"v\":1,\"frames\":[]}".into(),
            seq: 7,
            complete: false,
            omitted_images: None,
        })
        .unwrap();
        assert!(!incomplete.contains("complete"), "false 省略以保持旧前端兼容: {incomplete}");
        assert!(!incomplete.contains("omitted_images"), "0 省略: {incomplete}");
    }

    // ── AcpClientMessage::Prompt 反序列化（§8 向后兼容） ──────────────

    #[test]
    fn prompt_frame_without_files_deserializes_empty_files() {
        // 旧前端帧不带 images/files 字段：两者都应缺省为空，不报错。
        let msg: AcpClientMessage =
            serde_json::from_str(r#"{"type":"prompt","text":"hi"}"#).unwrap();
        let AcpClientMessage::Prompt { text, images, files } = msg else {
            panic!("expected prompt");
        };
        assert_eq!(text, "hi");
        assert!(images.is_empty());
        assert!(files.is_empty());
    }

    #[test]
    fn prompt_frame_with_files_parses_metadata() {
        let raw = r#"{"type":"prompt","text":"see","files":[{"name":"a.pdf","mime_type":"application/pdf","size":12,"data":"AAA"}]}"#;
        let msg: AcpClientMessage = serde_json::from_str(raw).unwrap();
        let AcpClientMessage::Prompt { files, .. } = msg else {
            panic!("expected prompt");
        };
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].name, "a.pdf");
        assert_eq!(files[0].mime_type, "application/pdf");
        assert_eq!(files[0].size, 12);
        assert_eq!(files[0].data, "AAA");
    }

    #[test]
    fn prompt_frame_file_size_and_data_default_gracefully() {
        // size 可选（直连 WS 的客户端可能不带）；空文件 payload 允许为空串。
        let raw = r#"{"type":"prompt","text":"","files":[{"name":"a.bin","mime_type":"application/octet-stream","data":""}]}"#;
        let msg: AcpClientMessage = serde_json::from_str(raw).unwrap();
        let AcpClientMessage::Prompt { files, .. } = msg else {
            panic!("expected prompt");
        };
        assert_eq!(files[0].size, 0);
        assert_eq!(files[0].data, "");
    }

    #[test]
    fn extracts_basic_paths() {
        assert_eq!(
            extract_at_paths("看看 @src/main.rs 和 @README.md 的内容"),
            vec!["src/main.rs", "README.md"]
        );
    }

    #[test]
    fn extracts_at_start_and_after_newline() {
        assert_eq!(extract_at_paths("@a.txt first"), vec!["a.txt"]);
        assert_eq!(extract_at_paths("line1\n@b.txt"), vec!["b.txt"]);
    }

    #[test]
    fn dedupes_preserving_order() {
        assert_eq!(extract_at_paths("@a.rs @b.rs @a.rs"), vec!["a.rs", "b.rs"]);
    }

    #[test]
    fn caps_at_max_references() {
        let text = (1..=10).map(|i| format!("@f{}.rs", i)).collect::<Vec<_>>().join(" ");
        assert_eq!(extract_at_paths(&text).len(), super::MAX_AT_REFERENCES);
    }

    #[test]
    fn ignores_email_like_tokens() {
        assert_eq!(extract_at_paths("联系 user@example.com 谢谢"), Vec::<String>::new());
    }

    #[test]
    fn ignores_bare_at() {
        assert_eq!(extract_at_paths("@ 后面是空格"), Vec::<String>::new());
        assert_eq!(extract_at_paths("no refs here"), Vec::<String>::new());
    }

    // ── D1：stopReason 白名单判定 ────────────────────────────────────────
    //
    // 判定口径见 `classify_stop_reason` 的文档：白名单正常值不留痕，其余（含
    // 未知）按非正常处理。这些用例钉住计划的 D1 决策与风险表（不得把
    // max_tokens 之类当失败 → 否则误报成灾）。

    /// 五个**今天可达**的协议变体在 D1 下的期望分类。
    ///
    /// 注意其中没有「未知值」项：v1 schema 的 `StopReason` 是闭枚举，unknown/
    /// `_` 前缀值在反序列化阶段就失败（走 `TurnEvent::Error`），到不了判定
    /// 函数。`_ =>` 兜底臂的覆盖面说明见 `classify_stop_reason` 的文档注释。
    #[test]
    fn stop_reason_whitelist_classification() {
        // 白名单「正常值」→ Normal（不留痕、不算错）。
        for r in [StopReason::EndTurn, StopReason::MaxTokens, StopReason::MaxTurnRequests] {
            assert_eq!(classify_stop_reason(&r), StopEndClass::Normal, "{r:?} 应判为正常");
        }
        // cancelled → 单独类目（留痕但不算错误）。
        assert_eq!(classify_stop_reason(&StopReason::Cancelled), StopEndClass::Cancelled);
        // refusal → 非正常（error 语义）。本次事故的现场形态。
        assert_eq!(classify_stop_reason(&StopReason::Refusal), StopEndClass::Abnormal);
    }

    /// `_` 兜底臂今天不可达（闭枚举，未知值在反序列化即失败），故无法对本 crate
    /// 版本构造一个未知变体来做真假测。这里只把不可达的原因钉成可读文档，
    /// 并断言「当前 schema 下 wire 形态就是五个 snake_case 值」这一前提没变 ——
    /// 若哪天 crate 升级到带 `Other(String)` 的 schema，本断言转为红就是提醒
    /// 补兜底臂测试的信号。
    #[test]
    fn unknown_variant_is_unreachable_today_documented() {
        let wires: Vec<String> = [
            StopReason::EndTurn,
            StopReason::MaxTokens,
            StopReason::MaxTurnRequests,
            StopReason::Refusal,
            StopReason::Cancelled,
        ]
        .iter()
        .map(stop_reason_wire)
        .collect();
        assert_eq!(wires, ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"]);
    }

    /// wire 形态 = 协议原文（snake_case），与 `prompt_done.stop_reason` 的 Debug
    /// 形态（`EndTurn` / `MaxTokens`…）刻意不同源：detail 面向人读，stop_reason
    /// 面向既有前端 cancel 判定（不得改其格式）。
    #[test]
    fn stop_reason_wire_uses_protocol_snake_case() {
        assert_eq!(stop_reason_wire(&StopReason::EndTurn), "end_turn");
        assert_eq!(stop_reason_wire(&StopReason::MaxTokens), "max_tokens");
        assert_eq!(stop_reason_wire(&StopReason::Refusal), "refusal");
        assert_eq!(stop_reason_wire(&StopReason::Cancelled), "cancelled");
        // 不是 Debug 形态（前端既有 cancel 判定依赖 Debug 串）。
        assert_ne!(stop_reason_wire(&StopReason::EndTurn), "EndTurn");
    }

    // ── D2：留痕文案（label / text / detail 三要素） ─────────────────────

    /// 三个非正常/取消类目都要产出文案，且 `detail.stop_reason` 恒存在 ——
    /// 否则前端无法插值 `{{reason}}`（计划风险表：未知 stopReason 无 i18n key）。
    #[test]
    fn turn_end_notice_carries_i18n_key_text_and_wire_detail() {
        let cases = [
            (StopReason::Refusal, StopEndClass::Abnormal, SYSTEM_LABEL_TURN_FAILED_REFUSAL),
            (StopReason::Cancelled, StopEndClass::Cancelled, SYSTEM_LABEL_TURN_FAILED_CANCELLED),
        ];
        for (reason, class, label) in cases {
            let notice = build_turn_end_notice(&reason, class).expect("非正常/取消必须留痕");
            assert_eq!(notice.label, label);
            assert!(!notice.text.is_empty(), "text 是中文兜底，不能空");
            assert_eq!(notice.detail["stop_reason"], stop_reason_wire(&reason));
            // text 与 detail 一致提到协议原文：用户不查日志即可判断这一轮怎么结束的。
            assert!(notice.text.contains(stop_reason_wire(&reason).as_str()), "{}", notice.text);
        }
    }

    /// `Normal` 不留痕：正常结束（end_turn / token 上限之类）写 system 消息就是噪音，
    /// 计划风险表把「判定口径过宽导致噪音」列为要缓解的风险。
    #[test]
    fn normal_stop_reason_writes_no_notice() {
        for r in [StopReason::EndTurn, StopReason::MaxTokens, StopReason::MaxTurnRequests] {
            assert!(
                build_turn_end_notice(&r, StopEndClass::Normal).is_none(),
                "{r:?} 是白名单正常值，不得留痕"
            );
        }
    }

    /// cancelled 的文案与 refusal 区分开：取消是用户主动行为，不是错误。
    #[test]
    fn cancelled_notice_is_not_the_refusal_copy() {
        let cancelled =
            build_turn_end_notice(&StopReason::Cancelled, StopEndClass::Cancelled).unwrap();
        let refusal = build_turn_end_notice(&StopReason::Refusal, StopEndClass::Abnormal).unwrap();
        assert_ne!(cancelled.label, refusal.label);
        assert_ne!(cancelled.text, refusal.text);
        assert!(cancelled.text.contains("取消"), "{}", cancelled.text);
        assert!(refusal.text.contains("拒绝"), "{}", refusal.text);
    }

    /// i18n key 是与前端 agent 共用的常量契约，逐字钉住：改一个字符前端就命中不了
    /// 翻译、回退到把 key 原样显示给用户。
    #[test]
    fn turn_failed_i18n_keys_are_the_agreed_literals() {
        assert_eq!(SYSTEM_LABEL_TURN_FAILED_REFUSAL, "system.turnFailed.refusal");
        assert_eq!(SYSTEM_LABEL_TURN_FAILED_CANCELLED, "system.turnFailed.cancelled");
        assert_eq!(SYSTEM_LABEL_TURN_FAILED_OTHER, "system.turnFailed.other");
        assert_eq!(SYSTEM_LABEL_TURN_FAILED_EMPTY, "system.turnFailed.empty");
    }

    /// `Other` 分支（`Abnormal` 且非 `Refusal`）今天不可构造，故**不造假测**：
    /// 本测试只把「不可达」这一事实钉成可读文档，并断言文案构造器对
    /// `(Abnormal, Refusal)` 的组合走 refusal 文案、`(Cancelled, _)` 走取消文案 ——
    /// 也就是说 other 文案只能由未来 crate 升级引入的新变体触发。
    ///
    /// 若未来 schema 加上 `Other(String)` 变体，这里应改为真实构造该变体并断言
    /// 走 `SYSTEM_LABEL_TURN_FAILED_OTHER` + `{{reason}}` 插值出原文。
    #[test]
    fn other_notice_branch_is_unreachable_today_documented() {
        // 只有 refusal 这一种 Abnormal 今天可达。
        let refusal = build_turn_end_notice(&StopReason::Refusal, StopEndClass::Abnormal).unwrap();
        assert_eq!(refusal.label, SYSTEM_LABEL_TURN_FAILED_REFUSAL);
        // cancelled 不因 class 参数被误判成 Abnormal 文案。
        let cancelled =
            build_turn_end_notice(&StopReason::Cancelled, StopEndClass::Cancelled).unwrap();
        assert_eq!(cancelled.label, SYSTEM_LABEL_TURN_FAILED_CANCELLED);
        // 两个 Abnormal 文案 key 不同（other ≠ refusal），保证新变体落到的是另一条文案。
        assert_ne!(SYSTEM_LABEL_TURN_FAILED_OTHER, SYSTEM_LABEL_TURN_FAILED_REFUSAL);
    }

    // ── `prompt_done.abnormal` 前端契约 ─────────────────────────────────

    /// `abnormal` 的序列化形态是前端契约：`true` 时字段出现，`false` 时**整个字段
    /// 省略**（`skip_serializing_if`）——前端按 `frame.abnormal === true` 判定，
    /// 缺失即正常，旧前端不做任何改动即可兼容。
    #[test]
    fn prompt_done_frame_omits_abnormal_when_false() {
        let ok = serde_json::to_string(&AcpServerMessage::PromptDone {
            stop_reason: "EndTurn",
            row_id: None,
            duration: None,
            abnormal: false,
        })
        .unwrap();
        assert!(!ok.contains("abnormal"), "false 必须省略字段，得到: {ok}");

        let bad = serde_json::to_string(&AcpServerMessage::PromptDone {
            stop_reason: "Refusal",
            row_id: None,
            duration: None,
            abnormal: true,
        })
        .unwrap();
        assert!(bad.contains("\"abnormal\":true"), "true 必须显式下发，得到: {bad}");
        // stop_reason 仍是既有 Debug 形态（勿改其格式：前端 cancel 判定读它）。
        assert!(bad.contains("\"stop_reason\":\"Refusal\""), "得到: {bad}");
    }

    /// 类目 → `abnormal` 位的映射是前端 error 语义的唯一输入：`Abnormal` / `Empty`
    /// ⇒ true，`Cancelled` 与 `Normal` ⇒ false（cancelled 是用户主动行为，不算错误）。
    ///
    /// 复述 `dispatch_prompt` 里的 `abnormal: class.is_error_semantics()` ——
    /// 该式只出现一次，这里是它的护栏：把 true 放宽到 cancelled 会让前端把正常的
    /// 用户取消也标成错误态（红字 + attention error）。
    #[test]
    fn only_abnormal_class_maps_to_frame_abnormal() {
        for (class, expected) in [
            (StopEndClass::Normal, false),
            (StopEndClass::Cancelled, false),
            (StopEndClass::Abnormal, true),
            (StopEndClass::Empty, true),
        ] {
            assert_eq!(class.is_error_semantics(), expected, "{class:?} 的映射不符");
        }
    }

    // ── 空 turn（协议说正常、实际零产出）判定 ────────────────────────────

    /// 收窄只发生在白名单值上：`refusal` 有它自己的准确文案，`cancelled` 是用户按的，
    /// 两者都不得因为「本轮没输出」被改判成空 turn（改判会把已有信息换成通用文案）。
    #[test]
    fn classify_turn_end_narrows_only_the_normal_class() {
        for r in [StopReason::EndTurn, StopReason::MaxTokens, StopReason::MaxTurnRequests] {
            assert_eq!(
                classify_turn_end(&r, true),
                StopEndClass::Normal,
                "{r:?} + 有产出 = 正常（误判成空 turn 就是计划风险表的噪音）"
            );
            assert_eq!(
                classify_turn_end(&r, false),
                StopEndClass::Empty,
                "{r:?} + 零产出 = 空 turn"
            );
        }
        for (r, has_output) in [
            (StopReason::Refusal, true),
            (StopReason::Refusal, false),
            (StopReason::Cancelled, true),
            (StopReason::Cancelled, false),
        ] {
            let expected = classify_stop_reason(&r);
            assert_eq!(
                classify_turn_end(&r, has_output),
                expected,
                "{r:?}（产出={has_output}）应维持协议值类目 {expected:?}，不被空判定改写"
            );
        }
    }

    /// 空 turn 有独立文案与 i18n key：与 refusal（「拒绝继续」）、cancelled（「已取消」）
    /// 都不同，且 text 里带上协议原文 —— 用户据此知道是「什么都没给」而不是「被拒」。
    #[test]
    fn empty_turn_notice_has_its_own_copy_and_wire_reason() {
        let empty = build_turn_end_notice(&StopReason::EndTurn, StopEndClass::Empty)
            .expect("空 turn 必须留痕");
        assert_eq!(empty.label, SYSTEM_LABEL_TURN_FAILED_EMPTY);
        assert!(empty.text.contains("没有任何输出"), "{}", empty.text);
        assert!(empty.text.contains("end_turn"), "text 须带协议原文，得到: {}", empty.text);
        assert_eq!(empty.detail["stop_reason"], "end_turn");
        let refusal = build_turn_end_notice(&StopReason::Refusal, StopEndClass::Abnormal).unwrap();
        let cancelled =
            build_turn_end_notice(&StopReason::Cancelled, StopEndClass::Cancelled).unwrap();
        assert_ne!(empty.label, refusal.label);
        assert_ne!(empty.label, cancelled.label);
        assert_ne!(empty.text, refusal.text);
    }
}

// ── D2 留痕的 DB 级行为（正常不留痕 / 只写一条 / 行内容与顺序） ──────────
//
// 这些用例需要真实的 `AcpClient`（广播 + 世代守卫都在它身上），故驱动真实 fake
// agent 子进程；沿 `acp::fake_agent_tests` 的先例，只在 Linux 上跑（依赖
// `/bin/sh` 脚本 + wrapper pid 自报）。`spawn_test_lock` 与本 crate 其他 agent
// spawn 用例互斥，避免 /proc diff 互相污染。
#[cfg(all(test, target_os = "linux"))]
mod notice_tests {
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::Duration;

    use agent_client_protocol::schema::v1::StopReason;
    use sqlx::sqlite::SqlitePoolOptions;

    use super::{
        SYSTEM_LABEL_TURN_FAILED_EMPTY, SYSTEM_LABEL_TURN_FAILED_REFUSAL, StopEndClass, TurnEvent,
        build_turn_end_notice, dispatch_prompt, notice_turn_end_if_abnormal, stop_reason_wire,
    };
    use crate::acp::agent_proc::spawn_test_lock_async;
    use crate::acp::chat_persistence::{insert_message, list_messages_page};
    use crate::acp::client::AcpClient;
    use crate::models::agent::{Agent, AgentEnvVar};

    /// fake agent 只活一次握手 + 常驻：留痕测试不需要它真跑 turn，只需要一个
    /// 活的 `AcpClient`（广播通道 + 世代计数器），prompt 一个都不发。
    const SESSION: &str = "s-notice";
    const AGENT_ID: &str = "a-notice";

    /// `drive_dispatch_prompt` 等 turn 结束帧的上限。本地 fake agent 的一次往返是
    /// 毫秒级，10s 只用于把「帧根本没发」的回归转成失败而不是挂死（AGENTS.md：
    /// 坏输入不得让 CI 挂死）。
    const DISPATCH_EVENT_TIMEOUT: Duration = Duration::from_secs(10);

    const FAKE_AGENT_SCRIPT: &str = r#"#!/bin/sh
# test-only fake ACP agent：只响应 initialize + session/new 后常驻（stdin 保持
# 打开，`while read` 阻塞），让测试拿到一个活的 AcpClient 即可终止。
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":"\([0-9a-f-][0-9a-f-]*\)".*/\1/p')
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"promptCapabilities":{}}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":"\([0-9a-f-][0-9a-f-]*\)".*/\1/p')
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"notice-session"}}\n' "$id"
      ;;
  esac
done
exit 0
"#;

    /// **驱动 `dispatch_prompt` 本体**用的 fake agent 脚本。
    ///
    /// 与上面的 [`FAKE_AGENT_SCRIPT`] 只差 `session/prompt` 这一段：先推帧，再回一个
    /// 真实的 `stopReason`。没有它，`dispatch_prompt` 的 `Ok(resp)` 分支
    /// （`mark_prompt_idle_for_generation` → 留痕 → `notify_turn_event`）在测试里**零覆盖** ——
    /// 既有 5 个留痕用例全都直接调 `notice_turn_end_if_abnormal`，把这条链路
    /// 整个绕开了（把留痕调用换成 `classify_stop_reason(...)`、或把 `abnormal`
    /// 写死 `false`，全量测试仍 537 全绿 —— 这正是本次评审的 Blocker）。
    ///
    /// `STOP_REASON` 经 env 注入（`@STOP_REASON@` 占位），让同一份脚本同时驱动
    /// 「refusal → 留痕」与「end_turn → 不留痕」两个对照，不必复制两份脚本。
    ///
    /// `@PUSH@` 决定 prompt 前推的是哪一类帧，这是**空 turn 判定的对照组**：
    /// - `prose`：一条 `agent_message_chunk`（正常 turn 的形态）→ 有可见产出。
    /// - `bookkeeping`：`session_info_update` + `usage_update` —— 照抄正式库会话
    ///   `Pi ACP_1009-1438` 的 `blocks` 内容（pi-acp 把 provider 403 折成 `end_turn`
    ///   后剩下的就是这两帧），开得出消息行、却一帧可见产出都没有。
    ///
    /// 响应必须回抄请求 id：crate 的 `RequestId` 是 UUID 字符串，错配即挂死。
    ///
    /// 为什么本地新建而不是改 `acp::fake_agent_tests` 的共享脚本：那份脚本按
    /// `FAKE_MODE` 分支、**没有任何 `session/prompt` 的成功响应路径**，且被 P2-3
    /// 回归（spawn 超时不得泄漏进程）与 D2 进程组测试依赖；往共享脚本加行为有
    /// 破坏其他用例的风险，收益却只是少一份 test-only 常量。
    ///
    /// 脚本另有两处为 **turn 结束后的 agent 标题反查**
    /// （`AcpClient::refresh_agent_title`）服务：initialize 声明
    /// `sessionCapabilities.list`，并应答 `session/list`。后者把「问过一次」记入
    /// `$FAKE_EVENTS_FILE`——门控（已命名 / 已有标题）必须**连 RPC 都不发**，
    /// 没有这个日志就只能断言「没写库」，测不到「没去问」。
    const DISPATCH_FAKE_AGENT_SCRIPT: &str = r#"#!/bin/sh
# test-only fake ACP agent：对 session/prompt 按 PUSH 模式推帧后，
# 回注 env 指定的 stopReason；并应答 session/list（标题反查通道）。
log_event() { [ -n "$FAKE_EVENTS_FILE" ] && printf '%s\n' "$1" >> "$FAKE_EVENTS_FILE"; }
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":"\([0-9a-f-][0-9a-f-]*\)".*/\1/p')
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"promptCapabilities":{},"sessionCapabilities":{"list":{}}}}}\n' "$id"
      ;;
    *'"method":"session/new"'*)
      id=$(printf '%s' "$line" | sed -n 's/.*"id":"\([0-9a-f-][0-9a-f-]*\)".*/\1/p')
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"dispatch-session"}}\n' "$id"
      ;;
    *'"method":"session/list"'*)
      # turn 结束后的标题反查（opencode / qodercli / pi-acp 的唯一标题来源）。
      # 只回一页、无 nextCursor：反查只关心「本会话那条」，不需要翻页。
      log_event "list"
      id=$(printf '%s' "$line" | sed -n 's/.*"id":"\([0-9a-f-][0-9a-f-]*\)".*/\1/p')
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessions":[{"sessionId":"dispatch-session","cwd":"/tmp","title":"反查得到的标题"}]}}\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      # notification 没有 id 字段（JSON-RPC 通知），不回抄。
      if [ "@PUSH@" = "prose" ]; then
        # 推正文：让累积器在本 turn 内真的开一行（row_id 有值、定稿会写库），
        # 这样才能测到「真有一次 agent 回复且它被定稿落库」，而不是只测一个空
        # turn 的收尾。
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"dispatch-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"正文一句话"}}}}\n'
      elif [ "@PUSH@" = "prose_error" ]; then
        # 先推一条可见正文（开行）再回 JSON-RPC 错误：覆盖 dispatch_prompt 的
        # Err 分支携带 row_id 的路径。等测试写 ack 文件确认通知已被宿主折叠后
        # 才回错误（确定性同步，不靠 sleep）；上限 100×0.05s 防测试失败时挂死。
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"dispatch-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"部分正文"}}}}\n'
        n=0
        while [ ! -f "$FAKE_ACK_FILE" ] && [ "$n" -lt 100 ]; do
          n=$((n + 1))
          sleep 0.05
        done
      elif [ "@PUSH@" = "bookkeeping" ]; then
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"dispatch-session","update":{"sessionUpdate":"session_info_update","_meta":{"piAcp":{"queueDepth":0,"running":true}}}}}\n'
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"dispatch-session","update":{"sessionUpdate":"usage_update","used":21692,"size":512000}}}\n'
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"dispatch-session","update":{"sessionUpdate":"session_info_update","_meta":{"piAcp":{"queueDepth":0,"running":false}}}}}\n'
      fi
      id=$(printf '%s' "$line" | sed -n 's/.*"id":"\([0-9a-f-][0-9a-f-]*\)".*/\1/p')
      if [ "@PUSH@" = "prose_error" ]; then
        printf '{"jsonrpc":"2.0","id":"%s","error":{"code":-32603,"message":"prompt failed"}}\n' "$id"
      else
        printf '{"jsonrpc":"2.0","id":"%s","result":{"stopReason":"@STOP_REASON@"}}\n' "$id"
      fi
      ;;
  esac
done
exit 0
"#;

    fn unique_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "omniterm-turn-end-notice-{tag}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("create test dir");
        dir
    }

    fn write_fake_agent(dir: &Path) -> PathBuf {
        let script = dir.join("fake-agent.sh");
        std::fs::write(&script, FAKE_AGENT_SCRIPT).expect("write fake agent script");
        script
    }

    fn agent_for(script: &Path) -> Agent {
        Agent {
            id: AGENT_ID.into(),
            display_name: "Fake Notice Agent".into(),
            command: "/bin/sh".into(),
            args: vec![script.to_string_lossy().to_string()],
            env: vec![AgentEnvVar { key: "PATH".into(), value: "/usr/bin:/bin".into() }],
            npm_package: None,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    /// 内存 sqlite + 全量迁移 + 父行（agents → projects → sessions，FK 依赖）。
    /// 与 `chat_persistence::tests::fresh_db` / `config_prefs::tests::test_pool`
    /// 同构；`max_connections(1)` 保证同一内存库不被多连接拆成两个库。
    async fn fresh_db() -> sqlx::SqlitePool {
        let db = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .expect("in-memory sqlite pool");
        sqlx::migrate!("./migrations").run(&db).await.expect("run migrations");
        let now = chrono::Utc::now().to_rfc3339();
        sqlx::query(
            "INSERT INTO agents (id, display_name, command, args, env, created_at, updated_at) \
             VALUES (?, 'Fake', '/bin/sh', '[]', '[]', ?, ?)",
        )
        .bind(AGENT_ID)
        .bind(&now)
        .bind(&now)
        .execute(&db)
        .await
        .expect("seed agent");
        sqlx::query(
            "INSERT INTO projects (id, name, path, created_at) VALUES ('p-n', 'p', '/tmp', ?)",
        )
        .bind(&now)
        .execute(&db)
        .await
        .expect("seed project");
        sqlx::query(
            "INSERT INTO sessions (id, project_id, workspace_path, created_at, runtime_kind, agent_id) \
             VALUES (?, 'p-n', '/tmp', ?, 'acp', ?)",
        )
        .bind(SESSION)
        .bind(&now)
        .bind(AGENT_ID)
        .execute(&db)
        .await
        .expect("seed session");
        db
    }

    /// 会话的 (role, text, blocks) 行，按 `created_at` 升序（= 聊天流顺序）。
    async fn rows(db: &sqlx::SqlitePool) -> Vec<(String, String, Option<String>)> {
        let page = list_messages_page(db, SESSION, None, 100, usize::MAX)
            .await
            .expect("read back messages");
        page.rows.iter().map(|r| (r.role.clone(), r.text.clone(), r.blocks.clone())).collect()
    }

    async fn system_count(db: &sqlx::SqlitePool) -> usize {
        rows(db).await.iter().filter(|(role, _, _)| role == "system").count()
    }

    /// 起一个活的 fake client 并把持久化挂上（attach_persistence 是真实会话注册点
    /// 才调的，这里只为拿一个可广播、可计世代的 client）。
    async fn live_client(dir: &Path) -> AcpClient {
        let script = write_fake_agent(dir);
        let workspace = dir.join("ws");
        std::fs::create_dir_all(&workspace).expect("create workspace");
        tokio::time::timeout(
            Duration::from_secs(15),
            AcpClient::spawn_and_connect(agent_for(&script), workspace, &HashMap::new()),
        )
        .await
        .expect("spawn 超时：fake agent 未响应握手")
        .expect("spawn_and_connect 失败")
    }

    /// 起一个**会应答 `session/prompt`** 的 fake client（`Arc` 包裹：`dispatch_prompt`
    /// 的签名要它，与两个生产调用点一致），并把持久化挂上。
    ///
    /// 与 [`live_client`] 的差别就是脚本：drive 测试要驱动 `dispatch_prompt` 本体
    /// （它内部真的发 `send_prompt`），agent 必须回一个 `stopReason`，否则
    /// `dispatch_prompt` 会永远挂在 `send_prompt` 上。`stop_reason` 以协议 wire
    /// 形态（snake_case）经 env 注入，由脚本内插进响应。
    ///
    /// 为什么 `db` 由调用方传进来：`dispatch_prompt` 只把 pool 当写入目标，与
    /// client 完全解耦；测试侧需要同一个 pool 既喂给它、又用来断言 DB，所以由
    /// 测试先 `fresh_db()` 建好再传入（`fresh_db` 的 `max_connections(1)` 保证
    /// 同一进程内看到的是同一个内存库）。
    ///
    /// `attach_persistence` 必须调（真实注册点同款，见 `api/sessions.rs`）：
    /// `mark_prompt_idle` 的定稿（正文行 + 会话累计账）经它送达 writer 循环，
    /// 不挂就与真实链路的时序不符 —— 本 turn 的 assistant 行将根本不存在，
    /// 测到的是一个空 turn 的收尾。
    /// fake agent 在 `session/prompt` 前推的帧形态（见
    /// [`DISPATCH_FAKE_AGENT_SCRIPT`] 的 `@PUSH@` 说明）。
    #[derive(Copy, Clone)]
    enum Pushed {
        /// 一条正文 chunk：正常 turn 的形态。
        Prose,
        /// 只有 `session_info_update` + `usage_update`：实测空气泡形态。
        Bookkeeping,
        /// 推一条正文后回 JSON-RPC 错误：驱动 dispatch_prompt 的 Err 分支。
        ProseError,
    }

    impl Pushed {
        fn as_str(self) -> &'static str {
            match self {
                Self::Prose => "prose",
                Self::Bookkeeping => "bookkeeping",
                Self::ProseError => "prose_error",
            }
        }
    }

    async fn dispatch_client(
        dir: &Path,
        stop_reason: &str,
        pushed: Pushed,
        db: sqlx::SqlitePool,
    ) -> Arc<AcpClient> {
        let script = dir.join("dispatch-agent.sh");
        std::fs::write(
            &script,
            DISPATCH_FAKE_AGENT_SCRIPT
                .replace("@STOP_REASON@", stop_reason)
                .replace("@PUSH@", pushed.as_str()),
        )
        .expect("write dispatch fake agent script");
        let workspace = dir.join("ws");
        std::fs::create_dir_all(&workspace).expect("create workspace");
        // 脚本用 sed 解析请求 id，PATH 必须覆盖它（找不到 sed 即静默不回响应）。
        // FAKE_EVENTS_FILE 让脚本把「收到过 session/list」落盘，测试据此断言
        // 标题反查的门控是「没去问」而不只是「没写库」。
        let events = dir.join("dispatch-events.log");
        let env = vec![
            AgentEnvVar { key: "STOP_REASON".into(), value: stop_reason.to_string() },
            AgentEnvVar { key: "PATH".into(), value: "/usr/bin:/bin".into() },
            AgentEnvVar {
                key: "FAKE_EVENTS_FILE".into(),
                value: events.to_string_lossy().to_string(),
            },
            AgentEnvVar {
                key: "FAKE_ACK_FILE".into(),
                value: dir.join("dispatch-ack").to_string_lossy().to_string(),
            },
        ];
        let agent = Agent {
            id: AGENT_ID.into(),
            display_name: "Fake Dispatch Agent".into(),
            command: "/bin/sh".into(),
            args: vec![script.to_string_lossy().to_string()],
            env,
            npm_package: None,
            created_at: String::new(),
            updated_at: String::new(),
        };
        let client = tokio::time::timeout(
            Duration::from_secs(15),
            AcpClient::spawn_and_connect(agent, workspace, &HashMap::new()),
        )
        .await
        .expect("spawn 超时：fake agent 未响应握手")
        .expect("spawn_and_connect 失败");
        client.attach_persistence(db, SESSION.to_string());
        Arc::new(client)
    }

    /// 驱动一次真实的 `dispatch_prompt`，返回它广播出去的 turn 结束事件。
    ///
    /// 参数形状照抄两个生产调用点（「连接本就可活：即时发送」与「自动恢复后延迟
    /// 发送」）：`Arc<AcpClient>` + pool + session_id + 四个 prompt 载荷。这里
    /// 只发纯文本，images / resources / files 传空 —— 本测试关注的是 turn 收尾
    /// 链路，不是附件。
    ///
    /// 返回 `Err` 而不是 panic：让调用方能对「正常收尾」与「根本没发帧」给不同
    /// 的失败信息（后者是链路断了，必须让人看出是没广播而不是断言写错）。
    async fn drive_dispatch_prompt(
        client: &Arc<AcpClient>,
        db: &sqlx::SqlitePool,
        text: &str,
    ) -> Result<TurnEvent, String> {
        let mut rx = client.turn_event_subscribe();
        // 必须先订阅再驱动：broadcast 不补历史，晚一步订阅就是永久收不到。
        dispatch_prompt(
            Arc::clone(client),
            db.clone(),
            SESSION.to_string(),
            text.to_string(),
            vec![],
            vec![],
            vec![],
        )
        .await;
        // dispatch_prompt 开头的 mark_prompt_active 会先广播 TurnEvent::Started
        // （turn 开始），结束事件排在其后——跳过开始事件取终态。
        loop {
            // 留一个短超时兜住「帧根本没发」这种回归，避免测试挂死而不是失败。
            // 10s 远大于本地 fake agent 的一次往返（毫秒级），只用于防死等。
            match tokio::time::timeout(DISPATCH_EVENT_TIMEOUT, rx.recv()).await {
                Ok(Ok(TurnEvent::Started)) => continue,
                Ok(Ok(event)) => return Ok(event),
                Ok(Err(e)) => return Err(format!("turn_event 广播接收失败: {e}")),
                Err(_) => {
                    return Err(format!(
                        "dispatch_prompt 未在 {DISPATCH_EVENT_TIMEOUT:?} 内广播 turn 结束事件"
                    ));
                }
            }
        }
    }

    // ── turn 生命周期： Started 广播 与 supersede 补发终态 ──────────────
    //
    // 现场（2026-10-11 用户报告）：oh-my-pi 的 `/compact` 不回结束信号，用户直接发
    // 下一条 → 旧气泡在所有前端永远停留在 streaming / 计时中。两条防线：
    // 1) 每个 prompt 开始即广播 `TurnEvent::Started`（→ `turn_state{active:true}`），
    //    多标签页与非发起页据此显示计时/思考指示，也是迟到帧收敛判定的真值；
    // 2) 新 prompt 顶掉未终结的旧 turn 时补发合成终态 `Done{Superseded}`，
    //    否则再无任何帧能收尾那条气泡（send_prompt 返回已被世代守卫拦下）。

    /// supersede 的事件序列：`Started(旧) → Done{Superseded}(旧) → Started(新)`，
    /// 且 Superseded 帧带出被顶掉 turn 的结算时长（前端据此当场停表）。
    #[tokio::test]
    async fn new_prompt_supersedes_unfinalized_turn_with_synthetic_done() {
        let _guard = spawn_test_lock_async().await;
        let dir = unique_dir("supersede");
        let client = live_client(&dir).await;
        let mut rx = client.turn_event_subscribe();

        // turn1 开始后 agent 不回结束信号（模拟 /compact 挂住），用户直接发下一条。
        let generation1 = client.mark_prompt_active();
        assert_eq!(client.prompt_generation(), generation1, "首个 prompt 后世代应为 1");
        let generation2 = client.mark_prompt_active();
        assert_ne!(generation1, generation2, "新 prompt 必须推进世代");

        match rx.recv().await.expect("应收到 turn1 的 Started") {
            TurnEvent::Started => {}
            other => panic!("首个事件必须是 Started，得到 {other:?}"),
        }
        match rx.recv().await.expect("应收到 supersede 终态帧") {
            TurnEvent::Done { stop_reason, row_id, duration, abnormal } => {
                assert_eq!(stop_reason, "Superseded");
                assert!(row_id.is_none(), "本 turn 未折叠任何帧 → 无行 id");
                let t = duration.expect("supersede 定稿必须结算时长（气泡当场停表）");
                assert_eq!(t.wait_ms, 0, "无审批等待");
                assert!(t.row_id.is_none());
                assert!(!abnormal, "supersede 是合成原因，不是错误语义");
            }
            other => panic!("第二个事件必须是 Done{{Superseded}}，得到 {other:?}"),
        }
        match rx.recv().await.expect("应收到 turn2 的 Started") {
            TurnEvent::Started => {}
            other => panic!("第三个事件必须是 Started，得到 {other:?}"),
        }

        client.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 世代守卫（原子版）：陈旧终结者——已被顶替的 prompt 任务返回、或 cancel
    /// 兜底超时——不得定稿**新** turn。否则新 turn 的帧从此 fold 不进、DB 里没有
    /// 行（定稿时 row_id 为空），前端看得到流式内容却静默丢持久化。用
    /// `turn_snapshot().active` 观测累积器门控是否被误关。
    #[tokio::test]
    async fn stale_generation_cannot_finalize_the_new_turn() {
        let _guard = spawn_test_lock_async().await;
        let dir = unique_dir("stale-generation");
        let client = live_client(&dir).await;

        let generation1 = client.mark_prompt_active();
        let generation2 = client.mark_prompt_active(); // supersede turn1

        assert!(
            !client.mark_prompt_idle_for_generation(generation1),
            "陈旧世代必须被守卫拦下（返回 false）"
        );
        assert!(client.turn_snapshot().active, "新 turn 的累积器门控不得被陈旧终结者关掉");

        assert!(client.mark_prompt_idle_for_generation(generation2), "当前世代应赢得定稿");
        assert!(!client.turn_snapshot().active);
        assert!(!client.mark_prompt_idle_for_generation(generation2), "已定稿后重复收尾应为无操作");

        client.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 白名单值 + 本轮零可见产出 = `Empty`（不再是 `Normal`），并留一条痕。
    ///
    /// 用的是 `live_client`：它的 fake agent 握手后一帧不推，累积器 `output_seen`
    /// 恒为假 —— 正是空 turn 的判定输入。三个白名单值打在同一个世代上，顺带验证
    /// 留痕按世代去重（reaper prompt-stale 定稿与 `send_prompt` 返回两个终结者
    /// 竞态时只能落一条）。
    ///
    /// **「正常结束不留痕」的防线不在这里**（本用例的 turn 本来就不正常），由真实
    /// 链路的 `dispatch_prompt_end_turn_writes_no_notice_and_not_abnormal`（推正文）守。
    #[tokio::test]
    async fn whitelist_stop_reason_without_output_gets_one_empty_notice() {
        let _guard = spawn_test_lock_async().await;
        let db = fresh_db().await;
        let dir = unique_dir("silent-normal");
        let client = live_client(&dir).await;
        client.mark_prompt_active();
        for reason in [StopReason::EndTurn, StopReason::MaxTokens, StopReason::MaxTurnRequests] {
            let class = notice_turn_end_if_abnormal(&client, &db, SESSION, &reason).await;
            assert_eq!(class, StopEndClass::Empty, "{reason:?} + 零产出应判为 Empty");
        }
        assert_eq!(system_count(&db).await, 1, "同一世代的重复判定必须去重（只写一条）");
        let rows = rows(&db).await;
        assert_eq!(rows[0].0, "system", "留痕走 system 行（D2 载体）");
        assert!(rows[0].1.contains("没有任何输出"), "文案须说明「什么都没产出」: {}", rows[0].1);
        client.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `refusal` 写且**只写一条**：对同一世代连调两次（模拟 reaper prompt-stale
    /// 定稿与 `send_prompt` 返回两个终结者都走到这里），DB 里必须仍只有一行。
    #[tokio::test]
    async fn refusal_writes_exactly_one_row_even_when_repeated_for_same_turn() {
        let _guard = spawn_test_lock_async().await;
        let db = fresh_db().await;
        let dir = unique_dir("refusal");
        let client = live_client(&dir).await;

        // 用户 prompt → 世代递增（一次 prompt = 一个世代，守卫键即它）。
        client.mark_prompt_active();
        let generation = client.prompt_generation();
        assert_eq!(generation, 1, "首个 prompt 后世代应为 1（构造时为 0）");

        let class = notice_turn_end_if_abnormal(&client, &db, SESSION, &StopReason::Refusal).await;
        assert_eq!(class, StopEndClass::Abnormal, "refusal 必须是 error 语义");
        assert_eq!(system_count(&db).await, 1, "refusal 必须留一条痕");

        // 第二轮：同一世代重放（不 mark_prompt_active，世代不变）→ 必须被守卫拦下。
        notice_turn_end_if_abnormal(&client, &db, SESSION, &StopReason::Refusal).await;
        notice_turn_end_if_abnormal(&client, &db, SESSION, &StopReason::Refusal).await;
        assert_eq!(system_count(&db).await, 1, "重复定稿不得重复写（只写一条）");

        client.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `cancelled` 写一条，且是**取消文案**而非拒绝文案（单独文案是 D1 的分支之一）。
    #[tokio::test]
    async fn cancelled_writes_one_row_with_the_cancelled_copy() {
        let _guard = spawn_test_lock_async().await;
        let db = fresh_db().await;
        let dir = unique_dir("cancelled");
        let client = live_client(&dir).await;
        client.mark_prompt_active();

        let class =
            notice_turn_end_if_abnormal(&client, &db, SESSION, &StopReason::Cancelled).await;
        assert_eq!(class, StopEndClass::Cancelled, "cancelled 是单独类目");

        let rows = rows(&db).await;
        assert_eq!(rows.len(), 1, "只写一条");
        let (role, text, _blocks) = &rows[0];
        assert_eq!(role, "system", "必须是 role='system' 行（D2 载体）");
        assert!(text.contains("取消"), "取消文案，得到: {text}");
        let notice =
            build_turn_end_notice(&StopReason::Cancelled, StopEndClass::Cancelled).unwrap();
        assert_eq!(text, &notice.text, "落库 text 与文案构造器一致");

        client.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 落库那行的三要素：`role='system'` + i18n label 在 `blocks` + 协议原文在
    /// `detail.stop_reason`。这三者是前端 Phase 2 与 hydrate（P0-2：离线后仍可见）
    /// 的读取契约，缺一个前端就渲染不出可读文案。
    ///
    /// 顺带验顺序：正文行（这里用 user 行建模「`mark_prompt_idle()` 已先定稿的
    /// assistant 行」，因为定稿与留痕之间只隔着同步的 DB 写）必须先于 system 行 ——
    /// 否则前端会把失败提示渲染到正文之前（计划风险表第 2 条 + D3 注意点）。
    #[tokio::test]
    async fn persisted_row_carries_role_label_and_stop_reason_detail() {
        let _guard = spawn_test_lock_async().await;
        let db = fresh_db().await;
        let dir = unique_dir("rowshape");
        let client = live_client(&dir).await;
        client.mark_prompt_active();

        // 正文行先落（真实路径上它由 mark_prompt_idle() 的定稿写入，发生在本调用之前）。
        insert_message(&db, SESSION, "user", "帮我做件事", None, None)
            .await
            .expect("seed user row");

        notice_turn_end_if_abnormal(&client, &db, SESSION, &StopReason::Refusal).await;

        let rows = rows(&db).await;
        assert_eq!(rows.len(), 2, "正文行 + 一条 system 留痕");
        assert_eq!(rows[0].0, "user", "正文行在前");
        assert_eq!(rows[1].0, "system", "失败提示在后（不得渲染到正文之前）");

        let (role, text, blocks) = &rows[1];
        assert_eq!(role, "system");
        assert!(text.contains("拒绝"), "refusal 文案，得到: {text}");
        let blocks = blocks.as_deref().expect("system 行必须带 blocks");
        let parsed: serde_json::Value = serde_json::from_str(blocks).expect("blocks 是 JSON 数组");
        let block = &parsed[0];
        assert_eq!(block["type"], "system", "前端按 type='system' 分发渲染");
        assert_eq!(block["label"], "system.turnFailed.refusal", "i18n key 必须在 blocks 里");
        assert_eq!(
            block["detail"]["stop_reason"], "refusal",
            "detail 带协议原文（{{reason}} 插值）"
        );
        assert_eq!(
            text,
            &build_turn_end_notice(&StopReason::Refusal, StopEndClass::Abnormal).unwrap().text
        );

        client.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 世代是滚动的：下一个 prompt 会重新赢得留痕权（否则第二个失败 turn 的提示
    /// 会被第一个 turn 的守卫永久吞掉）。
    #[tokio::test]
    async fn next_generation_gets_its_own_notice() {
        let _guard = spawn_test_lock_async().await;
        let db = fresh_db().await;
        let dir = unique_dir("generation");
        let client = live_client(&dir).await;

        client.mark_prompt_active();
        notice_turn_end_if_abnormal(&client, &db, SESSION, &StopReason::Refusal).await;
        assert_eq!(system_count(&db).await, 1);

        // 新 prompt = 新世代，守卫不该把这一轮的失败提示吞掉。
        client.mark_prompt_active();
        assert_eq!(client.prompt_generation(), 2, "世代应递增");
        notice_turn_end_if_abnormal(&client, &db, SESSION, &StopReason::Refusal).await;
        assert_eq!(system_count(&db).await, 2, "第二个失败 turn 必须也有提示");

        client.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 断言 refusal 留痕行的三要素，复用同一组判断（避免在两处复制 JSON 解析）。
    fn assert_refusal_notice_row(role: &str, text: &str, blocks: Option<&str>) {
        assert_eq!(role, "system", "必须是 role='system' 行（D2 载体）");
        assert!(text.contains("拒绝"), "refusal 文案，得到: {text}");
        let blocks = blocks.expect("system 行必须带 blocks");
        let parsed: serde_json::Value = serde_json::from_str(blocks).expect("blocks 是 JSON 数组");
        let block = &parsed[0];
        assert_eq!(block["type"], "system", "前端按 type='system' 分发渲染");
        assert_eq!(
            block["label"], SYSTEM_LABEL_TURN_FAILED_REFUSAL,
            "i18n key 必须在 blocks 里（前端命中才翻译，未命中原样显示）"
        );
        assert_eq!(
            block["detail"]["stop_reason"], "refusal",
            "detail 带协议原文（{{reason}} 插值）"
        );
        // text 与文案构造器同源：改文案只应改一处（AGENTS.md 工程准则 7①）。
        assert_eq!(
            text,
            &build_turn_end_notice(&StopReason::Refusal, StopEndClass::Abnormal)
                .expect("refusal 必须留痕")
                .text
        );
    }

    // ── 真链路：驱动 dispatch_prompt 本体（评审 Blocker 的防线） ────────────
    //
    // 上面 5 个用例全都**直接调** `notice_turn_end_if_abnormal`，绕开了
    // `dispatch_prompt`。变异测试证明那条链路零覆盖：把留痕调用换成
    // `classify_stop_reason(...)`（不落库、不广播）、或把
    // `abnormal: class == StopEndClass::Abnormal` 写成 `abnormal: false`，
    // `cargo test --workspace` 仍 537 全绿。
    //
    // 下面两例从真实入口驱动（`mark_prompt_active` → `send_prompt` →
    // `mark_prompt_idle_for_generation` → 留痕 → `notify_turn_event`），把两个变异
    // 都钉成红色：
    // - `dispatch_prompt_*` 的 system 行断言 → 击穿「留痕调用被删/被换成 classify」；
    // - `TurnEvent::Done` 的 `abnormal: true` 断言 → 击穿「abnormal 写死 false」。
    //
    // 注意 `only_abnormal_class_maps_to_frame_abnormal` 自称护栏却只是
    // `assert_eq!(class == StopEndClass::Abnormal, expected)` 的重述 —— 它重述
    // 的是**表达式本身**，与 `dispatch_prompt` 里那处填写无关，故不起护栏作用。
    // 真正的护栏必须走完「stopReason 从 agent 回来」到「前端字段下发」的全链路。

    /// refusal 走真实 `dispatch_prompt`：落且只落一条 system 行（label / detail /
    /// 文案都对），且 `prompt_done` 帧带 `abnormal: true`。
    ///
    /// 这是本 Blocker 的主防线：两个变异（删留痕 / 写死 abnormal）都会让它转红。
    ///
    /// **不断言行序的原因（诚实记录）**：`dispatch_prompt` 的注释声称「先
    /// `mark_prompt_idle` 再留痕 ⇒ `created_at` 严格晚于正文行」，但在**真实链路**
    /// 上这个不变量并不成立 —— 正文行由 `turn_accumulator` 的后台 writer 经防抖
    /// 写入，而留痕在 `dispatch_prompt` 的前台 await 里写，两者是竞态：实测 20 次
    /// 全部是 system 行**先**落（早约 90µs），因为 `EndTurn` 命令要把 writer 从
    /// 250ms 防抖等待里唤醒。既有 `persisted_row_carries_role_label_and_stop_reason_detail`
    /// 之所以能断言顺序，是因为它自己 `insert_message` 播下的 user 行确实是同步先写的。
    /// 故本测试只按 role 筛行，不断言两行的相对顺序（那会把「顺序碰巧如此」钉成
    /// 不变成量，是个 flaky 断言）。D3 的「正文 → 失败提示」渲染顺序依赖前端按
    /// 消息类型分列，不依赖这两行的 `created_at` 先后。
    #[tokio::test]
    async fn dispatch_prompt_refusal_persists_notice_and_marks_abnormal() {
        let _guard = spawn_test_lock_async().await;
        let db = fresh_db().await;
        let dir = unique_dir("dispatch-refusal");
        let client = dispatch_client(
            &dir,
            &stop_reason_wire(&StopReason::Refusal),
            Pushed::Prose,
            db.clone(),
        )
        .await;

        let event = drive_dispatch_prompt(&client, &db, "帮我做件事")
            .await
            .expect("dispatch_prompt 必须广播 turn 结束事件");

        // 断言 2：turn_end_tx 收到的 Done 帧带 abnormal: true（前端 error 语义的
        // 唯一输入）。写成 abnormal: false 时本断言即红。
        match event {
            TurnEvent::Done { stop_reason, abnormal, .. } => {
                // stop_reason 仍是既有 Debug 形态（前端 cancel 判定读它，勿改格式）。
                assert_eq!(stop_reason, "Refusal", "stop_reason 用 Debug 形态下发");
                assert!(abnormal, "refusal 是 Abnormal，prompt_done.abnormal 必须为 true");
            }
            other => panic!("refusal 必须走 Done 帧，得到: {other:?}"),
        }

        // 断言 1：DB 里有且仅有一条 system 行，三要素正确（留痕被删或被换成
        // 只判不写的 `classify_stop_reason` 时，system_count 断言即红）。
        let all = rows(&db).await;
        let notice: Vec<_> = all.iter().filter(|(role, _, _)| role == "system").collect();
        assert_eq!(notice.len(), 1, "refusal 必须只留一条痕，得到 {} 行: {all:?}", all.len());
        assert_refusal_notice_row(&notice[0].0, &notice[0].1, notice[0].2.as_deref());
        assert_eq!(system_count(&db).await, 1, "system 行必须恰好一条");

        client.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 对照：`end_turn` **且有正文** 走真实 `dispatch_prompt` 时不写 system 行，
    /// 且 `abnormal` 为 false。
    ///
    /// 这是判定口径过宽（把正常结束也当失败 = 噪音）在**真实链路**上的防线。
    /// 既有 `normal_stop_reasons_write_no_system_row` 只覆盖了直接调
    /// `notice_turn_end_if_abnormal` 的形状，漏掉了 `dispatch_prompt` 里
    /// 「Normal 时恰好什么都不做」这一分支本身。
    ///
    /// `Pushed::Prose` 是本测试的前提条件而不是装饰：可见产出为假时同一份
    /// `end_turn` 会走 `Empty` 分支留痕（见下方 bookkeeping 对照用例），
    /// 那条路径反过来由 `system_count == 0` 断言守住 —— 正文帧没在 `session/prompt`
    /// 响应之前折叠进累积器的话，本测试会红（不是静默通过）。
    #[tokio::test]
    async fn dispatch_prompt_end_turn_writes_no_notice_and_not_abnormal() {
        let _guard = spawn_test_lock_async().await;
        let db = fresh_db().await;
        let dir = unique_dir("dispatch-end-turn");
        let client = dispatch_client(
            &dir,
            &stop_reason_wire(&StopReason::EndTurn),
            Pushed::Prose,
            db.clone(),
        )
        .await;

        let event = drive_dispatch_prompt(&client, &db, "帮我做件事")
            .await
            .expect("dispatch_prompt 必须广播 turn 结束事件");

        match event {
            TurnEvent::Done { stop_reason, abnormal, .. } => {
                assert_eq!(stop_reason, "EndTurn");
                assert!(!abnormal, "end_turn 是白名单正常值，不得标成错误");
            }
            other => panic!("end_turn 必须走 Done 帧，得到: {other:?}"),
        }
        assert_eq!(system_count(&db).await, 0, "正常结束不得留 system 行（噪音）");

        client.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// **实测事故的回归防线**（正式库会话 `Pi ACP_1009-1438`，2026-10-09）：pi-acp
    /// 把提供方 403（stepfun 要求实名认证，token 消耗 0）折成合法 `end_turn`，一轮里
    /// 只有 `session_info_update` + `usage_update` —— 消息行开得出来（UI 上就是一个
    /// 空气泡），可见产出却为零，改动前聊天流里没有任何提示。
    ///
    /// 与上面的正文对照唯一差别就是 `Pushed::Bookkeeping`，两例合起来把「判定必须
    /// 同时看协议值与本轮产出」钉住：只改回 `classify_stop_reason`（不看产出）本例红，
    /// 把产出判定放宽成「一律留痕」则正文对照红。
    #[tokio::test]
    async fn dispatch_prompt_silent_end_turn_notices_empty_and_marks_abnormal() {
        let _guard = spawn_test_lock_async().await;
        let db = fresh_db().await;
        let dir = unique_dir("dispatch-silent");
        let client = dispatch_client(
            &dir,
            &stop_reason_wire(&StopReason::EndTurn),
            Pushed::Bookkeeping,
            db.clone(),
        )
        .await;

        let event = drive_dispatch_prompt(&client, &db, "看下有什么未发布的改动")
            .await
            .expect("dispatch_prompt 必须广播 turn 结束事件");

        match event {
            TurnEvent::Done { stop_reason, abnormal, .. } => {
                assert_eq!(stop_reason, "EndTurn", "协议值原样下发，判定不改写它");
                assert!(abnormal, "空 turn 是失败，prompt_done.abnormal 必须为 true");
            }
            other => panic!("空 turn 仍要走 Done 帧，得到: {other:?}"),
        }

        let all = rows(&db).await;
        let notice: Vec<_> = all.iter().filter(|(role, _, _)| role == "system").collect();
        assert_eq!(notice.len(), 1, "空气泡必须留一条痕，得到 {} 行: {all:?}", all.len());
        let (role, text, blocks) = notice[0];
        assert_eq!(role.as_str(), "system");
        assert!(text.contains("没有任何输出"), "{text}");
        let blocks = blocks.as_deref().expect("system 行必须带 blocks");
        let parsed: serde_json::Value = serde_json::from_str(blocks).expect("blocks 是 JSON 数组");
        assert_eq!(parsed[0]["type"], "system");
        assert_eq!(
            parsed[0]["label"], SYSTEM_LABEL_TURN_FAILED_EMPTY,
            "i18n key 必须在 blocks 里（前端命中才翻译）"
        );
        assert_eq!(parsed[0]["detail"]["stop_reason"], "end_turn", "detail 带协议原文");

        client.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ─── turn 结束时的 agent 标题反查（session/list 自动通道）────────────

    /// 把会话行绑到 agent 侧那个 sessionId 上——不绑的话 `backfill_from_list`
    /// 一条都匹配不到，反查等于没发生。
    async fn bind_agent_session(db: &sqlx::SqlitePool, acp_session_id: &str) {
        sqlx::query("UPDATE sessions SET acp_session_id = ?1 WHERE id = ?2")
            .bind(acp_session_id)
            .bind(SESSION)
            .execute(db)
            .await
            .expect("bind acp_session_id");
    }

    async fn agent_title_of(db: &sqlx::SqlitePool) -> Option<String> {
        sqlx::query_scalar("SELECT agent_title FROM sessions WHERE id = ?1")
            .bind(SESSION)
            .fetch_one(db)
            .await
            .expect("session row")
    }

    /// fake agent 收到过几次 `session/list`。**门控的断言必须是「没去问」**，
    /// 而不只是「没写库」——后者在 SQL 判据挡住写入时也会通过，于是把
    /// 「省掉一次 RPC」的优化删掉测试照样绿。
    fn list_rpc_count(dir: &Path) -> usize {
        let path = dir.join("dispatch-events.log");
        std::fs::read_to_string(&path)
            .unwrap_or_default()
            .lines()
            .filter(|l| l.trim() == "list")
            .count()
    }

    /// 主路径：turn 正常结束 → 反查 `session/list` → 标题落 `agent_title`。
    ///
    /// 这条通道是 opencode / qodercli / pi-acp 的**唯一**标题来源（实测它们从不推
    /// live `session_info_update.title`）。没有它，那些 agent 的会话名永远停在
    /// `${agent}_${时间}`。
    #[tokio::test]
    async fn dispatch_prompt_backfills_the_agent_title_on_turn_end() {
        let _guard = spawn_test_lock_async().await;
        let db = fresh_db().await;
        let dir = unique_dir("dispatch-title-backfill");
        bind_agent_session(&db, "dispatch-session").await;
        let client = dispatch_client(
            &dir,
            &stop_reason_wire(&StopReason::EndTurn),
            Pushed::Prose,
            db.clone(),
        )
        .await;

        drive_dispatch_prompt(&client, &db, "帮我做件事")
            .await
            .expect("dispatch_prompt 必须广播 turn 结束事件");

        assert_eq!(
            agent_title_of(&db).await.as_deref(),
            Some("反查得到的标题"),
            "turn 结束后必须反查 session/list 并把标题写进 agent_title"
        );
        assert_eq!(list_rpc_count(&dir), 1, "一次 turn 结束只该反查一次");

        client.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 用户在 turn 结束前就自己命名了 → **不反查、不回填**。
    ///
    /// 这是用户点名的要求。注意本测试把改名放在驱动 prompt **之前**，是因为
    /// 「turn 进行中并发改名」无法用测试时序确定性地制造；那一半的保证来自
    /// `title::persist_title` 的 UPDATE WHERE 里的同名判据（SQLite 单语句原子性），
    /// 由 `persist_stops_updating_once_the_user_renames` 等库侧用例钉住。本测试
    /// 钉的是**门控**：连 RPC 都不该发。
    #[tokio::test]
    async fn dispatch_prompt_does_not_relist_after_the_user_renames() {
        let _guard = spawn_test_lock_async().await;
        let db = fresh_db().await;
        let dir = unique_dir("dispatch-title-renamed");
        bind_agent_session(&db, "dispatch-session").await;
        sqlx::query("UPDATE sessions SET name = '我自己起的名字' WHERE id = ?1")
            .bind(SESSION)
            .execute(&db)
            .await
            .expect("rename");
        let client = dispatch_client(
            &dir,
            &stop_reason_wire(&StopReason::EndTurn),
            Pushed::Prose,
            db.clone(),
        )
        .await;

        drive_dispatch_prompt(&client, &db, "帮我做件事")
            .await
            .expect("dispatch_prompt 必须广播 turn 结束事件");

        assert_eq!(agent_title_of(&db).await, None, "已命名的行不得被回填");
        assert_eq!(
            list_rpc_count(&dir),
            0,
            "用户已命名时连 session/list 都不该发（省掉一次无效 RPC）"
        );
        let name: Option<String> = sqlx::query_scalar("SELECT name FROM sessions WHERE id = ?1")
            .bind(SESSION)
            .fetch_one(&db)
            .await
            .expect("session row");
        assert_eq!(name.as_deref(), Some("我自己起的名字"), "name 永不被标题链路触碰");

        client.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 已有标题也**要**再查，且标题变了要能跟上。
    ///
    /// 这条钉住一个真机实测出来的坑：opencode 的真标题是**异步**生成的，turn
    /// 结束那一刻查到的是建会话时分配的占位串 `New session - <ISO>`（实测
    /// `prompt_done` 后 2s 库里的值还是它），真标题约 1.5s 后才到 agent 侧。
    /// 若把「已有标题」当门控，占位串会被永久锁死——此后再不反查，侧栏永远显示
    /// `New session - 2026-10-16T…`，比默认名好不了多少。
    ///
    /// 写放大由 `persist_title` 的同值跳过把守（标题没变 = 0 次写入），所以放开
    /// 门控的代价只是每轮一次 `session/list`，不是每轮一次 UPDATE。
    #[tokio::test]
    async fn dispatch_prompt_relists_and_picks_up_a_changed_title() {
        let _guard = spawn_test_lock_async().await;
        let db = fresh_db().await;
        let dir = unique_dir("dispatch-title-changed");
        bind_agent_session(&db, "dispatch-session").await;
        sqlx::query("UPDATE sessions SET agent_title = '第一版标题' WHERE id = ?1")
            .bind(SESSION)
            .execute(&db)
            .await
            .expect("seed title");
        let client = dispatch_client(
            &dir,
            &stop_reason_wire(&StopReason::EndTurn),
            Pushed::Prose,
            db.clone(),
        )
        .await;

        drive_dispatch_prompt(&client, &db, "帮我做件事")
            .await
            .expect("dispatch_prompt 必须广播 turn 结束事件");

        assert_eq!(
            agent_title_of(&db).await.as_deref(),
            Some("反查得到的标题"),
            "agent 侧标题变了就必须跟上（占位串不得被锁死）"
        );
        assert_eq!(list_rpc_count(&dir), 1, "一次 turn 结束只该反查一次");

        client.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 标题没变时值保持原样（写放大防线在集成层的可观测面）。同值跳过本身由
    /// `acp::title::persist_writes_and_skips_identical_values` 直接钉住
    /// （`rows_affected == 0`），这里只确认放开门控后「每轮一次 RPC」不会把
    /// 值搞坏。
    #[tokio::test]
    async fn dispatch_prompt_relist_with_unchanged_title_keeps_the_value() {
        let _guard = spawn_test_lock_async().await;
        let db = fresh_db().await;
        let dir = unique_dir("dispatch-title-same");
        bind_agent_session(&db, "dispatch-session").await;
        // fake agent 恒回「反查得到的标题」，预置成同值。
        sqlx::query("UPDATE sessions SET agent_title = '反查得到的标题' WHERE id = ?1")
            .bind(SESSION)
            .execute(&db)
            .await
            .expect("seed same title");
        let client = dispatch_client(
            &dir,
            &stop_reason_wire(&StopReason::EndTurn),
            Pushed::Prose,
            db.clone(),
        )
        .await;

        drive_dispatch_prompt(&client, &db, "帮我做件事")
            .await
            .expect("dispatch_prompt 必须广播 turn 结束事件");

        assert_eq!(agent_title_of(&db).await.as_deref(), Some("反查得到的标题"));
        assert_eq!(list_rpc_count(&dir), 1, "RPC 照发（门控已放开）");

        client.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 崩溃事件转发：`CrashEvent.row_id` 必须透传到 `prompt_error` 帧。
    #[tokio::test]
    async fn crash_task_forwards_row_id_into_prompt_error() {
        let (crash_tx, crash_rx) =
            tokio::sync::broadcast::channel::<crate::acp::client::CrashEvent>(4);
        let (tx, mut rx) = tokio::sync::mpsc::channel::<axum::extract::ws::Message>(4);
        super::spawn_crash_task("s-crash", crash_rx, tx).await;
        let _ = crash_tx.send(crate::acp::client::CrashEvent {
            message: "boom".into(),
            row_id: Some("row-c".into()),
        });
        let msg = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("crash task 超时未转发")
            .expect("crash task 通道关闭");
        let axum::extract::ws::Message::Text(text) = msg else {
            panic!("期望文本帧，得到 {msg:?}");
        };
        let json: serde_json::Value = serde_json::from_str(&text).expect("合法 JSON");
        assert_eq!(json["type"], "prompt_error");
        assert_eq!(json["message"], "boom");
        assert_eq!(json["row_id"], "row-c");
    }

    /// 真实链路：`send_prompt` 失败（agent 回 JSON-RPC 错误）走 `dispatch_prompt`
    /// 的 Err 分支时必须广播 `TurnEvent::Error{row_id: Some(..)}`（与定稿行的
    /// row_id 同源），前端才能回写 live 图片缩略图/占位。
    #[tokio::test]
    async fn dispatch_prompt_error_carries_turn_row_id() {
        let _guard = spawn_test_lock_async().await;
        let db = fresh_db().await;
        let dir = unique_dir("dispatch-error");
        bind_agent_session(&db, "dispatch-session").await;
        let client = dispatch_client(
            &dir,
            &stop_reason_wire(&StopReason::EndTurn),
            Pushed::ProseError,
            db.clone(),
        )
        .await;
        let mut rx = client.turn_event_subscribe();
        let c = client.clone();
        let db_for_task = db.clone();
        let task = tokio::spawn(async move {
            dispatch_prompt(
                c,
                db_for_task,
                SESSION.to_string(),
                "帮我做件事".to_string(),
                vec![],
                vec![],
                vec![],
            )
            .await;
        });

        // 等正文通知被宿主折叠出 row_id 后再放行 fake agent 回错误（确定性同步）。
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let row_id = loop {
            if let Some(id) = client.turn_row_id() {
                break id;
            }
            assert!(tokio::time::Instant::now() < deadline, "等待通知折叠出 row_id 超时");
            tokio::time::sleep(Duration::from_millis(5)).await;
        };
        std::fs::write(dir.join("dispatch-ack"), "ok").expect("write ack");

        let event = loop {
            match tokio::time::timeout(DISPATCH_EVENT_TIMEOUT, rx.recv()).await {
                Ok(Ok(TurnEvent::Started)) => continue,
                Ok(Ok(event)) => break event,
                Ok(Err(e)) => panic!("turn_event 广播接收失败: {e}"),
                Err(_) => panic!("dispatch_prompt 未在限时内广播 turn 结束事件"),
            }
        };
        task.await.expect("dispatch_prompt task panicked");
        match event {
            TurnEvent::Error { message, row_id: emitted } => {
                assert!(!message.is_empty(), "错误文案不得为空");
                assert_eq!(emitted, Some(row_id), "错误帧必须带本 turn 的 row_id");
            }
            other => panic!("该路径必须广播 Error 帧，得到: {other:?}"),
        }

        client.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
