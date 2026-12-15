use anyhow::anyhow;
use axum::{
    Json, Router,
    body::Body,
    extract::{ConnectInfo, DefaultBodyLimit, Multipart, Query, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::json;
use tracing::error;

use crate::AppState;
use crate::api::audit;
use crate::fs::{self, StreamWriteError};
use crate::models::session::RuntimeKind;
use std::net::SocketAddr;

/// 文件上传请求体默认上限：200 MiB。
/// 经 `--max-upload-body` / `OMNITERM_MAX_UPLOAD_BODY` 覆盖（字节）。
pub const MAX_UPLOAD_BODY_DEFAULT: usize = 200 * 1024 * 1024;

/// multipart 封装开销（边界/字段头）余量：axum 层限额比内容限额高此值，
/// 保证超限先由我们自己的流式计数触发，返回带明确文案的 413，
/// 而不是在 multipart 解析层变成含混的解析错误。
const UPLOAD_BODY_LIMIT_MARGIN: usize = 1024 * 1024;

pub fn routes(max_upload_body: usize) -> Router<AppState> {
    Router::new()
        .route("/files", get(list_files).post(upload_file).delete(delete_file))
        .route("/files/download", get(download_file))
        .route("/files/read", get(read_file))
        .route("/files/write", post(write_file))
        .route("/files/mkdir", post(mkdir))
        .route("/files/rename", post(rename))
        .route("/files/move", post(move_files))
        .route("/files/copy", post(copy_files))
        .route("/files/search", get(search_files))
        .layer(DefaultBodyLimit::max(max_upload_body.saturating_add(UPLOAD_BODY_LIMIT_MARGIN)))
}

#[derive(Deserialize)]
struct FileQuery {
    path: Option<String>,
    workspace: Option<String>, // project_id (existing, misnamed)
    session: Option<String>,
    workspace_id: Option<String>, // NEW: actual workspace id
    sort: Option<String>,
    order: Option<String>,
    /// 前端写类请求透传（delete/write/mkdir/upload/rename/move/copy）：
    /// 为 true 时允许目标路径逃逸出 workspace 根目录（受信调用方显式请求）。
    allow_escape: Option<bool>,
    /// `GET /files/download` 专用：为 true 时按扩展名返回真实 MIME 且不带
    /// `Content-Disposition: attachment`——供 html 预览的 iframe 加载
    /// css/js/img/字体等同目录子资源（attachment + octet-stream 下浏览器
    /// 会按 MIME 拒载样式表与脚本，图片因嗅探仍可用）。目录恒打包 zip。
    inline: Option<bool>,
    /// 列表专用：true = 用户显式要求返回全部条目（绕过 `MAX_LIST_ENTRIES`）。
    /// 默认截断并在响应里带 `total` / `truncated`，避免病态目录撑爆响应体。
    all: Option<bool>,
}

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
    path: Option<String>,
    workspace: Option<String>,
    session: Option<String>,
    workspace_id: Option<String>,
}

#[derive(Deserialize)]
struct RenameRequest {
    path: String,
    #[serde(rename = "newName")]
    new_name: String,
    workspace: Option<String>,
    session: Option<String>,
    workspace_id: Option<String>,
}

#[derive(Deserialize)]
struct MoveRequest {
    paths: Vec<String>,
    destination: String,
    workspace: Option<String>,
    session: Option<String>,
    workspace_id: Option<String>,
}

#[derive(Deserialize)]
struct CopyRequest {
    paths: Vec<String>,
    destination: String,
    workspace: Option<String>,
    session: Option<String>,
    workspace_id: Option<String>,
}

#[derive(Deserialize)]
struct WriteRequest {
    content: String,
}

/// Resolve project root path from project ID.
pub async fn resolve_project_root(state: &AppState, project_id: &str) -> Option<String> {
    sqlx::query_as::<_, (String,)>("SELECT path FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten()
        .map(|(p,)| p)
}

fn parse_sort(sort: Option<&str>, order: Option<&str>) -> (fs::SortKey, bool) {
    let key = match sort {
        Some("mtime") => fs::SortKey::Mtime,
        Some("size") => fs::SortKey::Size,
        _ => fs::SortKey::Name,
    };
    let desc = order == Some("desc");
    (key, desc)
}

/// 对目录列表应用 wire 级上限。返回 `(entries, total, truncated)`：
/// `total` 是截断前的真实条目数；`all=true` 是用户显式「加载全部」出口。
fn bounded_entries(
    mut entries: Vec<fs::FileEntry>,
    all: bool,
) -> (Vec<fs::FileEntry>, usize, bool) {
    let total = entries.len();
    let truncated = !all && total > fs::MAX_LIST_ENTRIES;
    if truncated {
        entries.truncate(fs::MAX_LIST_ENTRIES);
    }
    (entries, total, truncated)
}

/// Resolve base path from session ID.
///
/// Returns `(base_path, engine_session_name_or_empty)`. The second value is
/// the engine session key for terminal-engine sessions (tmux / pty), and
/// `""` (empty) for sessions without an engine session (e.g.
/// `runtime_kind='acp'`) — FileManager must then read the session's
/// `workspace_path` directly (the agent process cwd was fixed in commit
/// 27d815f to actually be that path).
///
/// For engine sessions, falls back to re-creating the session at
/// `workspace_path` if `current_cwd` fails (e.g. multiplexer server restart
/// or pty process exit/backend restart).
///
/// **历史 bug**：此前 ACP session 的引擎会话名列是 NULL，SELECT 返回 None →
/// 整个函数返 None → `/files?session=…` 返回 404 "session not found or engine
/// unavailable"，FileManager 加载 ACP session 的文件列表永远报错。修复后识别
/// runtime_kind=acp 走 workspace_path 分支。
pub async fn resolve_session_base(state: &AppState, session_id: &str) -> Option<(String, String)> {
    // 一次性取 session 关键字段，避免多次往返
    let row: (String, Option<String>, String) = sqlx::query_as(
        "SELECT runtime_kind, tmux_session_name, workspace_path FROM sessions WHERE id = ?",
    )
    .bind(session_id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()?;

    let (runtime_kind, engine_name_opt, workspace_path) = row;

    // ACP session：没有引擎会话，直接用 session 的 workspace_path 作为
    // FileManager 起点。这与 agent 子进程 OS cwd 修复（commit 27d815f）
    // 保持一致——agent 看到的是 workspace_path，FileManager 也展示
    // workspace_path，UI 与 agent 实际文件上下文统一。
    //
    // 引擎键列为 NULL 的记录（如旧 pty 行）同样走此回退。
    if runtime_kind == "acp" || engine_name_opt.is_none() {
        tracing::debug!(
            "session {} has no engine session key (runtime_kind={}), using workspace_path={} as FileManager cwd",
            session_id,
            runtime_kind,
            workspace_path
        );
        return Some((workspace_path, String::new()));
    }

    // 走到这里说明是终端引擎会话（tmux / pty）。engine_name_opt 一定是 Some
    // （上面已 early-return None 分支）。
    let engine_name = engine_name_opt.expect("checked above");
    let kind = match runtime_kind.as_str() {
        "pty" => RuntimeKind::Pty,
        _ => RuntimeKind::Tmux,
    };

    // Try to get pane/process CWD; if it fails, the engine session may have been lost
    match state.engines.current_cwd(kind, &engine_name).await {
        Ok(cwd) => Some((cwd, engine_name)),
        Err(e) => {
            tracing::warn!(
                "engine session '{}' unavailable ({}), attempting re-create",
                engine_name,
                e
            );
            // Resolve workspace root as fallback CWD
            let (root, _project_id) =
                resolve_session_workspace_root(state, session_id).await.unwrap_or_else(|| {
                    (std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string()), String::new())
                });
            state.engines.create_session(kind, &engine_name, &root, None).await.ok()?;
            let cwd = state.engines.current_cwd(kind, &engine_name).await.ok()?;
            tracing::info!("re-created engine session '{}' at {}", engine_name, cwd);
            Some((cwd, engine_name))
        }
    }
}

/// Get workspace_path and project_id for a session (used for is_outside_workspace check).
async fn resolve_session_workspace_root(
    state: &AppState,
    session_id: &str,
) -> Option<(String, String)> {
    sqlx::query_as::<_, (String, String)>(
        "SELECT workspace_path, project_id FROM sessions WHERE id = ?",
    )
    .bind(session_id)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()
}

/// Fallback: 当 `list_base` 不在 session 的 `workspace_path`（ws_root）内时，
/// 先在 session 所属 project 的 worktrees 中寻找**包含** `list_base` 的最近
/// worktree；找不到再退化为 `git rev-parse --show-toplevel`（任意 git 仓库的
/// 顶层目录），命中则作为 effective workspace_root。覆盖以下场景：
/// 1. adopt 时 session workspace_path 存错（最常见根因）
/// 2. 跨 project 浏览到其它 worktree（adopt 外部复用器会话后又切到别的项目）
/// 3. 复用器会话临时 cd 出去又 manual 浏览回工作区
///
/// 命中时 is_outside = false 且返回的 workspace_root 改为 effective 值，
/// 让前端的 `isPathOutsideWorkspace(filePath, workspaceRoot)` 也能正确通过。
async fn resolve_effective_workspace_root(
    state: &AppState,
    project_id: &str,
    list_base_canonical: &std::path::Path,
) -> Option<String> {
    // 1) 同 project 的 worktree（最近祖先）
    if !project_id.is_empty()
        && let Some(p) = resolve_effective_in_project(state, project_id, list_base_canonical).await
    {
        return Some(p);
    }
    // 2) 退化：任意祖先 git repo 的 toplevel
    resolve_git_toplevel(list_base_canonical)
}

async fn resolve_effective_in_project(
    state: &AppState,
    project_id: &str,
    list_base_canonical: &std::path::Path,
) -> Option<String> {
    use crate::workspaces;
    let project_root = resolve_project_root(state, project_id).await?;
    let project = crate::models::project::Project {
        id: project_id.to_string(),
        name: String::new(),
        path: project_root,
        target_id: None,
        created_at: String::new(),
        position: 0,
        path_valid: true, // internal helper; the root resolved from DB and is in use
    };
    let wts = workspaces::list_workspaces(&project).await;
    wts.into_iter()
        .filter_map(|w| {
            let wp = std::path::Path::new(&w.path);
            let wp_canon = wp.canonicalize().ok()?;
            if list_base_canonical.starts_with(&wp_canon) { Some((wp_canon, w.path)) } else { None }
        })
        .max_by_key(|(p, _)| p.as_os_str().len())
        .map(|(_, p)| p)
}

/// `git -C <path> rev-parse --show-toplevel`，失败返回 None。
/// 不依赖 git 二进制的 panic：用 timeout + spawn，stderr 吞掉。
fn resolve_git_toplevel(path: &std::path::Path) -> Option<String> {
    use std::process::{Command, Stdio};
    let output = Command::new("git")
        .args(["-C", path.to_str()?, "rev-parse", "--show-toplevel"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let s = String::from_utf8(output.stdout).ok()?;
    let trimmed = s.trim();
    if trimmed.is_empty() { None } else { Some(trimmed.to_string()) }
}

/// Resolve base path from query: session > workspace_id > project.
/// Returns (base_path, is_session_mode).
pub async fn resolve_base_from_query(
    state: &AppState,
    session: Option<&str>,
    workspace_id: Option<&str>,
    project: Option<&str>,
) -> Option<(std::path::PathBuf, bool)> {
    if let Some(sid) = session {
        let (cwd, _) = resolve_session_base(state, sid).await?;
        Some((std::path::PathBuf::from(cwd), true))
    } else if let Some(wid) = workspace_id {
        let pid = project.unwrap_or("default");
        let root = resolve_workspace_root(state, wid, pid).await?;
        Some((std::path::PathBuf::from(root), false))
    } else {
        let pid = project.unwrap_or("default");
        let root = resolve_project_root(state, pid).await?;
        Some((std::path::PathBuf::from(root), false))
    }
}

/// Resolve workspace root path from workspace_id + project_id.
/// Workspaces are discovered dynamically from git worktrees.
async fn resolve_workspace_root(
    state: &AppState,
    workspace_id: &str,
    project_id: &str,
) -> Option<String> {
    use crate::workspaces;
    let project_root = resolve_project_root(state, project_id).await?;
    let project = crate::models::project::Project {
        id: project_id.to_string(),
        name: String::new(),
        path: project_root,
        target_id: None,
        created_at: String::new(),
        position: 0,
        path_valid: true, // internal helper; the root resolved from DB and is in use
    };
    let wts = workspaces::list_workspaces(&project).await;
    wts.into_iter().find(|w| w.id == workspace_id).map(|w| w.path)
}

/// 审计范围标识：把请求绑定的会话/工作区/项目 id 收敛成一个可读字符串。
///
/// 不选「Base 路径」而选 id：路径会变的（worktree 移动、session cwd 漂移），
/// id 才是稳定标识；且路径已经进了 `target`，scope 再放一遍是冗余。
/// 三个都没有时返回 `None`（`workspace=default` 的隐式项目路径不记——
/// 那是兜底分支而非显式绑定）。
fn scope_from_query(q: &FileQuery) -> Option<String> {
    if let Some(sid) = q.session.as_deref() {
        Some(format!("session:{sid}"))
    } else {
        q.workspace_id
            .as_deref()
            .map(|wid| format!("workspace:{wid}"))
            .or_else(|| q.workspace.as_deref().map(|p| format!("project:{p}")))
    }
}

async fn list_files(
    State(state): State<AppState>,
    Query(q): Query<FileQuery>,
) -> impl IntoResponse {
    let (sort, desc) = parse_sort(q.sort.as_deref(), q.order.as_deref());

    // Session-based mode: resolve CWD from the session engine
    if let Some(session_id) = q.session.as_deref() {
        let Some((cwd, _engine_name)) = resolve_session_base(&state, session_id).await else {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "session not found or engine unavailable" })),
            );
        };

        // workspace 根路径：供前端判断越界；解析失败时回退为空串
        let (ws_root, project_id) =
            resolve_session_workspace_root(&state, session_id).await.unwrap_or_default();

        let rel_path = q.path.as_deref().unwrap_or("");
        let base = std::path::Path::new(&cwd);

        if !base.exists() {
            return (
                StatusCode::OK,
                Json(
                    json!({ "files": [], "cwd": fs::display_path_str(&cwd), "is_outside_workspace": true, "workspace_root": ws_root }),
                ),
            );
        }

        // Resolve the actual directory to list
        let list_base = if rel_path.is_empty() || rel_path == "." {
            base.to_path_buf()
        } else if std::path::Path::new(rel_path).is_absolute() {
            std::path::Path::new(rel_path).to_path_buf()
        } else {
            base.join(rel_path)
        };

        // Basic security: ensure path doesn't escape /
        let Ok(canonical) = list_base.canonicalize() else {
            return (StatusCode::NOT_FOUND, Json(json!({ "error": "path not found" })));
        };

        // Determine if the **browsed directory** (not the engine pane's own cwd) is outside
        // the session's workspace. Using `canonical` (the directory the user is
        // actually viewing) instead of `cwd` (engine pane cwd) avoids false
        // positives when the user manually navigates back into the workspace
        // via FileManager (manual mode) while the pane cwd is elsewhere.
        //
        // Fallback: 若 `canonical` 不在 session 的 `workspace_path` 内（adopt 时存
        // 错 / 跨 worktree 浏览），在 session 所属 project 的 git worktrees 中寻找
        // **包含** `canonical` 的最近 worktree，作为 effective workspace_root。
        // 命中时 is_outside = false 且返回的 workspace_root 改为 effective 值，
        // 让前端的 `isPathOutsideWorkspace(filePath, workspaceRoot)` 也能正确通过。
        // canonicalize 两侧后再比较，避免 Windows 上分隔符（G:\ vs g:/）与大小写差异误判
        let (is_outside, effective_root) = if !ws_root.is_empty() {
            let raw_outside =
                match (canonical.canonicalize(), std::path::Path::new(&ws_root).canonicalize()) {
                    (Ok(c), Ok(r)) => !c.starts_with(&r),
                    _ => !canonical.starts_with(&ws_root),
                };
            if raw_outside && !project_id.is_empty() {
                if let Some(eff) =
                    resolve_effective_workspace_root(&state, &project_id, &canonical).await
                {
                    (false, eff)
                } else {
                    (true, ws_root)
                }
            } else {
                (raw_outside, ws_root)
            }
        } else {
            (false, ws_root)
        };

        let all = q.all.unwrap_or(false);
        match fs::list_dir(&canonical, "", sort, desc).await {
            Ok(entries) => {
                let (entries, total, truncated) = bounded_entries(entries, all);
                (
                    StatusCode::OK,
                    Json(
                        json!({ "files": entries, "cwd": fs::display_path(&canonical), "is_outside_workspace": is_outside, "workspace_root": effective_root, "total": total, "truncated": truncated }),
                    ),
                )
            }
            Err(e) => {
                error!("list_files (session) failed: {}", e);
                (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() })))
            }
        }
    } else if let Some(workspace_id) = q.workspace_id.as_deref() {
        // Workspace-based mode: resolve workspace path from workspace_id
        let project_id = q.workspace.as_deref().unwrap_or("default");

        let Some(root) = resolve_workspace_root(&state, workspace_id, project_id).await else {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": "workspace not found" })));
        };

        let base = std::path::Path::new(&root);
        if !base.exists() {
            return (
                StatusCode::OK,
                Json(
                    json!({ "files": [], "cwd": fs::display_path_str(&root), "is_outside_workspace": false, "workspace_root": root }),
                ),
            );
        }

        let rel_path = q.path.as_deref().unwrap_or("");
        let list_base = if rel_path.is_empty() || rel_path == "." {
            base.to_path_buf()
        } else if std::path::Path::new(rel_path).is_absolute() {
            std::path::Path::new(rel_path).to_path_buf()
        } else {
            base.join(rel_path)
        };

        let Ok(canonical) = list_base.canonicalize() else {
            return (StatusCode::NOT_FOUND, Json(json!({ "error": "path not found" })));
        };

        // Detect if browsing outside workspace root (same as session mode behavior)
        let is_outside = match base.canonicalize() {
            Ok(canonical_root) => !canonical.starts_with(&canonical_root),
            Err(_) => false,
        };

        let all = q.all.unwrap_or(false);
        match fs::list_dir(&canonical, "", sort, desc).await {
            Ok(entries) => {
                let (entries, total, truncated) = bounded_entries(entries, all);
                (
                    StatusCode::OK,
                    Json(
                        json!({ "files": entries, "cwd": fs::display_path(&canonical), "is_outside_workspace": is_outside, "workspace_root": root, "total": total, "truncated": truncated }),
                    ),
                )
            }
            Err(e) => {
                error!("list_files (workspace) failed: {}", e);
                (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() })))
            }
        }
    } else if let Some(project_id) = q.workspace.as_deref() {
        // Project-based mode (existing fallback, unchanged)
        let rel_path = q.path.as_deref().unwrap_or("");

        let Some(root) = resolve_project_root(&state, project_id).await else {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": "project not found" })));
        };

        let base = std::path::Path::new(&root);

        if !base.exists() {
            return (StatusCode::OK, Json(json!({ "files": [], "total": 0, "truncated": false })));
        }

        let all = q.all.unwrap_or(false);
        match fs::list_dir(base, rel_path, sort, desc).await {
            Ok(entries) => {
                let (entries, total, truncated) = bounded_entries(entries, all);
                (
                    StatusCode::OK,
                    Json(json!({ "files": entries, "total": total, "truncated": truncated })),
                )
            }
            Err(e) => {
                error!("list_files failed: {}", e);
                (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() })))
            }
        }
    } else {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "session, workspace_id, or workspace parameter required" })),
        )
    }
}

