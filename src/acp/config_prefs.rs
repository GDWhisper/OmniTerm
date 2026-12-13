use agent_client_protocol::schema::v1::{
    SessionConfigKind, SessionConfigOption, SessionConfigOptionCategory, SessionConfigSelectOptions,
};
use sqlx::SqlitePool;

/// 配置偏好持久化的 DB 句柄。由 `AcpClient::attach_config_prefs` 绑定，
/// 仅在实际会话注册点（create-session / load restore）设置；能力探针不绑定 →
/// 写入与恢复均为 no-op。
#[derive(Clone)]
pub struct ConfigPrefsHandle {
    pub db: SqlitePool,
    pub db_session_id: String,
    pub agent_id: String,
}

/// 会话级 / agent 级配置值的体积上限。值来自 agent 上报的 `currentValue` 或 WS 帧
/// （长度由外部决定），条数有界不等于体积有界（P1 案例 2）。三条写路径
/// （`save_session_config` / `save_agent_pref` / `pin_session_config`）共用本收口：
/// 超限**放弃写入**而不截断（截断后的模型 id 会让后续 restore 下发非法值）。
pub const MAX_CONFIG_VALUE_BYTES: usize = 4 * 1024;

/// 值体积闸门（单一收口，P1：上限 + 超限策略 + 单测）。
fn value_within_cap(config_id: &str, value: &str) -> bool {
    if value.len() > MAX_CONFIG_VALUE_BYTES {
        tracing::warn!(
            config_id = %config_id,
            size = value.len(),
            cap = MAX_CONFIG_VALUE_BYTES,
            "config value exceeds cap; skipping persist"
        );
        return false;
    }
    true
}

/// 会话级：记录单个会话内用户主动 set 过的配置（restore 时优先覆盖 agent 级）。
pub async fn save_session_config(
    db: &SqlitePool,
    session_id: &str,
    config_id: &str,
    value: &str,
) -> Result<(), sqlx::Error> {
    if !value_within_cap(config_id, value) {
        return Ok(());
    }
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        "INSERT INTO session_config_options (session_id, config_id, value, updated_at) \
         VALUES (?, ?, ?, ?) \
         ON CONFLICT(session_id, config_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(session_id)
    .bind(config_id)
    .bind(value)
    .bind(&now)
    .execute(db)
    .await?;
    Ok(())
}

/// agent 级：记录用户为该 agent 设过的配置（新建/恢复会话的默认值）。
pub async fn save_agent_pref(
    db: &SqlitePool,
    agent_id: &str,
    config_id: &str,
    value: &str,
) -> Result<(), sqlx::Error> {
    if !value_within_cap(config_id, value) {
        return Ok(());
    }
    let now = chrono::Utc::now().to_rfc3339();
    sqlx::query(
        "INSERT INTO agent_config_preferences (agent_id, config_id, value, updated_at) \
         VALUES (?, ?, ?, ?) \
         ON CONFLICT(agent_id, config_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(agent_id)
    .bind(config_id)
    .bind(value)
    .bind(&now)
    .execute(db)
    .await?;
    Ok(())
}

/// 会话级锚定的写入策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PinPolicy {
    /// 已有行一律保留（用户选过 / 更早锚定过）。默认策略。
    OnlyIfAbsent,
    /// 覆盖已有行：仅当存储值**已不被 agent 接受**（见
    /// [`RestoreReport::model_invalidated`]）时使用——否则该会话会永远停在 agent
    /// 全局默认（漂移固化），而旧值本身已经不可用。
    Overwrite,
}

/// 会话级锚定的结果（三分而非 `bool`：调用方要能区分「已有行」与「值被拒」）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PinOutcome {
    /// 新写入（本会话原先没有该配置项）。
    Inserted,
    /// 已有行按 [`PinPolicy::OnlyIfAbsent`] 保留原值。
    Exists,
    /// 已有行按 [`PinPolicy::Overwrite`] 改写。
    Replaced,
    /// 值超 [`MAX_CONFIG_VALUE_BYTES`]，放弃写入（不截断）。
    TooLarge,
}

/// 会话级锚定：把 agent 当前上报的模型固定下来。
///
/// 与 [`save_session_config`] 的差别是默认 `DO NOTHING`——用于「会话开始时把 agent
/// 当前模型固定下来」：用户主动 set 过的行（以及更早锚定的行）永不被覆盖。只有
/// 存储值已失效（`PinPolicy::Overwrite`，restore 报告该值不再被 agent 接受）才改写，
/// 因为旧值已不可用，不覆盖等于把会话永久钉在 agent 全局默认。
pub async fn pin_session_config(
    db: &SqlitePool,
    session_id: &str,
    config_id: &str,
    value: &str,
    policy: PinPolicy,
) -> Result<PinOutcome, sqlx::Error> {
    if !value_within_cap(config_id, value) {
        return Ok(PinOutcome::TooLarge);
    }
    let now = chrono::Utc::now().to_rfc3339();
    let sql = match policy {
        PinPolicy::OnlyIfAbsent => {
            "INSERT INTO session_config_options (session_id, config_id, value, updated_at) \
             VALUES (?, ?, ?, ?) \
             ON CONFLICT(session_id, config_id) DO NOTHING"
        }
        PinPolicy::Overwrite => {
            "INSERT INTO session_config_options (session_id, config_id, value, updated_at) \
             VALUES (?, ?, ?, ?) \
             ON CONFLICT(session_id, config_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
        }
    };
    let result = sqlx::query(sql)
        .bind(session_id)
        .bind(config_id)
        .bind(value)
        .bind(&now)
        .execute(db)
        .await?;
    Ok(if result.rows_affected() > 0 {
        match policy {
            PinPolicy::OnlyIfAbsent => PinOutcome::Inserted,
            PinPolicy::Overwrite => PinOutcome::Replaced,
        }
    } else {
        PinOutcome::Exists
    })
}

pub async fn list_session_configs(
    db: &SqlitePool,
    session_id: &str,
) -> Result<Vec<(String, String)>, sqlx::Error> {
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT config_id, value FROM session_config_options WHERE session_id = ?")
            .bind(session_id)
            .fetch_all(db)
            .await?;
    Ok(rows)
}

pub async fn list_agent_prefs(
    db: &SqlitePool,
    agent_id: &str,
) -> Result<Vec<(String, String)>, sqlx::Error> {
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT config_id, value FROM agent_config_preferences WHERE agent_id = ?")
            .bind(agent_id)
            .fetch_all(db)
            .await?;
    Ok(rows)
}

/// 删除会话时清理其会话级配置行（SQLx 默认开启 `foreign_keys`，`ON DELETE CASCADE`
/// 本会覆盖，这里显式清理作防御性兜底，与 `chat_messages` 的删除模式一致）。
pub async fn clear_session_configs(db: &SqlitePool, session_id: &str) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM session_config_options WHERE session_id = ?")
        .bind(session_id)
        .execute(db)
        .await?;
    Ok(())
}

/// 删除单个会话级配置行（`config_id` 维度）。用于清理**过期**行：agent 已移除该
/// 配置项、或其当前选项集合已不接受该值——留着它会让 `pin_session_config` 的
/// `DO NOTHING` 把「agent 已作废的旧值」误判成「用户已锚定」，会话模型从此永久
/// 停在 agent 全局默认（正是锚定机制要修的漂移，却被锚定固化）。
pub async fn delete_session_config(
    db: &SqlitePool,
    session_id: &str,
    config_id: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM session_config_options WHERE session_id = ? AND config_id = ?")
        .bind(session_id)
        .bind(config_id)
        .execute(db)
        .await?;
    Ok(())
}

/// 删除 agent 时清理其全局偏好行。
pub async fn clear_agent_prefs(db: &SqlitePool, agent_id: &str) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM agent_config_preferences WHERE agent_id = ?")
        .bind(agent_id)
        .execute(db)
        .await?;
    Ok(())
}

/// 快照体积上限。正常 configOptions 数组几 KB 内；超限视为异常 agent 行为，
/// 跳过持久化（只影响已结束会话的只读展示，活会话不受影响）。防无界写入（P1 红线）。
pub const MAX_CONFIG_SNAPSHOT_BYTES: usize = 64 * 1024;

/// 持久化最后一次已知的完整配置选项快照（ACP §12.5 全量状态语义：每次整体覆盖）。
/// 空集合跳过——快照只增不删，空集多见于未绑定句柄 / agent 未返回配置的中间态，
/// 覆写会抹掉上次已知状态。失败仅 warn，不阻断配置生效。
pub async fn persist_config_snapshot(handle: &ConfigPrefsHandle, options: &[SessionConfigOption]) {
    if options.is_empty() {
        return;
    }
    let Ok(json) = serde_json::to_string(options) else {
        tracing::warn!("serialize config options snapshot failed");
        return;
    };
    if json.len() > MAX_CONFIG_SNAPSHOT_BYTES {
        tracing::warn!(size = json.len(), "config options snapshot exceeds cap; skipping persist");
        return;
    }
    if let Err(e) = sqlx::query("UPDATE sessions SET config_options_json = ? WHERE id = ?")
        .bind(&json)
        .bind(&handle.db_session_id)
        .execute(&handle.db)
        .await
    {
        tracing::warn!("save config options snapshot failed: {}", e);
    }
}

/// 读取快照，反序列化回 ACP 类型后以 JSON Value 返回。逐元素解析、跳过无效项
/// （镜像 crate `VecSkipError` 的宽松语义，§8：schema 漂移的旧元素不阻断其余项）。
/// `None` = 未持久化过 / 反序列化失败，调用方按「无快照」处理。
pub async fn load_config_snapshot(db: &SqlitePool, session_id: &str) -> Option<serde_json::Value> {
    let row = sqlx::query_as::<_, (Option<String>,)>(
        "SELECT config_options_json FROM sessions WHERE id = ?",
    )
    .bind(session_id)
    .fetch_optional(db)
    .await
    .ok()
    .flatten()?;
    let json = row.0?;
    let values: Vec<serde_json::Value> = serde_json::from_str(&json).ok()?;
    let opts: Vec<SessionConfigOption> =
        values.into_iter().filter_map(|v| serde_json::from_value(v).ok()).collect();
    if opts.is_empty() {
        return None;
    }
    serde_json::to_value(&opts).ok()
}