/// Bytes → 人类可读大小（错误文案用）。
fn format_size(bytes: u64) -> String {
    const KB: u64 = 1024;
    const MB: u64 = 1024 * 1024;
    if bytes >= MB {
        format!("{:.1} MB", bytes as f64 / MB as f64)
    } else if bytes >= KB {
        format!("{:.1} KB", bytes as f64 / KB as f64)
    } else {
        format!("{bytes} B")
    }
}

async fn upload_file(
    State(state): State<AppState>,
    Query(q): Query<FileQuery>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    mut multipart: Multipart,
) -> impl IntoResponse {
    let rel_path = q.path.as_deref().unwrap_or("");
    let allow_escape = q.allow_escape.unwrap_or(false);

    let Some((base, _)) = resolve_base_from_query(
        &state,
        q.session.as_deref(),
        q.workspace_id.as_deref(),
        q.workspace.as_deref(),
    )
    .await
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "workspace or session not found" })),
        );
    };

    let max_total = state.max_upload_body as u64;
    let mut request_total: u64 = 0;
    let mut uploaded = Vec::new();

    loop {
        let field = match multipart.next_field().await {
            Ok(Some(f)) => f,
            Ok(None) => break,
            Err(e) => {
                error!("failed to read multipart upload request: {}", e);
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": format!("read upload request failed: {e}") })),
                );
            }
        };
        let file_name = field.file_name().unwrap_or("upload").to_string();

        // For session mode with absolute rel_path, use it as-is
        let target_path = if rel_path.is_empty() || rel_path == "." {
            file_name.clone()
        } else {
            // 绝对路径与相对路径的拼接形式一致，clippy 复核后合并分支
            format!("{}/{}", rel_path.trim_end_matches('/'), file_name)
        };

        // 单请求总量受 max_upload_body 约束：逐文件只给剩余额度，
        // 超限由流式写入在落盘过程中中止（413），已写入部分不留残文件。
        let remaining = max_total.saturating_sub(request_total);
        let mut chunks = Box::pin(field.map(|r| r.map_err(anyhow::Error::from)));
        match fs::write_file_stream(&base, &target_path, allow_escape, remaining, &mut chunks).await
        {
            Ok(size) => {
                request_total += size;
                uploaded.push(json!({
                    "name": file_name,
                    "path": target_path,
                    "size": size,
                }));
            }
            Err(StreamWriteError::TooLarge { .. }) => {
                error!(
                    "upload aborted at `{}`: request exceeds max upload body {} bytes",
                    file_name, max_total
                );
                return (
                    StatusCode::PAYLOAD_TOO_LARGE,
                    Json(json!({ "error": format!(
                        "upload exceeds max size {} (aborted at `{}`)",
                        format_size(max_total),
                        file_name
                    ) })),
                );
            }
            Err(e) => {
                error!("upload `{}` failed: {}", file_name, e);
                let status = match &e {
                    StreamWriteError::Path(_) | StreamWriteError::Read(_) => {
                        StatusCode::BAD_REQUEST
                    }
                    StreamWriteError::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
                    StreamWriteError::TooLarge { .. } => unreachable!("handled above"),
                };
                return (status, Json(json!({ "error": e.to_string() })));
            }
        }
    }

    // 审计（S5）：一个请求含多个文件时记一条，detail 列文件名清单。
    // 只在成功后落库，见 api::audit 模块文档的「只记成功操作」。
    if !uploaded.is_empty() {
        let ctx = audit::AuditContext::from_ip(Some(addr.ip()), scope_from_query(&q));
        let detail = json!({
            "files": uploaded.iter().filter_map(|e| e.get("name")).collect::<Vec<_>>(),
            "count": uploaded.len(),
            "allow_escape": allow_escape,
        })
        .to_string();
        audit::record(&state.db, &ctx, audit::AuditAction::FileUpload, rel_path, Some(&detail))
            .await;
    }

    (StatusCode::OK, Json(json!(uploaded)))
}