/// 校验恢复值是否合法（§8 多实现兼容：以 agent 当前下发的配置集合为准）：
/// - Boolean：值必须为 `"true"` / `"false"`。
/// - Select：扁平化 `Ungrouped` / `Grouped` 两种形态匹配 `value`；
///   options 为空（agent 未提供选项列表）时**放行**——不能因信息缺失阻断恢复。
///
/// 返回 `false` 的项在 restore 时跳过，不发给 agent。
pub fn validate_config_value(opt: &SessionConfigOption, value: &str) -> bool {
    match &opt.kind {
        SessionConfigKind::Boolean(_) => value == "true" || value == "false",
        SessionConfigKind::Select(sel) => match &sel.options {
            SessionConfigSelectOptions::Ungrouped(opts) => {
                if opts.is_empty() {
                    return true;
                }
                opts.iter().any(|o| o.value.0.as_ref() == value)
            }
            SessionConfigSelectOptions::Grouped(groups) => {
                let mut any = false;
                for g in groups {
                    for o in &g.options {
                        any = true;
                        if o.value.0.as_ref() == value {
                            return true;
                        }
                    }
                }
                // 所有 group 的 options 均为空 → 放行。
                !any
            }
            // §8：未知 options 形态（协议扩展）不恢复该值。
            _ => false,
        },
        // §8：未知配置 kind（协议扩展）不恢复该值。
        _ => false,
    }
}

/// 恢复结果。语义只关于「能否据此锚定模型」，**不反映偏好行是否存在**：
/// 「没有可恢复偏好」（新建会话 / 升级前旧会话）与「偏好已全部下发」一样都能安全锚定
/// ——那两类会话恰恰最需要补锚定，把「无事可做」判成跳过会让锚定永不执行。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestoreOutcome {
    /// agent 配置集合可信、恢复动作未超时（含「无需执行任何动作」）。
    Completed,
    /// agent 尚未上报 `config_options`（缓存为空）：信息缺失，不能据此锚定。
    NoAgentConfig,
    /// 无 prefs 句柄（能力探针会话）：无偏好可恢复，也无从锚定。
    NoHandle,
    /// 恢复整体超时：缓存可能是恢复前的（= agent 全局默认）值。
    TimedOut,
    /// 读库失败：既不能确认缓存可用，也不能当成「无偏好」静默关掉锚定。
    PrefsReadFailed,
}

impl RestoreOutcome {
    /// 只有缓存可信且未超时才允许继续 `pin_current_model`。
    pub fn allows_pin(self) -> bool {
        matches!(self, RestoreOutcome::Completed)
    }
}

/// 恢复结果判定（纯函数：门控语义单点定义，避免调用方各自解读）。
pub fn restore_outcome(agent_config_present: bool, timed_out: bool) -> RestoreOutcome {
    if !agent_config_present {
        RestoreOutcome::NoAgentConfig
    } else if timed_out {
        RestoreOutcome::TimedOut
    } else {
        RestoreOutcome::Completed
    }
}

/// 恢复动作：由 [`plan_restore`] 根据 agent **当前**配置集合判定。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RestoreAction {
    /// 下发该值（会话级写回，不提升为 agent 级）。
    Apply { config_id: String, value: String },
    /// 删除该会话级行：agent 已不提供该配置项（彻底移除，留着只会挡住后续锚定）。
    DropStale { config_id: String },
    /// 不删不下发：值暂时不被接受，但配置项仍在。agent 的选项集合是运行期可变的
    /// （模型下线、配额/认证收窄、grouped 未枚举完），删行会永久丢掉用户的选择，
    /// 而留着它，选项恢复后仍能还原。
    SkipInvalid { config_id: String },
}

/// 把「合并后的偏好 + agent 当前配置集合」翻译成恢复动作序列（纯函数，便于单测）。
///
/// 规则（§8）：`config_id` 不在当前集合 → 删行（agent 已彻底移除该项）；
/// 值不过 [`validate_config_value`] → **不删不下发**（选项集合运行期可变，删行等于
/// 丢掉用户选择，理由见 [`RestoreAction::SkipInvalid`]）；其余 → 下发。
/// 调用方必须保证 `options` 非空：缓存为空说明 agent 尚未上报配置，此时任何判定都基于
/// 「信息缺失」而非「agent 已移除」，故本函数返回空（调用方按 `NoAgentConfig` 跳过）。
pub fn plan_restore(
    merged: Vec<(String, String)>,
    options: &[SessionConfigOption],
) -> Vec<RestoreAction> {
    if options.is_empty() {
        return Vec::new();
    }
    let mut actions = Vec::with_capacity(merged.len());
    for (config_id, value) in merged {
        match options.iter().find(|o| o.id.0.as_ref() == config_id) {
            Some(opt) if validate_config_value(opt, &value) => {
                actions.push(RestoreAction::Apply { config_id, value });
            }
            Some(_) => actions.push(RestoreAction::SkipInvalid { config_id }),
            None => actions.push(RestoreAction::DropStale { config_id }),
        }
    }
    actions
}