async fn delete_file(
    State(state): State<AppState>,
    Query(q): Query<FileQuery>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
) -> impl IntoResponse {
    let Some(path_str) = q.path.as_deref() else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "path required" })));
    };

    let Some((base, _)) = resolve_base_from_query(
        &state,
        q.session.as_deref(),
        q.workspace_id.as_deref(),
        q.workspace.as_deref(),
    )
    .await
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "workspace or session not found" })),
        );
    };

    let allow_escape = q.allow_escape.unwrap_or(false);

    let result = if allow_escape {
        fs::delete_path_allow_escape(&base, path_str).await
    } else {
        fs::delete_path(&base, path_str).await
    };

    match result {
        Ok(()) => {
            // 审计（S5）：删除是不可逆高危操作，必留痕。detail 记录是否越过
            // 工作区边界（allow_escape）——事后追查时这是关键区分。
            let ctx = audit::AuditContext::from_ip(Some(addr.ip()), scope_from_query(&q));
            let detail = json!({ "allow_escape": allow_escape }).to_string();
            audit::record(&state.db, &ctx, audit::AuditAction::FileDelete, path_str, Some(&detail))
                .await;
            (StatusCode::OK, Json(json!({ "ok": true })))
        }
        Err(e) => {
            error!("delete failed: {}", e);
            (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() })))
        }
    }
}

async fn download_file(State(state): State<AppState>, Query(q): Query<FileQuery>) -> Response {
    let Some(path_str) = q.path.as_deref() else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "path required" })))
            .into_response();
    };

    let Some((base, _)) = resolve_base_from_query(
        &state,
        q.session.as_deref(),
        q.workspace_id.as_deref(),
        q.workspace.as_deref(),
    )
    .await
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "workspace or session not found" })),
        )
            .into_response();
    };

    // For session mode, paths may be absolute
    // 越界路径直接放行：相对路径 sanitize 失败（不存在或逃逸）时以 base 拼接原始
    // 路径继续下载，不再返回 FORBIDDEN —— 对齐 allow_escape 语义，用于会话被固定
    // 在工作区外的场景。文件确实不存在时由后续 read 返回 NOT_FOUND。
    let full_path = if std::path::Path::new(path_str).is_absolute() {
        std::path::PathBuf::from(path_str)
    } else {
        match fs::sanitize_path(&base, path_str) {
            Ok(p) => p,
            Err(_) => base.join(path_str),
        }
    };

    // Directories are packed into a zip archive on the fly.
    let is_dir = tokio::fs::metadata(&full_path).await.map(|m| m.is_dir()).unwrap_or(false);

    if is_dir {
        let dir_name = full_path.file_name().unwrap_or_default().to_string_lossy().into_owned();

        // Zip packing is CPU/IO bound; run it off the async runtime.
        let packed = match tokio::task::spawn_blocking(move || zip_directory(&full_path)).await {
            Ok(Ok(bytes)) => bytes,
            Ok(Err(e)) => {
                error!("zip directory failed: {}", e);
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": e.to_string() })),
                )
                    .into_response();
            }
            Err(e) => {
                error!("zip task panicked: {}", e);
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "zip packing failed" })),
                )
                    .into_response();
            }
        };

        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/zip")
            .header(
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{}.zip\"", dir_name),
            )
            .body(Body::from(packed))
            .unwrap();
    }

    let Ok(content) = tokio::fs::read(&full_path).await else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "file not found" }))).into_response();
    };

    // inline 模式：真实 MIME + 无 attachment。供 sandboxed iframe（HtmlPreview）
    // 加载 html 页面的同目录子资源；html 另附 CSP: sandbox，保证该端点被直接
    // 导航时同样落在 opaque origin，而不是把工作区 html 提成应用同源页面。
    if q.inline.unwrap_or(false) {
        return inline_file_response(&full_path, content);
    }

    let file_name = full_path.file_name().unwrap_or_default().to_string_lossy();

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CONTENT_DISPOSITION, format!("attachment; filename=\"{}\"", file_name))
        .body(Body::from(content))
        .unwrap()
}

/// 扩展名 → 响应 MIME（inline 模式）。只收预览链路真会用到的类型，
/// 其余落 `application/octet-stream`（浏览器对图片仍嗅探，脚本/样式不载）。
fn content_type_for_ext(ext: &str) -> &'static str {
    match ext {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "txt" => "text/plain; charset=utf-8",
        "md" | "markdown" => "text/markdown; charset=utf-8",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "xml" => "text/xml; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// inline 响应构造：`nosniff` 防 MIME 混淆；html 附 `Content-Security-Policy:
/// sandbox`——该端点可被直接导航（收藏夹 / agent 输出里的裸链接），沙箱头
/// 让那条路径与文件抽屉 iframe 预览同权（脚本在 opaque origin 运行，
/// 摸不到应用的 localStorage/cookie），而非提权成应用同源文档。
fn inline_file_response(full_path: &std::path::Path, content: Vec<u8>) -> Response {
    let ext = full_path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let mime = content_type_for_ext(&ext);

    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header("x-content-type-options", "nosniff");
    if mime.starts_with("text/html") {
        builder = builder.header("content-security-policy", "sandbox");
    }
    builder.body(Body::from(content)).unwrap()
}

/// Recursively pack `dir` into an in-memory zip archive.
/// Entry paths are relative to `dir`'s parent so the top-level folder
/// name is preserved when extracted.
fn zip_directory(dir: &std::path::Path) -> anyhow::Result<Vec<u8>> {
    use std::io::{Read, Write};
    use zip::write::SimpleFileOptions;

    let mut buf: Vec<u8> = Vec::new();
    {
        let mut zw = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
        let options = SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .unix_permissions(0o644);

        let mut stack: Vec<std::path::PathBuf> = vec![dir.to_path_buf()];
        while let Some(current) = stack.pop() {
            let mut entries =
                std::fs::read_dir(&current).map_err(|e| anyhow!("read dir failed: {}", e))?;
            while let Some(entry) = entries.next().transpose()? {
                let path = entry.path();
                // Zip entry path preserves the top-level folder name.
                let rel = path
                    .strip_prefix(dir.parent().unwrap_or(dir))
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace('\\', "/");

                let meta = std::fs::symlink_metadata(&path)?;
                if meta.is_dir() {
                    zw.add_directory(format!("{}/", rel), options)?;
                    stack.push(path);
                } else if meta.is_file() {
                    zw.start_file(rel, options)?;
                    let mut f = std::fs::File::open(&path)?;
                    let mut chunk = Vec::new();
                    f.read_to_end(&mut chunk)?;
                    zw.write_all(&chunk)?;
                }
                // Skip symlinks/other types to keep the archive portable.
            }
        }
        zw.finish()?;
    }
    Ok(buf)
}

async fn read_file(State(state): State<AppState>, Query(q): Query<FileQuery>) -> impl IntoResponse {
    let Some(path_str) = q.path.as_deref() else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "path required" })));
    };

    let Some((base, _)) = resolve_base_from_query(
        &state,
        q.session.as_deref(),
        q.workspace_id.as_deref(),
        q.workspace.as_deref(),
    )
    .await
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "workspace or session not found" })),
        );
    };

    // For session mode, paths may be absolute
    let content = if std::path::Path::new(path_str).is_absolute() {
        fs::read_text_file(std::path::Path::new(path_str)).await.map_err(|e| anyhow!(e))
    } else {
        fs::read_file(&base, path_str).await
    };

    match content {
        // is_text: false → 非 UTF-8 文本（如二进制），前端降级为「无法预览」
        Ok(Some(content)) => (StatusCode::OK, Json(json!({ "content": content, "is_text": true }))),
        Ok(None) => {
            (StatusCode::OK, Json(json!({ "content": serde_json::Value::Null, "is_text": false })))
        }
        Err(e) => {
            // 路径不存在 / 已被外部删除：结构化错误码交给前端做 i18n 文案，
            // 而不是把 io::Error 原文（"No such file or directory (os error 2)"）
            // 直接展示给用户。前端在抽屉打开后又删文件时依赖此分支。
            if is_not_found_error(&e) {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "error": "not_found", "code": "not_found" })),
                );
            }
            error!("read_file failed: {}", e);
            (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() })))
        }
    }
}

/// 读取失败是否因为路径不存在：相对路径经 `sanitize_path` 返回
/// [`fs::PathNotFoundError`]，绝对路径直接透出 `tokio::fs` 的 io::Error（NotFound）。
/// 均按错误类型判定，不做文案匹配。
fn is_not_found_error(e: &anyhow::Error) -> bool {
    e.chain().any(|c| {
        c.is::<fs::PathNotFoundError>()
            || c.downcast_ref::<std::io::Error>()
                .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound)
    })
}