/// 恢复结果报告：门控（`outcome`）+ 锚定修正信号（`model_invalidated`）。
///
/// 两者必须分开：`outcome` 只回答「缓存可不可信」，`model_invalidated` 回答「会话级
/// 模型行的旧值是否已作废」。后者不为真时锚定必须让位于已有行（用户选择/更早锚定）；
/// 为真时允许覆盖——旧值已不可用，不覆盖等于把会话永久钉在 agent 全局默认。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RestoreReport {
    pub outcome: RestoreOutcome,
    pub model_invalidated: bool,
}

impl RestoreReport {
    /// 只有缓存可信且未超时才允许继续 `pin_current_model`。
    pub fn allows_pin(self) -> bool {
        self.outcome.allows_pin()
    }
}

/// `SkipInvalid` 的项里是否包含当前模型项（决定锚定是否允许覆盖已有行）。
pub fn model_row_invalidated(actions: &[RestoreAction], model_config_id: Option<&str>) -> bool {
    let Some(model_id) = model_config_id else {
        return false;
    };
    actions
        .iter()
        .any(|a| matches!(a, RestoreAction::SkipInvalid { config_id } if config_id == model_id))
}

/// 选出「模型」配置项。
///
/// 先按历史约定 `id == "model"`（当前所有内置 agent 都用这个 id）。其次才用 ACP
/// §12.3 的语义字段 `category == Model` 兜底——注意协议明写「类别仅用于 UX，
/// MUST NOT 影响正确性」，故兜底**只在候选唯一时**采用：
/// - `category` 是可选字段，旧实现可能不填；
/// - 个别实现会把模型参数（如 qoder 的 `reasoning_effort`）也标成 `Model`，
///   多命中时无法判断哪个才是模型 → 放弃锚定优于错锚（验收点「不漂移」宁可
///   退化为「跟全局默认」，也不能把错误项写成会话级永久覆盖）。
/// - 兜底还要求 kind 为 `Select`（模型选择本身是枚举选项；Boolean/未知扩展形态
///   即使被标成 `Model` 也不能当模型用，见 [`current_config_value`]）。
pub fn find_model_option(options: &[SessionConfigOption]) -> Option<&SessionConfigOption> {
    if let Some(by_id) = options.iter().find(|o| o.id.0.as_ref() == "model") {
        return Some(by_id);
    }
    let mut candidates = options.iter().filter(|o| {
        matches!(&o.category, Some(SessionConfigOptionCategory::Model))
            && matches!(o.kind, SessionConfigKind::Select(_))
    });
    let first = candidates.next()?;
    if candidates.next().is_some() {
        tracing::warn!(
            "multiple config options claim category=Model; skipping model pin (ambiguous)"
        );
        return None;
    }
    Some(first)
}

/// 取配置项当前值，序列化口径与 [`crate::acp::client::AcpClient::set_config_option`]
/// 的 `value` 参数一致：Select → value id 字符串，Boolean → `"true"` / `"false"`。
/// 未知 kind（协议扩展）→ `None`，调用方跳过。
pub fn current_config_value(opt: &SessionConfigOption) -> Option<String> {
    match &opt.kind {
        SessionConfigKind::Select(sel) => Some(sel.current_value.0.as_ref().to_string()),
        SessionConfigKind::Boolean(b) => {
            Some(if b.current_value { "true" } else { "false" }.to_string())
        }
        _ => None,
    }
}