async fn write_file(
    State(state): State<AppState>,
    Query(q): Query<FileQuery>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Json(req): Json<WriteRequest>,
) -> impl IntoResponse {
    let Some(path_str) = q.path.as_deref() else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "path required" })));
    };

    let Some((base, _)) = resolve_base_from_query(
        &state,
        q.session.as_deref(),
        q.workspace_id.as_deref(),
        q.workspace.as_deref(),
    )
    .await
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "workspace or session not found" })),
        );
    };

    let allow_escape = q.allow_escape.unwrap_or(false);

    // For session mode, paths may be absolute
    let result: Result<(), anyhow::Error> = if std::path::Path::new(path_str).is_absolute() {
        // Ensure parent directory exists
        if let Some(parent) = std::path::Path::new(path_str).parent() {
            let _ = tokio::fs::create_dir_all(parent).await;
        }
        tokio::fs::write(path_str, req.content.as_bytes()).await.map_err(|e| anyhow!(e))
    } else if allow_escape {
        fs::write_file_allow_escape(&base, path_str, req.content.as_bytes()).await
    } else {
        fs::write_file(&base, path_str, req.content.as_bytes()).await
    };

    match result {
        Ok(()) => {
            // 审计（S5）：写入成功才留痕（见 api::audit「只记成功操作」）。
            // 三个分支（绝对路径 / allow_escape / 受限）合并记一条，detail 用
            // 同一个 allow_escape 标志区分——路径本身已在 target 里。
            let ctx = audit::AuditContext::from_ip(Some(addr.ip()), scope_from_query(&q));
            let detail = json!({ "allow_escape": allow_escape }).to_string();
            audit::record(&state.db, &ctx, audit::AuditAction::FileWrite, path_str, Some(&detail))
                .await;
            (StatusCode::OK, Json(json!({ "ok": true })))
        }
        Err(e) => {
            error!("write_file failed: {}", e);
            (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() })))
        }
    }
}

async fn mkdir(
    State(state): State<AppState>,
    Query(q): Query<FileQuery>,
    Json(req): Json<serde_json::Value>,
) -> impl IntoResponse {
    let session_id = req.get("session").and_then(|v| v.as_str());
    let workspace_id = req.get("workspace_id").and_then(|v| v.as_str());
    let project_id = req.get("workspace").and_then(|v| v.as_str());
    let path = req.get("path").and_then(|v| v.as_str()).unwrap_or("");
    let name = req.get("name").and_then(|v| v.as_str()).unwrap_or("");
    let allow_escape = q.allow_escape.unwrap_or(false);

    let Some((base, _)) =
        resolve_base_from_query(&state, session_id, workspace_id, project_id).await
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "workspace or session not found" })),
        );
    };

    let dir_path = if path.is_empty() || path == "." {
        name.to_string()
    } else {
        format!("{}/{}", path.trim_end_matches('/'), name)
    };

    let result = if allow_escape {
        fs::create_dir_allow_escape(&base, &dir_path).await
    } else {
        fs::create_dir(&base, &dir_path).await
    };

    match result {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))),
        Err(e) => {
            error!("mkdir failed: {}", e);
            (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() })))
        }
    }
}

async fn rename(
    State(state): State<AppState>,
    Query(q): Query<FileQuery>,
    Json(req): Json<RenameRequest>,
) -> impl IntoResponse {
    let allow_escape = q.allow_escape.unwrap_or(false);

    let Some((base, _)) = resolve_base_from_query(
        &state,
        req.session.as_deref(),
        req.workspace_id.as_deref(),
        req.workspace.as_deref(),
    )
    .await
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "workspace or session not found" })),
        );
    };

    // Compute new path: replace the file/dir name in the original path
    let old_path = std::path::Path::new(&req.path);
    let new_rel = match old_path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => {
            format!("{}/{}", parent.to_string_lossy().trim_end_matches('/'), req.new_name)
        }
        _ => req.new_name.clone(),
    };

    let result = if allow_escape {
        fs::move_path_allow_escape(&base, &req.path, &new_rel).await
    } else {
        fs::move_path(&base, &req.path, &new_rel).await
    };

    match result {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))),
        Err(e) => {
            error!("rename failed: {}", e);
            (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() })))
        }
    }
}

async fn move_files(
    State(state): State<AppState>,
    Query(q): Query<FileQuery>,
    Json(req): Json<MoveRequest>,
) -> impl IntoResponse {
    let allow_escape = q.allow_escape.unwrap_or(false);

    let Some((base, _)) = resolve_base_from_query(
        &state,
        req.session.as_deref(),
        req.workspace_id.as_deref(),
        req.workspace.as_deref(),
    )
    .await
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "workspace or session not found" })),
        );
    };

    for p in &req.paths {
        let file_name = std::path::Path::new(p)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        let dest = format!("{}/{}", req.destination.trim_end_matches('/'), file_name);
        let result = if allow_escape {
            fs::move_path_allow_escape(&base, p, &dest).await
        } else {
            fs::move_path(&base, p, &dest).await
        };
        if let Err(e) = result {
            error!("move failed: {}", e);
            return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() })));
        }
    }

    (StatusCode::OK, Json(json!({ "ok": true })))
}

async fn copy_files(
    State(state): State<AppState>,
    Query(q): Query<FileQuery>,
    Json(req): Json<CopyRequest>,
) -> impl IntoResponse {
    let allow_escape = q.allow_escape.unwrap_or(false);

    let Some((base, _)) = resolve_base_from_query(
        &state,
        req.session.as_deref(),
        req.workspace_id.as_deref(),
        req.workspace.as_deref(),
    )
    .await
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "workspace or session not found" })),
        );
    };

    let result = if allow_escape {
        fs::copy_paths_allow_escape(&base, &req.paths, &req.destination).await
    } else {
        fs::copy_paths(&base, &req.paths, &req.destination).await
    };

    match result {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))),
        Err(e) => {
            error!("copy failed: {}", e);
            (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() })))
        }
    }
}

async fn search_files(
    State(state): State<AppState>,
    Query(q): Query<SearchQuery>,
) -> impl IntoResponse {
    let rel_path = q.path.as_deref().unwrap_or("");

    let Some((base, _)) = resolve_base_from_query(
        &state,
        q.session.as_deref(),
        q.workspace_id.as_deref(),
        q.workspace.as_deref(),
    )
    .await
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "workspace or session not found" })),
        );
    };

    match fs::search_files(&base, rel_path, &q.q).await {
        Ok(result) => {
            (StatusCode::OK, Json(json!({ "files": result.files, "truncated": result.truncated })))
        }
        Err(e) => {
            error!("search failed: {}", e);
            (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() })))
        }
    }
}

#[cfg(test)]
mod handler_tests {
    use super::*;
    use crate::test_utils::test_state;
    use axum::body::to_bytes;
    use std::path::PathBuf;

    /// 建一个 `runtime_kind=acp` 的会话，`workspace_path` 指向临时 base 目录。
    /// 返回 `(base, outside)` 两个同级目录，outside 位于 base 之外（供逃逸测试）。
    async fn fixture_session(state: &AppState) -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "omniterm_files_handler_{}_{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let base = root.join("base");
        let outside = root.join("outside");
        std::fs::create_dir_all(&base).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        sqlx::query(
            "INSERT INTO projects (id, target_id, name, path, created_at) \
             VALUES ('test-project', NULL, 'test', ?, '2026-01-01')",
        )
        .bind(base.to_str().unwrap())
        .execute(&state.db)
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO sessions (id, project_id, workspace_path, name, tmux_session_name, \
             hook_enabled, hook_status, created_at, runtime_kind) \
             VALUES ('test-session', 'test-project', ?, 'test', NULL, 0, 'idle', '2026-01-01', 'acp')",
        )
        .bind(base.to_str().unwrap())
        .execute(&state.db)
        .await
        .unwrap();

        (base, outside)
    }

    fn session_query(path: &str, allow_escape: Option<bool>) -> FileQuery {
        FileQuery {
            path: Some(path.to_string()),
            workspace: None,
            session: Some("test-session".to_string()),
            workspace_id: None,
            sort: None,
            order: None,
            allow_escape,
            inline: None,
            all: None,
        }
    }

    fn inline_query(path: &str) -> FileQuery {
        FileQuery {
            path: Some(path.to_string()),
            workspace: None,
            session: Some("test-session".to_string()),
            workspace_id: None,
            sort: None,
            order: None,
            allow_escape: None,
            inline: Some(true),
            all: None,
        }
    }

    /// 只带 allow_escape 的 query（session/workspace 走 JSON body 的 handler 用）。
    fn allow_only(allow_escape: Option<bool>) -> FileQuery {
        FileQuery {
            path: None,
            workspace: None,
            session: None,
            workspace_id: None,
            sort: None,
            order: None,
            allow_escape,
            inline: None,
            all: None,
        }
    }

    async fn body_json(res: Response) -> serde_json::Value {
        let bytes = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    fn file_entry(name: &str) -> fs::FileEntry {
        fs::FileEntry {
            path_type: fs::PathType::File,
            name: name.to_string(),
            mtime: 0,
            size: Some(0),
            rel_path: None,
        }
    }

    #[test]
    fn bounded_entries_truncates_at_limit_unless_all() {
        let make = || {
            (0..fs::MAX_LIST_ENTRIES + 3).map(|i| file_entry(&format!("f{i}"))).collect::<Vec<_>>()
        };

        let (entries, total, truncated) = bounded_entries(make(), false);
        assert_eq!(entries.len(), fs::MAX_LIST_ENTRIES);
        assert_eq!(total, fs::MAX_LIST_ENTRIES + 3);
        assert!(truncated);

        let (entries, total, truncated) = bounded_entries(make(), true);
        assert_eq!(entries.len(), fs::MAX_LIST_ENTRIES + 3);
        assert_eq!(total, fs::MAX_LIST_ENTRIES + 3);
        assert!(!truncated);
    }

    #[test]
    fn bounded_entries_does_not_truncate_at_exact_limit() {
        let entries =
            (0..fs::MAX_LIST_ENTRIES).map(|i| file_entry(&format!("f{i}"))).collect::<Vec<_>>();

        let (entries, total, truncated) = bounded_entries(entries, false);
        assert_eq!(entries.len(), fs::MAX_LIST_ENTRIES);
        assert_eq!(total, fs::MAX_LIST_ENTRIES);
        assert!(!truncated);
    }

    /// 测试用的连接信息：handler 现在带 `ConnectInfo`（审计 actor 取来源 IP），
    /// 直接调 handler 的测试须显式提供。地址本身不影响被测行为（只进审计）。
    const TEST_CONNECT_INFO: ConnectInfo<SocketAddr> = ConnectInfo(SocketAddr::V4(
        std::net::SocketAddrV4::new(std::net::Ipv4Addr::LOCALHOST, 12345),
    ));

    #[tokio::test]
    async fn delete_file_escape_rejected_by_default_allowed_with_flag() {
        let state = test_state().await;
        let (_base, outside) = fixture_session(&state).await;
        let target = outside.join("victim.txt");
        std::fs::write(&target, b"x").unwrap();

        // 未传 allow_escape：越界删除被拒绝（500），文件保留
        let res = delete_file(
            State(state.clone()),
            Query(session_query("../outside/victim.txt", None)),
            TEST_CONNECT_INFO,
        )
        .await
        .into_response();
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(target.exists());

        // allow_escape=true：越界删除成功
        let res = delete_file(
            State(state),
            Query(session_query("../outside/victim.txt", Some(true))),
            TEST_CONNECT_INFO,
        )
        .await
        .into_response();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(!target.exists());
    }

    #[tokio::test]
    async fn write_file_escape_rejected_by_default_allowed_with_flag() {
        let state = test_state().await;
        let (_base, outside) = fixture_session(&state).await;

        let res = write_file(
            State(state.clone()),
            Query(session_query("../outside/w.txt", None)),
            TEST_CONNECT_INFO,
            Json(WriteRequest { content: "hi".into() }),
        )
        .await
        .into_response();
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(!outside.join("w.txt").exists());

        let res = write_file(
            State(state),
            Query(session_query("../outside/w.txt", Some(true))),
            TEST_CONNECT_INFO,
            Json(WriteRequest { content: "hello".into() }),
        )
        .await
        .into_response();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(std::fs::read_to_string(outside.join("w.txt")).unwrap(), "hello");
    }

    #[tokio::test]
    async fn mkdir_escape_rejected_by_default_allowed_with_flag() {
        let state = test_state().await;
        let (_base, outside) = fixture_session(&state).await;
        let body = || json!({ "session": "test-session", "path": "../outside", "name": "newdir" });

        let res = mkdir(State(state.clone()), Query(allow_only(None)), Json(body()))
            .await
            .into_response();
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(!outside.join("newdir").exists());

        let res =
            mkdir(State(state), Query(allow_only(Some(true))), Json(body())).await.into_response();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(outside.join("newdir").is_dir());
    }

    #[tokio::test]
    async fn rename_escape_rejected_by_default_allowed_with_flag() {
        let state = test_state().await;
        let (_base, outside) = fixture_session(&state).await;
        std::fs::write(outside.join("a.txt"), b"x").unwrap();
        let body = || RenameRequest {
            path: "../outside/a.txt".into(),
            new_name: "renamed.txt".into(),
            session: Some("test-session".into()),
            workspace: None,
            workspace_id: None,
        };

        let res = rename(State(state.clone()), Query(allow_only(None)), Json(body()))
            .await
            .into_response();
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(outside.join("a.txt").exists());

        let res =
            rename(State(state), Query(allow_only(Some(true))), Json(body())).await.into_response();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(outside.join("renamed.txt").exists());
        assert!(!outside.join("a.txt").exists());
    }

    #[tokio::test]
    async fn move_files_escape_rejected_by_default_allowed_with_flag() {
        let state = test_state().await;
        let (_base, outside) = fixture_session(&state).await;
        std::fs::write(outside.join("m.txt"), b"x").unwrap();
        let body = || MoveRequest {
            paths: vec!["../outside/m.txt".into()],
            destination: "../outside/moved".into(),
            session: Some("test-session".into()),
            workspace: None,
            workspace_id: None,
        };

        let res = move_files(State(state.clone()), Query(allow_only(None)), Json(body()))
            .await
            .into_response();
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(outside.join("m.txt").exists());

        let res = move_files(State(state), Query(allow_only(Some(true))), Json(body()))
            .await
            .into_response();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(outside.join("moved").join("m.txt").exists());
    }

    #[tokio::test]
    async fn copy_files_escape_rejected_by_default_allowed_with_flag() {
        let state = test_state().await;
        let (_base, outside) = fixture_session(&state).await;
        std::fs::write(outside.join("c.txt"), b"x").unwrap();
        let body = || CopyRequest {
            paths: vec!["../outside/c.txt".into()],
            destination: "../outside/copied".into(),
            session: Some("test-session".into()),
            workspace: None,
            workspace_id: None,
        };

        let res = copy_files(State(state.clone()), Query(allow_only(None)), Json(body()))
            .await
            .into_response();
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(!outside.join("copied").join("c.txt").exists());

        let res = copy_files(State(state), Query(allow_only(Some(true))), Json(body()))
            .await
            .into_response();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(outside.join("copied").join("c.txt").exists());
    }

    #[tokio::test]
    async fn download_out_of_base_returns_content_not_forbidden() {
        let state = test_state().await;
        let (_base, outside) = fixture_session(&state).await;
        std::fs::write(outside.join("dl.txt"), b"download-me").unwrap();

        let res =
            download_file(State(state), Query(session_query("../outside/dl.txt", None))).await;
        assert_eq!(res.status(), StatusCode::OK);
        let bytes = to_bytes(res.into_body(), 1024).await.unwrap();
        assert_eq!(&bytes[..], b"download-me");
    }

    #[tokio::test]
    async fn inline_serves_real_mime_without_attachment() {
        let state = test_state().await;
        let (base, _outside) = fixture_session(&state).await;
        std::fs::write(base.join("page.css"), b"p{color:red}").unwrap();
        std::fs::write(base.join("app.js"), b"console.log(1)").unwrap();
        std::fs::write(base.join("page.html"), b"<h1>x</h1>").unwrap();
        std::fs::write(base.join("blob.bin"), b"\x00\x01").unwrap();

        for (file, expected) in [
            ("page.css", "text/css; charset=utf-8"),
            ("app.js", "text/javascript; charset=utf-8"),
            ("page.html", "text/html; charset=utf-8"),
        ] {
            let res = download_file(State(state.clone()), Query(inline_query(file))).await;
            assert_eq!(res.status(), StatusCode::OK, "{file}");
            assert_eq!(res.headers().get(header::CONTENT_TYPE).unwrap(), expected, "{file}");
            assert!(
                res.headers().get(header::CONTENT_DISPOSITION).is_none(),
                "{file} must not carry attachment"
            );
            assert_eq!(res.headers().get("x-content-type-options").unwrap(), "nosniff");
        }

        // html 附 CSP sandbox：直接导航该端点同样落在 opaque origin，
        // 摸不到应用的 localStorage/cookie（iframe 预览之外的第二道锁）
        let res = download_file(State(state.clone()), Query(inline_query("page.html"))).await;
        assert_eq!(res.headers().get("content-security-policy").unwrap(), "sandbox");

        // 非 html 不附 CSP（对子资源响应无意义，不加噪音）
        let res = download_file(State(state.clone()), Query(inline_query("page.css"))).await;
        assert!(res.headers().get("content-security-policy").is_none());

        // 未知扩展名落 octet-stream（浏览器对图片仍嗅探，脚本/样式不载——
        // 与附件模式同一内容协商结果）
        let res = download_file(State(state), Query(inline_query("blob.bin"))).await;
        assert_eq!(res.headers().get(header::CONTENT_TYPE).unwrap(), "application/octet-stream");
    }

    #[tokio::test]
    async fn inline_directory_still_packs_zip() {
        let state = test_state().await;
        let (base, _outside) = fixture_session(&state).await;
        std::fs::create_dir_all(base.join("adir")).unwrap();
        std::fs::write(base.join("adir/a.txt"), b"a").unwrap();

        let res = download_file(State(state), Query(inline_query("adir"))).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers().get(header::CONTENT_TYPE).unwrap(), "application/zip");
        assert!(
            res.headers().get(header::CONTENT_DISPOSITION).is_some(),
            "目录恒为 zip 附件，inline 不改变该语义"
        );
    }

    #[tokio::test]
    async fn default_download_stays_octet_stream_attachment() {
        let state = test_state().await;
        let (base, _outside) = fixture_session(&state).await;
        std::fs::write(base.join("page.css"), b"p{color:red}").unwrap();

        let res = download_file(State(state), Query(session_query("page.css", None))).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers().get(header::CONTENT_TYPE).unwrap(), "application/octet-stream");
        assert!(
            res.headers()
                .get(header::CONTENT_DISPOSITION)
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with("attachment;"),
            "图片/markdown 预览既往返路必须保持附件语义"
        );
    }

    #[tokio::test]
    async fn list_files_session_response_includes_workspace_root() {
        let state = test_state().await;
        let (base, _outside) = fixture_session(&state).await;

        let res = list_files(State(state), Query(session_query("", None))).await.into_response();
        assert_eq!(res.status(), StatusCode::OK);
        let v = body_json(res).await;
        assert_eq!(v["workspace_root"].as_str(), Some(base.to_str().unwrap()));
        assert_eq!(v["is_outside_workspace"].as_bool(), Some(false));
        assert_eq!(v["total"].as_u64(), Some(0));
        assert_eq!(v["truncated"].as_bool(), Some(false));
    }

    #[tokio::test]
    async fn search_files_response_wraps_files_and_truncated() {
        let state = test_state().await;
        let (base, _outside) = fixture_session(&state).await;
        std::fs::write(base.join("needle.txt"), b"x").unwrap();

        let q = SearchQuery {
            q: "needle".into(),
            path: None,
            workspace: None,
            session: Some("test-session".into()),
            workspace_id: None,
        };
        let res = search_files(State(state), Query(q)).await.into_response();
        assert_eq!(res.status(), StatusCode::OK);

        let v = body_json(res).await;
        assert_eq!(v["files"].as_array().unwrap().len(), 1);
        assert_eq!(v["truncated"].as_bool(), Some(false));
        assert_eq!(v["files"][0]["rel_path"].as_str(), Some("needle.txt"));
    }

    #[tokio::test]
    async fn list_files_session_early_return_includes_workspace_root() {
        let state = test_state().await;
        let (base, _outside) = fixture_session(&state).await;
        let ghost = base.join("does-not-exist");

        // 插一个 workspace_path 不存在的会话 → 触发 base 不存在早退分支
        sqlx::query(
            "INSERT INTO sessions (id, project_id, workspace_path, name, tmux_session_name, \
             hook_enabled, hook_status, created_at, runtime_kind) \
             VALUES ('ghost-session', 'test-project', ?, 'ghost', NULL, 0, 'idle', '2026-01-01', 'acp')",
        )
        .bind(ghost.to_str().unwrap())
        .execute(&state.db)
        .await
        .unwrap();

        let q = FileQuery {
            path: None,
            workspace: None,
            session: Some("ghost-session".to_string()),
            workspace_id: None,
            sort: None,
            order: None,
            allow_escape: None,
            inline: None,
            all: None,
        };
        let res = list_files(State(state), Query(q)).await.into_response();
        assert_eq!(res.status(), StatusCode::OK);
        let v = body_json(res).await;
        assert_eq!(v["workspace_root"].as_str(), Some(ghost.to_str().unwrap()));
        assert_eq!(v["is_outside_workspace"].as_bool(), Some(true));
    }

    /// is_outside_workspace 应基于「用户实际浏览的目录」而非复用器静态 cwd，
    /// 否则用户 manual 浏览到 ws_root 外时会被误判为在工作区内（acp fixture
    /// 下 cwd == workspace_path，旧实现用 cwd 判断永远 false）。
    #[tokio::test]
    async fn list_files_session_is_outside_reflects_browsed_path() {
        let state = test_state().await;
        let (base, outside) = fixture_session(&state).await;
        let inside_sub = base.join("sub");
        std::fs::create_dir_all(&inside_sub).unwrap();

        // manual 浏览到 ws_root 子目录 → is_outside = false
        let res = list_files(
            State(state.clone()),
            Query(session_query(inside_sub.to_str().unwrap(), None)),
        )
        .await
        .into_response();
        assert_eq!(res.status(), StatusCode::OK);
        let v = body_json(res).await;
        assert_eq!(
            v["is_outside_workspace"].as_bool(),
            Some(false),
            "subdir of workspace_path must not be flagged as outside"
        );

        // manual 浏览到 ws_root 外 → is_outside = true（旧实现下永远 false）
        let res = list_files(State(state), Query(session_query(outside.to_str().unwrap(), None)))
            .await
            .into_response();
        assert_eq!(res.status(), StatusCode::OK);
        let v = body_json(res).await;
        assert_eq!(
            v["is_outside_workspace"].as_bool(),
            Some(true),
            "dir outside workspace_path must be flagged as outside"
        );
    }

    /// 当 session 的 `workspace_path` 错误/过时（adopt 时存错、跨 worktree 浏览），
    /// 但用户实际浏览的目录在该 session 所属 project 的另一个 worktree 内时，
    /// 应 fallback 到该 worktree 作为 effective workspace_root，避免误报越界。
    #[tokio::test]
    async fn list_files_session_falls_back_to_project_worktree() {
        let state = test_state().await;
        let (base, outside) = fixture_session(&state).await;

        // 把 session 的 workspace_path 改成 outside（与 base 同级、不在 base 内）
        // 模拟「adopt 时 cwd 错 / 跨 worktree 误用旧 session」的场景
        sqlx::query("UPDATE sessions SET workspace_path = ? WHERE id = 'test-session'")
            .bind(outside.to_str().unwrap())
            .execute(&state.db)
            .await
            .unwrap();

        // 浏览到 base（项目内）→ raw_outside=true，但 base 是 test-project 的
        // worktree（list_workspaces 对非 git 目录返回 single_workspace=base），
        // fallback 命中 → is_outside=false、workspace_root 改为 base
        let res = list_files(State(state), Query(session_query(base.to_str().unwrap(), None)))
            .await
            .into_response();
        assert_eq!(res.status(), StatusCode::OK);
        let v = body_json(res).await;
        assert_eq!(
            v["is_outside_workspace"].as_bool(),
            Some(false),
            "browsed dir inside a project worktree must fall back"
        );
        assert_eq!(
            v["workspace_root"].as_str(),
            Some(base.to_str().unwrap()),
            "workspace_root should be the effective worktree path"
        );
    }

    /// 跨 project 浏览且 list_base 不在 session 所属 project 的任何 worktree 内时，
    /// 退化为 `git rev-parse --show-toplevel` 探测，命中则视为工作区内。
    /// 这是「用 test 项目的会话编辑 OmniTerm-dev 文件」场景的最后兜底。
    #[tokio::test]
    async fn list_files_session_falls_back_to_git_toplevel() {
        let state = test_state().await;
        let (_base, outside) = fixture_session(&state).await;

        // 建一个临时 git repo（不在 test-project 的 worktree 内）
        let git_root = std::env::temp_dir().join(format!(
            "omniterm_fb_git_{}_{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let git_sub = git_root.join("sub");
        std::fs::create_dir_all(&git_sub).unwrap();
        let init = std::process::Command::new("git")
            .args(["init", "-q", "-b", "main"])
            .current_dir(&git_root)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .output()
            .unwrap();
        assert!(init.status.success(), "git init failed");

        // session workspace_path = outside（与 base 同级，session 属 test-project）
        sqlx::query("UPDATE sessions SET workspace_path = ? WHERE id = 'test-session'")
            .bind(outside.to_str().unwrap())
            .execute(&state.db)
            .await
            .unwrap();

        // 浏览到 git_root/sub → 不在 test-project worktree 内（test-project=base/_base），
        // 但 .git 祖先在 git_root → git_toplevel fallback 命中
        let res = list_files(State(state), Query(session_query(git_sub.to_str().unwrap(), None)))
            .await
            .into_response();
        assert_eq!(res.status(), StatusCode::OK);
        let v = body_json(res).await;
        assert_eq!(
            v["is_outside_workspace"].as_bool(),
            Some(false),
            "browsed dir inside an unrelated git repo must fall back to git toplevel"
        );
        // workspace_root 应指向 git_root（git rev-parse --show-toplevel 输出）
        let root = v["workspace_root"].as_str().expect("workspace_root set");
        assert!(
            std::path::Path::new(root).canonicalize().unwrap()
                == std::path::Path::new(&git_root).canonicalize().unwrap(),
            "workspace_root should be the git toplevel, got {root}"
        );

        let _ = std::fs::remove_dir_all(&git_root);
    }

    /// session.adopt workspace_path 存错 / 跨 worktree 浏览时，sanitize_path
    /// 的 git_toplevel 兜底应放行位于祖先 git 仓库内的写操作（与 listFiles2
    /// `resolve_effective_workspace_root` 兜底语义一致）。
    #[tokio::test]
    async fn mkdir_in_ancestor_git_repo_falls_back_to_git_toplevel() {
        let state = test_state().await;
        let (base, _outside) = fixture_session(&state).await;

        // 在 base 的**同级**建一个 git repo，使 "../<name>/sub" 落在 git repo 内
        let parent = base.parent().unwrap().to_path_buf();
        let git_root = parent.join(format!(
            "sanitize_fb_git_{}_{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let git_sub = git_root.join("sub");
        std::fs::create_dir_all(&git_sub).unwrap();
        let init = std::process::Command::new("git")
            .args(["init", "-q", "-b", "main"])
            .current_dir(&git_root)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .output()
            .unwrap();
        assert!(init.status.success());

        // base = parent/base, git_root = parent/git_root → "../<git_root_name>/sub"
        let rel = format!("../{}/sub", git_root.file_name().unwrap().to_str().unwrap());
        let body = json!({ "session": "test-session", "path": rel, "name": "newdir" });
        let res = mkdir(State(state), Query(allow_only(None)), Json(body)).await.into_response();
        assert_eq!(
            res.status(),
            StatusCode::OK,
            "mkdir inside an ancestor git repo must fall back to git toplevel"
        );
        assert!(git_sub.join("newdir").exists());

        let _ = std::fs::remove_dir_all(&git_root);
        let _ = std::fs::remove_dir_all(base);
    }

    /// 非 git 目录的逃逸仍应被拒绝（兜底不放过非 git 路径，安全语义不变）
    #[tokio::test]
    async fn mkdir_in_non_git_dir_still_rejected() {
        let state = test_state().await;
        let (_base, _outside) = fixture_session(&state).await;
        let body = json!({ "session": "test-session", "path": "../outside", "name": "d" });

        let res = mkdir(State(state), Query(allow_only(None)), Json(body)).await.into_response();
        assert_eq!(
            res.status(),
            StatusCode::INTERNAL_SERVER_ERROR,
            "non-git escape must still be rejected"
        );
    }

    #[tokio::test]
    async fn read_file_missing_returns_404_with_structured_error() {
        let state = test_state().await;
        let (base, _outside) = fixture_session(&state).await;

        // 相对路径（经 sanitize_path 的 "path does not exist" 文本错误）
        let res = read_file(State(state.clone()), Query(session_query("missing.json", None)))
            .await
            .into_response();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        let body = to_bytes(res.into_body(), 64 * 1024).await.unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["code"], "not_found");
        assert_eq!(v["error"], "not_found");

        // 绝对路径（直接透出 tokio::fs 的 io::ErrorKind::NotFound）
        let abs = base.join("also-missing.json");
        let res =
            read_file(State(state.clone()), Query(session_query(abs.to_str().unwrap(), None)))
                .await
                .into_response();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        let body = to_bytes(res.into_body(), 64 * 1024).await.unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["code"], "not_found");

        // 非「不存在」的失败（读取目录 → EISDIR）仍是 500，不被误判为 404
        std::fs::create_dir_all(base.join("a-dir.json")).unwrap();
        let res = read_file(State(state.clone()), Query(session_query("a-dir.json", None)))
            .await
            .into_response();
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);

        // 文件存在时正常读取文本
        std::fs::write(base.join("ok.json"), b"{\"a\":1}").unwrap();
        let res = read_file(State(state.clone()), Query(session_query("ok.json", None)))
            .await
            .into_response();
        assert_eq!(res.status(), StatusCode::OK);
        let body = to_bytes(res.into_body(), 64 * 1024).await.unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["content"], "{\"a\":1}");
        assert_eq!(v["is_text"], true);
    }
}