/// 合并 agent 级偏好与会话级覆盖为恢复项列表。会话级同名 `config_id`
/// 覆盖 agent 级；其余项保留。返回顺序：agent 项在前、session 独有项追加在后。
pub fn merge_prefs(
    agent: Vec<(String, String)>,
    session: Vec<(String, String)>,
) -> Vec<(String, String)> {
    let mut out = agent;
    for (k, v) in session {
        if let Some(existing) = out.iter_mut().find(|(ek, _)| ek == &k) {
            existing.1 = v;
        } else {
            out.push((k, v));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::schema::v1::{
        SessionConfigOption, SessionConfigSelectGroup, SessionConfigSelectOption,
        SessionConfigSelectOptions,
    };
    use sqlx::sqlite::SqlitePoolOptions;

    fn select_option(
        opt_id: &str,
        name: &str,
        current: &str,
        values: &[&str],
    ) -> SessionConfigOption {
        SessionConfigOption::select(
            opt_id.to_string(),
            name.to_string(),
            current.to_string(),
            SessionConfigSelectOptions::Ungrouped(
                values
                    .iter()
                    .map(|v| SessionConfigSelectOption::new(v.to_string(), v.to_string()))
                    .collect(),
            ),
        )
    }

    fn grouped_option(
        opt_id: &str,
        name: &str,
        current: &str,
        groups: &[(&str, &[&str])],
    ) -> SessionConfigOption {
        SessionConfigOption::select(
            opt_id.to_string(),
            name.to_string(),
            current.to_string(),
            SessionConfigSelectOptions::Grouped(
                groups
                    .iter()
                    .map(|(g, values)| {
                        SessionConfigSelectGroup::new(
                            g.to_string(),
                            g.to_string(),
                            values
                                .iter()
                                .map(|v| {
                                    SessionConfigSelectOption::new(v.to_string(), v.to_string())
                                })
                                .collect(),
                        )
                    })
                    .collect(),
            ),
        )
    }

    #[test]
    fn validate_boolean() {
        let opt = SessionConfigOption::boolean("thought_level", "Thinking", false);
        assert!(validate_config_value(&opt, "true"));
        assert!(validate_config_value(&opt, "false"));
        assert!(!validate_config_value(&opt, "yes"));
        assert!(!validate_config_value(&opt, ""));
        assert!(!validate_config_value(&opt, "1"));
    }

    #[test]
    fn validate_select_ungrouped() {
        let opt = select_option("model", "Model", "claude", &["claude", "gpt", "gemini"]);
        assert!(validate_config_value(&opt, "claude"));
        assert!(validate_config_value(&opt, "gemini"));
        assert!(!validate_config_value(&opt, "llama"));
        assert!(!validate_config_value(&opt, ""));
    }

    #[test]
    fn validate_select_grouped_flat() {
        let opt = grouped_option(
            "model",
            "Model",
            "claude",
            &[("Anthropic", &["claude", "opus"]), ("OpenAI", &["gpt"])],
        );
        assert!(validate_config_value(&opt, "claude"));
        assert!(validate_config_value(&opt, "opus"));
        assert!(validate_config_value(&opt, "gpt"));
        assert!(!validate_config_value(&opt, "llama"));
    }

    #[test]
    fn validate_empty_options_passes_through() {
        // options 为空 → 放行（§8 兜底：不因信息缺失阻断恢复）。
        let opt = SessionConfigOption::select(
            "model",
            "Model",
            "claude",
            SessionConfigSelectOptions::Ungrouped(Vec::new()),
        );
        assert!(validate_config_value(&opt, "anything"));

        let opt = SessionConfigOption::select(
            "model",
            "Model",
            "claude",
            SessionConfigSelectOptions::Grouped(Vec::new()),
        );
        assert!(validate_config_value(&opt, "anything"));
    }

    #[test]
    fn merge_session_overrides_agent() {
        let agent = vec![
            ("model".to_string(), "claude".to_string()),
            ("mode".to_string(), "plan".to_string()),
        ];
        let session = vec![
            ("model".to_string(), "gpt".to_string()),
            ("thought_level".to_string(), "high".to_string()),
        ];
        let merged = merge_prefs(agent, session);
        assert_eq!(merged.len(), 3);
        assert_eq!(merged[0], ("model".to_string(), "gpt".to_string())); // 覆盖
        assert_eq!(merged[1], ("mode".to_string(), "plan".to_string())); // agent 独有保留
        assert!(merged.contains(&("thought_level".to_string(), "high".to_string()))); // session 独有追加
    }

    #[test]
    fn merge_prefs_order_independent() {
        let agent = vec![("a".to_string(), "1".to_string())];
        let session = vec![("a".to_string(), "2".to_string())];
        let merged = merge_prefs(agent, session);
        assert_eq!(merged, vec![("a".to_string(), "2".to_string())]);
    }

    async fn test_pool() -> SqlitePool {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .expect("memory pool");
        sqlx::migrate!("./migrations").run(&pool).await.expect("migrations");
        // SQLx 默认开启 foreign_keys（ON DELETE CASCADE 生效），预置父行满足 FK。
        // 顺序：agents → projects → sessions（sessions.agent_id 与 project_id 均为 FK）。
        let now = chrono::Utc::now().to_rfc3339();
        sqlx::query(
            "INSERT INTO agents (id, display_name, command, args, env, created_at, updated_at) \
             VALUES ('agent1', 'Test Agent', 'echo', '[]', '[]', ?, ?)",
        )
        .bind(&now)
        .bind(&now)
        .execute(&pool)
        .await
        .expect("agent row");
        sqlx::query(
            "INSERT INTO projects (id, name, path, created_at) VALUES ('p1', 'p1', '/tmp', ?)",
        )
        .bind(&now)
        .execute(&pool)
        .await
        .expect("project row");
        for sid in ["s1", "s2"] {
            sqlx::query(
                "INSERT INTO sessions (id, project_id, workspace_path, created_at, runtime_kind, agent_id) \
                 VALUES (?, 'p1', '/tmp', ?, 'acp', 'agent1')",
            )
            .bind(sid)
            .bind(&now)
            .execute(&pool)
            .await
            .expect("session row");
        }
        pool
    }

    #[test]
    fn find_model_option_requires_unambiguous_candidate() {
        let mut model = select_option("model", "Model", "claude", &["claude", "gpt"]);
        model.category = Some(SessionConfigOptionCategory::Model);
        let mut reasoning =
            select_option("reasoning_effort", "Reasoning Effort", "high", &["low", "high"]);
        // 个别实现会把模型参数也标成 Model——不能因此抢走真正的 model。
        reasoning.category = Some(SessionConfigOptionCategory::Model);
        let mode = select_option("mode", "Mode", "plan", &["plan", "auto"]);

        let opts = [reasoning.clone(), model, mode];
        assert_eq!(find_model_option(&opts).map(|o| o.id.0.as_ref()), Some("model"));

        // 2) 无 id 命中且 category 候选唯一 → 兜底采用。
        let mut vendor = select_option("vendor_model", "Model", "claude", &["claude"]);
        vendor.category = Some(SessionConfigOptionCategory::Model);
        let plain_mode = select_option("mode", "Mode", "auto", &["auto"]);
        assert_eq!(
            find_model_option(&[vendor, plain_mode]).map(|o| o.id.0.as_ref()),
            Some("vendor_model")
        );

        // 3) 多个 category==Model 候选（qoder 把 reasoning_effort 也标 Model）→ 歧义，放弃
        //    锚定：错锚比不锚更糟（会把错误项写成会话级永久覆盖）。
        let mut alpha = select_option("alpha", "Alpha", "x", &["x"]);
        alpha.category = Some(SessionConfigOptionCategory::Model);
        let mut beta = select_option("beta", "Beta", "y", &["y"]);
        beta.category = Some(SessionConfigOptionCategory::Model);
        assert!(find_model_option(&[alpha, beta]).is_none());

        // 4) Boolean 即使被标 Model 也不能当模型（模型选择是枚举）。
        let mut flag = SessionConfigOption::boolean("big_model", "Big Model", true);
        flag.category = Some(SessionConfigOptionCategory::Model);
        assert!(find_model_option(&[flag]).is_none());

        // 5) 两者都没有 → 不锚定（能力缺失即 no-op）。
        assert!(find_model_option(&[select_option("mode", "Mode", "auto", &["auto"])]).is_none());
    }

    #[test]
    fn restore_outcome_gate_needs_only_a_trustworthy_cache() {
        // 门控只问「agent 配置集合可信 + 未超时」：偏好行是否存在与锚定无关。
        // 新建会话 / 升级前旧会话都是「没有偏好行」的形态，恰恰最需要补锚定——
        // 把「无事可做」判成跳过会让锚定永不执行（回归即此处）。
        assert!(restore_outcome(true, false).allows_pin());
        assert!(!restore_outcome(false, false).allows_pin());
        assert!(!restore_outcome(true, true).allows_pin());
        assert!(!RestoreOutcome::PrefsReadFailed.allows_pin());
        assert!(!RestoreOutcome::NoAgentConfig.allows_pin());
    }

    #[test]
    fn plan_restore_applies_valid_and_drops_stale_rows() {
        let model = select_option("model", "Model", "claude", &["claude", "gpt"]);
        let mode = select_option("mode", "Mode", "plan", &["plan", "auto"]);
        let opts = [model, mode];
        let merged = vec![
            ("model".to_string(), "gpt".to_string()),
            // 值已不在 agent 当前选项内 → 保行不下发（选项集合运行期可变，删行会丢用户选择）。
            ("mode".to_string(), "orphaned-value".to_string()),
            // agent 已彻底移除该项 → 删行。
            ("gone".to_string(), "x".to_string()),
        ];
        assert_eq!(
            plan_restore(merged, &opts),
            vec![
                RestoreAction::Apply { config_id: "model".to_string(), value: "gpt".to_string() },
                RestoreAction::SkipInvalid { config_id: "mode".to_string() },
                RestoreAction::DropStale { config_id: "gone".to_string() },
            ]
        );

        // 缓存为空 = agent 尚未上报（信息缺失）→ 既不下发也不删行。
        assert!(plan_restore(vec![("model".to_string(), "gpt".to_string())], &[]).is_empty());
    }

    #[tokio::test]
    async fn pin_session_config_rejects_oversized_value() {
        let pool = test_pool().await;
        let huge = "m".repeat(MAX_CONFIG_VALUE_BYTES + 1);
        assert_eq!(
            pin_session_config(&pool, "s1", "model", &huge, PinPolicy::OnlyIfAbsent).await.unwrap(),
            PinOutcome::TooLarge
        );
        assert!(list_session_configs(&pool, "s1").await.unwrap().is_empty());

        // 用户主动 set（WS 帧路径）同样受同一间门约束（单一收口）。
        save_session_config(&pool, "s1", "model", &huge).await.unwrap();
        save_agent_pref(&pool, "agent1", "model", &huge).await.unwrap();
        assert!(list_session_configs(&pool, "s1").await.unwrap().is_empty());
        assert!(list_agent_prefs(&pool, "agent1").await.unwrap().is_empty());

        // 恰好在上限内 → 正常写入（边界不误杀）。
        let at_cap = "m".repeat(MAX_CONFIG_VALUE_BYTES);
        assert_eq!(
            pin_session_config(&pool, "s1", "model", &at_cap, PinPolicy::OnlyIfAbsent)
                .await
                .unwrap(),
            PinOutcome::Inserted
        );
    }

    #[tokio::test]
    async fn delete_session_config_frees_the_row_for_re_pinning() {
        let pool = test_pool().await;
        save_session_config(&pool, "s1", "model", "removed-model").await.unwrap();
        assert_eq!(
            pin_session_config(&pool, "s1", "model", "claude", PinPolicy::OnlyIfAbsent)
                .await
                .unwrap(),
            PinOutcome::Exists
        );
        delete_session_config(&pool, "s1", "model").await.unwrap();
        assert_eq!(
            pin_session_config(&pool, "s1", "model", "claude", PinPolicy::OnlyIfAbsent)
                .await
                .unwrap(),
            PinOutcome::Inserted
        );
        assert_eq!(
            list_session_configs(&pool, "s1").await.unwrap(),
            vec![("model".to_string(), "claude".to_string())]
        );
    }

    #[tokio::test]
    async fn pin_overwrite_policy_reanchors_an_invalidated_model_row() {
        let pool = test_pool().await;
        save_session_config(&pool, "s1", "model", "retired-model").await.unwrap();
        // 默认策略：让位于已有行（可能是用户主动选的）。
        assert_eq!(
            pin_session_config(&pool, "s1", "model", "claude", PinPolicy::OnlyIfAbsent)
                .await
                .unwrap(),
            PinOutcome::Exists
        );
        // 存储值已被 agent 作废（restore 报 model_invalidated）→ 允许覆盖，否则会话
        // 会永久钉在 agent 全局默认。
        assert_eq!(
            pin_session_config(&pool, "s1", "model", "claude", PinPolicy::Overwrite).await.unwrap(),
            PinOutcome::Replaced
        );
        assert_eq!(
            list_session_configs(&pool, "s1").await.unwrap(),
            vec![("model".to_string(), "claude".to_string())]
        );
    }

    #[test]
    fn model_row_invalidated_only_for_the_model_option() {
        let model = select_option("model", "Model", "claude", &["claude"]);
        let opts = [model];
        let actions = plan_restore(
            vec![
                ("model".to_string(), "retired".to_string()),
                ("mode".to_string(), "x".to_string()),
            ],
            &opts,
        );
        assert!(model_row_invalidated(&actions, Some("model")));
        // 其它配置项作废不触发模型重锚（mode 本身已不在集合 → DropStale）。
        assert!(!model_row_invalidated(&actions, Some("mode")));
        assert!(!model_row_invalidated(&actions, None));
        // 值仍被接受（Apply）时不算作废。
        let valid = plan_restore(vec![("model".to_string(), "claude".to_string())], &opts);
        assert!(!model_row_invalidated(&valid, Some("model")));
    }

    #[tokio::test]
    async fn sqlx_pool_enables_foreign_keys_pragma() {
        // 生产与测试同用 `SqlitePoolOptions::connect`：依赖 CASCADE 的清理路径（以及
        // config_prefs::clear_* 的「防御性兜底」注释）都以本前提为真。
        let pool = test_pool().await;
        let (on,): (i64,) = sqlx::query_as("PRAGMA foreign_keys").fetch_one(&pool).await.unwrap();
        assert_eq!(on, 1, "SQLx 默认应开启 foreign_keys");
    }

    #[test]
    fn current_config_value_matches_set_config_option_wire_format() {
        let sel = select_option("model", "Model", "claude", &["claude"]);
        assert_eq!(current_config_value(&sel).as_deref(), Some("claude"));

        let on = SessionConfigOption::boolean("sandbox", "Sandbox", true);
        assert_eq!(current_config_value(&on).as_deref(), Some("true"));
        let off = SessionConfigOption::boolean("sandbox", "Sandbox", false);
        assert_eq!(current_config_value(&off).as_deref(), Some("false"));
    }

    #[tokio::test]
    async fn pin_session_config_never_overwrites_an_existing_row() {
        let pool = test_pool().await;
        // 用户主动设置过 → 锚定必须让位。
        save_session_config(&pool, "s1", "model", "user-choice").await.unwrap();
        assert_eq!(
            pin_session_config(&pool, "s1", "model", "agent-default", PinPolicy::OnlyIfAbsent)
                .await
                .unwrap(),
            PinOutcome::Exists
        );
        assert_eq!(
            list_session_configs(&pool, "s1").await.unwrap(),
            vec![("model".to_string(), "user-choice".to_string())]
        );

        // 尚无记录 → 写入；再次锚定不重复、不改写。
        assert_eq!(
            pin_session_config(&pool, "s1", "mode", "plan", PinPolicy::OnlyIfAbsent).await.unwrap(),
            PinOutcome::Inserted
        );
        assert_eq!(
            pin_session_config(&pool, "s1", "mode", "auto", PinPolicy::OnlyIfAbsent).await.unwrap(),
            PinOutcome::Exists
        );
        let mut rows = list_session_configs(&pool, "s1").await.unwrap();
        rows.sort();
        assert_eq!(
            rows,
            vec![
                ("mode".to_string(), "plan".to_string()),
                ("model".to_string(), "user-choice".to_string()),
            ]
        );
        // 会话隔离。
        assert!(list_session_configs(&pool, "s2").await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn session_config_roundtrip_and_isolation() {
        let pool = test_pool().await;
        save_session_config(&pool, "s1", "model", "claude").await.unwrap();
        save_session_config(&pool, "s2", "model", "gpt").await.unwrap();

        assert_eq!(
            list_session_configs(&pool, "s1").await.unwrap(),
            vec![("model".to_string(), "claude".to_string())]
        );
        assert_eq!(
            list_session_configs(&pool, "s2").await.unwrap(),
            vec![("model".to_string(), "gpt".to_string())]
        );

        // 同 key 二次 save 覆盖（upsert），不产生重复行。
        save_session_config(&pool, "s1", "model", "opus").await.unwrap();
        let rows = list_session_configs(&pool, "s1").await.unwrap();
        assert_eq!(rows, vec![("model".to_string(), "opus".to_string())]);

        clear_session_configs(&pool, "s1").await.unwrap();
        assert!(list_session_configs(&pool, "s1").await.unwrap().is_empty());
        // 清空不影响其他会话。
        assert_eq!(list_session_configs(&pool, "s2").await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn agent_prefs_roundtrip_and_clear() {
        let pool = test_pool().await;
        save_agent_pref(&pool, "agent1", "mode", "plan").await.unwrap();
        save_agent_pref(&pool, "agent1", "model", "claude").await.unwrap();

        let mut rows = list_agent_prefs(&pool, "agent1").await.unwrap();
        rows.sort();
        assert_eq!(
            rows,
            vec![
                ("mode".to_string(), "plan".to_string()),
                ("model".to_string(), "claude".to_string()),
            ]
        );

        clear_agent_prefs(&pool, "agent1").await.unwrap();
        assert!(list_agent_prefs(&pool, "agent1").await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn config_snapshot_roundtrip_overwrite_and_skip_empty() {
        let pool = test_pool().await;
        let handle = ConfigPrefsHandle {
            db: pool.clone(),
            db_session_id: "s1".into(),
            agent_id: "agent1".into(),
        };

        // 空集合跳过：不写（避免中间态抹掉上次已知快照）。
        persist_config_snapshot(&handle, &[]).await;
        assert_eq!(load_config_snapshot(&pool, "s1").await, None);

        // 写入 → 读回与序列化形态一致。
        let opts = vec![select_option("model", "Model", "claude", &["claude", "gpt"])];
        persist_config_snapshot(&handle, &opts).await;
        assert_eq!(
            load_config_snapshot(&pool, "s1").await,
            Some(serde_json::to_value(&opts).unwrap())
        );

        // §12.5 全量覆盖语义：agent 推送新状态后读回新快照。
        let updated = vec![select_option("model", "Model", "gpt", &["claude", "gpt"])];
        persist_config_snapshot(&handle, &updated).await;
        assert_eq!(
            load_config_snapshot(&pool, "s1").await,
            Some(serde_json::to_value(&updated).unwrap())
        );

        // 会话隔离：s2 无快照。
        assert_eq!(load_config_snapshot(&pool, "s2").await, None);
    }

    #[tokio::test]
    async fn config_snapshot_load_skips_invalid_elements() {
        let pool = test_pool().await;
        let handle = ConfigPrefsHandle {
            db: pool.clone(),
            db_session_id: "s1".into(),
            agent_id: "agent1".into(),
        };
        let opts = vec![select_option("model", "Model", "claude", &["claude", "gpt"])];
        persist_config_snapshot(&handle, &opts).await;

        // 手工混入非法元素（schema 漂移 / 脏数据）：读取时跳过该元素，不阻断有效项。
        let mut values = serde_json::to_value(&opts).unwrap();
        values.as_array_mut().unwrap().push(serde_json::json!("garbage"));
        sqlx::query("UPDATE sessions SET config_options_json = ? WHERE id = ?")
            .bind(values.to_string())
            .bind("s1")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            load_config_snapshot(&pool, "s1").await,
            Some(serde_json::to_value(&opts).unwrap())
        );

        // 全部无效 → 按无快照处理。
        sqlx::query("UPDATE sessions SET config_options_json = ? WHERE id = ?")
            .bind(r#"["garbage"]"#)
            .bind("s1")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(load_config_snapshot(&pool, "s1").await, None);
    }
}