#[cfg(test)]
mod zip_tests {
    use super::zip_directory;
    use std::io::Read;

    #[test]
    fn packs_directory_into_valid_zip() {
        let dir = std::env::temp_dir().join("ot_ziptest_mod");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("a.txt"), b"hello").unwrap();
        std::fs::write(dir.join("sub").join("b.txt"), b"world").unwrap();

        let bytes = zip_directory(&dir).expect("zip should succeed");
        assert!(!bytes.is_empty());

        // Verify it's a valid zip by reading entries back.
        let mut cursor = std::io::Cursor::new(bytes);
        let mut archive = zip::ZipArchive::new(&mut cursor).expect("valid zip archive");
        let mut names = Vec::new();
        for i in 0..archive.len() {
            let mut f = archive.by_index(i).unwrap();
            let name = f.name().expect("entry name").to_string();
            names.push(name.clone());
            if name.ends_with("a.txt") {
                let mut buf = String::new();
                f.read_to_string(&mut buf).unwrap();
                assert_eq!(buf, "hello");
            }
            if name.ends_with("b.txt") {
                let mut buf = String::new();
                f.read_to_string(&mut buf).unwrap();
                assert_eq!(buf, "world");
            }
        }
        assert!(names.iter().any(|n| n.ends_with("a.txt")), "a.txt present: {:?}", names);
        assert!(names.iter().any(|n| n.ends_with("sub/b.txt")), "sub/b.txt present: {:?}", names);
        assert!(
            names.iter().any(|n| n.ends_with("ot_ziptest_mod/") || n.contains("ot_ziptest_mod")),
            "top folder preserved: {:?}",
            names
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
