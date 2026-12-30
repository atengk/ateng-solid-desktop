//! `ext-workspace` 官方桌面扩展原生 Local-First 隔离库、双向增量同步与待办到期提醒运行时模块。
//!
//! 核心职责与架构不变量：
//! 1. **命名空间隔离库 4 表 + FTS5（`ext_id = 'workspace'`）**：
//!    - 通过 `VaultManager::register_extension_migration` 在当前登录账号物理隔离库中建表：
//!      `ws_sync_state`、`ws_notes`（配 `ws_notes_fts` `trigram` 虚拟表与同步触发器）、`ws_todos`、`ws_snippets`；
//!    - 离线新建/编辑/拖拽排序/删除全部即时落本地隔离库并标脏，便签检索自动按 `>= 3` 字符走 FTS5 `trigram`、
//!      `1~2` 字符回退参数化 `LIKE ... ESCAPE '!'`。
//! 2. **双向增量同步引擎（`push ➔ pull`）与非对称冲突仲裁**：
//!    - Push 单批上限 `<= 100` 条，逐条精确收敛 `APPLIED` / `STALE_IGNORED` / `CONFLICT` / `REJECTED`；
//!    - 长文本便签遇 `CONFLICT`（含远端已删墓碑冲突）时，在同一 SQLite 事务内先收敛原记录为远端状态（或移除），
//!      同时新建带新 `client_uid` 的脏便签，标题锁定为「`原标题（冲突副本 YYYY-MM-DD HH:mm）`」保留本机未提交全文；
//!    - 待办与片段遇 `STALE_IGNORED` 严格服从「墓碑优先 + 时间戳 LWW」，杜绝已删条目复活；
//!    - Pull 循环拉取（`limit = 100`）直至 `hasMore == false`，保护本地尚未推送的脏编辑不被静默覆盖。
//! 3. **Rust 60s 待办到期提醒扫描（零横向耦合 `ext-notice`）**：
//!    - 每 `60s` 扫描本地隔离库未来 15 分钟内或刚到期（15 分钟宽限窗）的未完成且未提醒待办；
//!    - 从 Core `ExtensionRuntimeHub::focus_dnd()` 读取专注免打扰策略、从 `ShellRuntimeState::is_pin_locked()`
//!      读取锁屏态：免打扰时段静默抑制，PIN 锁屏态严禁泄露真实待办标题（固定返回脱敏占位文案），
//!      触发提醒后写回 `reminded_at` 保证同一截止时间仅去重提醒一次。
//!
//! @author Ateng
//! @since 2026-12-30

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::Method;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

use crate::core::brand::{EVENT_EXT_WORKSPACE_DUE_REMINDER, EVENT_EXT_WORKSPACE_SYNCED};
use crate::core::commands::{build_gateway_context, handle_session_expired};
use crate::core::extension_hub::{CoreOsNotificationRequest, ExtensionRuntimeHub, FocusDndPolicy};
use crate::core::gateway::{ApiErrorKind, DesktopApiError, GatewayRequestContext, GatewayRuntime};
use crate::core::state::{AuthStatus, ShellRuntimeState};
use crate::core::vault::{ExtensionMigration, ScopedLocalVault, VaultManager};

// ==================== 常量与命名空间 SQLite 迁移 ====================

/// `ext-workspace` 命名空间隔离库标识
pub const WORKSPACE_EXT_ID: &str = "workspace";

/// 单次推送最大批大小（与后端 `SolidExtWorkspaceProperties.maxPushBatchSize` 对齐）
pub const WORKSPACE_MAX_PUSH_BATCH: usize = 100;

/// 单次增量拉取默认条数
pub const WORKSPACE_PULL_LIMIT: usize = 100;

/// 增量拉取单轮最大循环页数（安全护栏防异常死循环）
const MAX_PULL_PAGES_PER_SYNC: usize = 100;

/// 后台待办到期提醒扫描周期（60 秒）
pub const DUE_SCAN_INTERVAL_SECS: u64 = 60;

/// 未来 15 分钟内到期提醒前瞻窗口（毫秒）
pub const DUE_LOOKAHEAD_MS: i64 = 15 * 60 * 1000;

/// 刚到期 15 分钟内补提醒宽限窗口（毫秒）
pub const DUE_RECENT_GRACE_MS: i64 = 15 * 60 * 1000;

/// PIN 锁屏态待办到期防窥脱敏固定文案（严禁拼接待办真实标题或描述）
pub const LOCKSCREEN_TODO_DUE_TITLE: &str = "待办到期提醒";
pub const LOCKSCREEN_TODO_DUE_BODY: &str = "您有 1 项待办即将到期，请解锁工作台查看";

const NOTE_TITLE_MAX_CHARS: usize = 200;
const NOTE_CONTENT_MAX_CHARS: usize = 100_000;
const NOTE_MAX_TAGS: usize = 10;
const NOTE_TAG_MAX_CHARS: usize = 32;
const TODO_TITLE_MAX_CHARS: usize = 200;
const TODO_DESC_MAX_CHARS: usize = 2000;
const SNIPPET_TITLE_MAX_CHARS: usize = 128;
const SNIPPET_SHORTCUT_MAX_CHARS: usize = 64;
const SNIPPET_CATEGORY_MAX_CHARS: usize = 64;
const SNIPPET_CONTENT_MAX_CHARS: usize = 20_000;

const SYNC_KEY_CURSOR: &str = "cursor";
const SYNC_KEY_LAST_SYNC_AT: &str = "last_sync_at";
const SYNC_KEY_LAST_ERROR: &str = "last_error";

/// `ext-workspace` 命名空间隔离库 v1 迁移 SQL（4 张核心表 + `trigram` FTS5 虚拟表 + 同步触发器 + 索引）
pub const EXT_WORKSPACE_MIGRATION_V1: ExtensionMigration = ExtensionMigration {
    ext_id: WORKSPACE_EXT_ID,
    version: 1,
    name: "001_init_ext_workspace_tables_and_fts5",
    sql: "
CREATE TABLE IF NOT EXISTS ws_sync_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ws_notes (
  client_uid        TEXT PRIMARY KEY,
  server_id         TEXT,
  title             TEXT NOT NULL,
  content           TEXT NOT NULL,
  pinned            INTEGER NOT NULL DEFAULT 0,
  tags_json         TEXT,
  version           INTEGER NOT NULL DEFAULT 0,
  sync_seq          INTEGER NOT NULL DEFAULT 0,
  client_updated_at INTEGER NOT NULL,
  deleted_local     INTEGER NOT NULL DEFAULT 0,
  dirty             INTEGER NOT NULL DEFAULT 0
);

CREATE VIRTUAL TABLE IF NOT EXISTS ws_notes_fts USING fts5(
  title,
  content,
  content='ws_notes',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS ws_notes_ai AFTER INSERT ON ws_notes BEGIN
  INSERT INTO ws_notes_fts(rowid, title, content)
  VALUES (new.rowid, new.title, new.content);
END;

CREATE TRIGGER IF NOT EXISTS ws_notes_ad AFTER DELETE ON ws_notes BEGIN
  INSERT INTO ws_notes_fts(ws_notes_fts, rowid, title, content)
  VALUES ('delete', old.rowid, old.title, old.content);
END;

CREATE TRIGGER IF NOT EXISTS ws_notes_au AFTER UPDATE OF title, content ON ws_notes BEGIN
  INSERT INTO ws_notes_fts(ws_notes_fts, rowid, title, content)
  VALUES ('delete', old.rowid, old.title, old.content);
  INSERT INTO ws_notes_fts(rowid, title, content)
  VALUES (new.rowid, new.title, new.content);
END;

CREATE TABLE IF NOT EXISTS ws_todos (
  client_uid        TEXT PRIMARY KEY,
  server_id         TEXT,
  title             TEXT NOT NULL,
  description       TEXT,
  status            TEXT NOT NULL DEFAULT 'TODO',
  priority          TEXT NOT NULL DEFAULT 'MEDIUM',
  due_time          INTEGER,
  sort_order        INTEGER NOT NULL DEFAULT 0,
  completed_time    INTEGER,
  version           INTEGER NOT NULL DEFAULT 0,
  sync_seq          INTEGER NOT NULL DEFAULT 0,
  client_updated_at INTEGER NOT NULL,
  deleted_local     INTEGER NOT NULL DEFAULT 0,
  dirty             INTEGER NOT NULL DEFAULT 0,
  reminded_at       INTEGER
);

CREATE TABLE IF NOT EXISTS ws_snippets (
  client_uid        TEXT PRIMARY KEY,
  server_id         TEXT,
  title             TEXT NOT NULL,
  shortcut          TEXT,
  category          TEXT,
  content           TEXT NOT NULL,
  use_count         INTEGER NOT NULL DEFAULT 0,
  version           INTEGER NOT NULL DEFAULT 0,
  sync_seq          INTEGER NOT NULL DEFAULT 0,
  client_updated_at INTEGER NOT NULL,
  deleted_local     INTEGER NOT NULL DEFAULT 0,
  dirty             INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_ws_notes_order
  ON ws_notes(deleted_local, pinned DESC, client_updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_ws_notes_server_id
  ON ws_notes(server_id);
CREATE INDEX IF NOT EXISTS idx_ws_todos_status_order
  ON ws_todos(deleted_local, status, sort_order ASC, client_updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_ws_todos_due
  ON ws_todos(deleted_local, status, due_time);
CREATE INDEX IF NOT EXISTS idx_ws_todos_server_id
  ON ws_todos(server_id);
CREATE INDEX IF NOT EXISTS idx_ws_snippets_cat_order
  ON ws_snippets(deleted_local, category, use_count DESC, client_updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_ws_snippets_server_id
  ON ws_snippets(server_id);
",
};

// ==================== 对外数据结构与协议模型 ====================

/// 暴露给前端的本地离线便签模型
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceNoteRecord {
    pub client_uid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    pub title: String,
    pub content: String,
    pub pinned: bool,
    pub tags: Vec<String>,
    pub version: i32,
    pub sync_seq: i64,
    pub client_updated_at: i64,
    pub dirty: bool,
}

/// 新建或更新本地便签入参
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveWorkspaceNoteInput {
    pub client_uid: Option<String>,
    pub title: String,
    pub content: String,
    pub pinned: Option<bool>,
    pub tags: Option<Vec<String>>,
}

/// 暴露给前端的本地离线待办模型
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTodoRecord {
    pub client_uid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub status: String,
    pub priority: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub due_time: Option<i64>,
    pub sort_order: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_time: Option<i64>,
    pub version: i32,
    pub sync_seq: i64,
    pub client_updated_at: i64,
    pub dirty: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reminded_at: Option<i64>,
}

/// 新建或更新本地待办入参
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveWorkspaceTodoInput {
    pub client_uid: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub status: Option<String>,
    pub priority: Option<String>,
    pub due_time: Option<i64>,
    pub sort_order: Option<i32>,
}

/// 拖拽看板重排单条待办变更项
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReorderTodoItemInput {
    pub client_uid: String,
    pub status: String,
    pub sort_order: i32,
}

/// 暴露给前端的本地离线常用文本片段模型
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSnippetRecord {
    pub client_uid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shortcut: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    pub content: String,
    pub use_count: i32,
    pub version: i32,
    pub sync_seq: i64,
    pub client_updated_at: i64,
    pub dirty: bool,
}

/// 新建或更新本地常用片段入参
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveWorkspaceSnippetInput {
    pub client_uid: Option<String>,
    pub title: String,
    pub shortcut: Option<String>,
    pub category: Option<String>,
    pub content: String,
}

/// 本地隔离库同步运行态摘要
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSyncStateSnapshot {
    pub cursor: i64,
    pub dirty_count: usize,
    pub last_sync_at: i64,
    pub syncing: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub note_count: usize,
    pub todo_open_count: usize,
    pub snippet_count: usize,
}

/// 长文本便签冲突时在本地自动生成的冲突副本明细（驱动顶部跳转提示条）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConflictCopyNotice {
    pub original_client_uid: String,
    pub copy_client_uid: String,
    pub original_title: String,
    pub copy_title: String,
    pub reason: String,
}

/// 推送被服务端拒收（如配额 `130003` / 超长 `130004`）的单条明细
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSyncRejectedItem {
    pub client_uid: String,
    pub entity_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<i64>,
    pub error_message: String,
}

/// 单轮 `push ➔ pull` 双向增量同步执行结果
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSyncOutcome {
    pub state: WorkspaceSyncStateSnapshot,
    pub pushed_applied: usize,
    pub pushed_stale: usize,
    pub pulled_changes: usize,
    pub conflict_copies: Vec<WorkspaceConflictCopyNotice>,
    pub rejected_items: Vec<WorkspaceSyncRejectedItem>,
}

/// Spotlight 离线隔离库检索单条命中
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLocalSearchHit {
    pub entity_type: String,
    pub client_uid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    pub badge: String,
    pub biz_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snippet_content: Option<String>,
}

/// Rust 60s 截止提醒派发载荷（经 DND 与 PIN 锁屏防窥脱敏裁决后的纯数据结果）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDueReminderPayload {
    pub todo_client_uid: String,
    pub title: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub biz_url: Option<String>,
    pub redacted_for_lockscreen: bool,
    pub os_notified: bool,
}

// ==================== 后端 `/admin/ext/workspace/sync/**` 协议结构体 ====================

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SyncPullRequestBody {
    cursor: i64,
    limit: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SyncPushRequestBody {
    items: Vec<SyncPushItemBody>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SyncPushItemBody {
    entity_type: String,
    action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    client_uid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    base_version: Option<i32>,
    client_updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pinned: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tags: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    priority: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    due_time: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sort_order: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    completed_time: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    shortcut: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    use_count: Option<i32>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncPullResponseVo {
    #[serde(default, deserialize_with = "deserialize_i64_or_string")]
    next_cursor: i64,
    #[serde(default)]
    has_more: bool,
    #[serde(default)]
    changes: Vec<SyncChangeVo>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncPushResponseVo {
    #[serde(default)]
    results: Vec<SyncPushItemResultVo>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncPushItemResultVo {
    #[serde(default)]
    client_uid: Option<String>,
    #[serde(default)]
    entity_type: Option<String>,
    #[serde(default)]
    status: String,
    #[serde(default)]
    error_code: Option<i64>,
    #[serde(default)]
    error_message: Option<String>,
    #[serde(default, deserialize_with = "deserialize_opt_string_or_i64")]
    id: Option<String>,
    #[serde(default)]
    version: Option<i32>,
    #[serde(default, deserialize_with = "deserialize_opt_i64_or_string")]
    sync_seq: Option<i64>,
    #[serde(default)]
    server_deleted: Option<bool>,
    #[serde(default)]
    server_record: Option<SyncChangeVo>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncChangeVo {
    entity_type: String,
    #[serde(default, deserialize_with = "deserialize_opt_string_or_i64")]
    id: Option<String>,
    client_uid: String,
    #[serde(default)]
    version: Option<i32>,
    #[serde(default, deserialize_with = "deserialize_opt_i64_or_string")]
    sync_seq: Option<i64>,
    #[serde(default)]
    deleted: Option<bool>,
    #[serde(default)]
    client_updated_at: Option<String>,
    #[serde(default)]
    note: Option<NotePayloadVo>,
    #[serde(default)]
    todo: Option<TodoPayloadVo>,
    #[serde(default)]
    snippet: Option<SnippetPayloadVo>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NotePayloadVo {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    pinned: Option<bool>,
    #[serde(default)]
    tags: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TodoPayloadVo {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    priority: Option<String>,
    #[serde(default)]
    due_time: Option<String>,
    #[serde(default)]
    sort_order: Option<i32>,
    #[serde(default)]
    completed_time: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnippetPayloadVo {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    shortcut: Option<String>,
    #[serde(default)]
    category: Option<String>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    use_count: Option<i32>,
}

fn deserialize_i64_or_string<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = Value::deserialize(deserializer)?;
    match val {
        Value::Number(n) => Ok(n.as_i64().unwrap_or(0)),
        Value::String(s) => Ok(s.trim().parse::<i64>().unwrap_or(0)),
        _ => Ok(0),
    }
}

fn deserialize_opt_i64_or_string<'de, D>(deserializer: D) -> Result<Option<i64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = Option::<Value>::deserialize(deserializer)?;
    match val {
        Some(Value::Number(n)) => Ok(n.as_i64()),
        Some(Value::String(s)) => Ok(s.trim().parse::<i64>().ok()),
        _ => Ok(None),
    }
}

fn deserialize_opt_string_or_i64<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = Option::<Value>::deserialize(deserializer)?;
    match val {
        Some(Value::String(s)) if !s.trim().is_empty() => Ok(Some(s)),
        Some(Value::Number(n)) => Ok(Some(n.to_string())),
        _ => Ok(None),
    }
}

// ==================== 待办到期提醒最外缘薄 Trait 接缝 ====================

/// 待办到期提醒派发最外缘薄端口（生产委托 Core `ExtensionRuntimeHub` OS 通知派发，单测注入内存桩）
pub trait WorkspaceReminderNotifierPort: Send + Sync {
    /// 发送待办到期提醒；返回 `Ok(true)` 表示已弹出系统原生通知，`Ok(false)` 表示回退前端应用内提示
    fn notify_due_todo(&self, payload: &WorkspaceDueReminderPayload) -> Result<bool, String>;
}

struct HubReminderNotifier<'a> {
    hub: &'a ExtensionRuntimeHub,
}

impl WorkspaceReminderNotifierPort for HubReminderNotifier<'_> {
    fn notify_due_todo(&self, payload: &WorkspaceDueReminderPayload) -> Result<bool, String> {
        self.hub
            .dispatch_os_notification(&CoreOsNotificationRequest {
                id_key: format!("ws-todo-{}", payload.todo_client_uid),
                title: payload.title.clone(),
                body: payload.body.clone(),
                biz_url: payload.biz_url.clone(),
                redacted_for_lockscreen: payload.redacted_for_lockscreen,
            })
    }
}

// ==================== 无外部依赖精准公历日期时间双向换算 ====================

fn unix_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Howard Hinnant Civil-from-Days 算法：将自 1970-01-01 起的整天数转换为 `(年, 月, 日)`
fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    (year, m as u32, d as u32)
}

/// Howard Hinnant Days-from-Civil 算法：将 `(年, 月, 日)` 转换为自 1970-01-01 起的整天数
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = u64::from(month);
    let d = u64::from(day);
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

/// 将 Unix 毫秒时间戳按本地时区偏移格式化为后端标准 `yyyy-MM-dd HH:mm:ss`
pub fn format_epoch_ms_to_datetime(epoch_ms: i64, tz_offset_minutes: i32) -> String {
    let total_secs = epoch_ms.div_euclid(1000) + i64::from(tz_offset_minutes) * 60;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02}:{second:02}")
}

/// 将 Unix 毫秒时间戳按本地时区偏移格式化为冲突副本标题时间戳 `YYYY-MM-DD HH:mm`
pub fn format_epoch_ms_to_conflict_stamp(epoch_ms: i64, tz_offset_minutes: i32) -> String {
    let total_secs = epoch_ms.div_euclid(1000) + i64::from(tz_offset_minutes) * 60;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02}")
}

/// 将后端 `yyyy-MM-dd HH:mm:ss`（或 ISO-8601 `yyyy-MM-ddTHH:mm:ss`）解析为 Unix 毫秒时间戳
pub fn parse_datetime_to_epoch_ms(raw: &str, tz_offset_minutes: i32) -> Option<i64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = trimmed.replace('T', " ");
    let (date_part, time_part) = normalized.split_once(' ')?;
    let mut date_iter = date_part.split('-');
    let year: i64 = date_iter.next()?.parse().ok()?;
    let month: u32 = date_iter.next()?.parse().ok()?;
    let day: u32 = date_iter.next()?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    // 剔除可能存在的毫秒或时区尾缀（如 `.000` / `Z`）
    let time_clean = time_part
        .split('.')
        .next()
        .unwrap_or(time_part)
        .trim_end_matches('Z');
    let mut time_iter = time_clean.split(':');
    let hour: i64 = time_iter.next()?.parse().ok()?;
    let minute: i64 = time_iter.next()?.parse().ok()?;
    let second: i64 = time_iter
        .next()
        .map_or(Some(0), |s| s.parse::<i64>().ok())?;
    if !(0..=23).contains(&hour) || !(0..=59).contains(&minute) || !(0..=59).contains(&second) {
        return None;
    }

    let days = days_from_civil(year, month, day);
    let local_secs = days * 86_400 + hour * 3600 + minute * 60 + second;
    let utc_secs = local_secs - i64::from(tz_offset_minutes) * 60;
    Some(utc_secs * 1000)
}

/// 按 Spec 13D 规范构造长文本便签冲突副本标题：`原标题（冲突副本 YYYY-MM-DD HH:mm）`（自动保证 `<= 200` 字符）
pub fn build_conflict_copy_title(
    original_title: &str,
    now_ms: i64,
    tz_offset_minutes: i32,
) -> String {
    let stamp = format_epoch_ms_to_conflict_stamp(now_ms, tz_offset_minutes);
    let suffix = format!("（冲突副本 {stamp}）");
    let suffix_len = suffix.chars().count();
    let max_prefix = NOTE_TITLE_MAX_CHARS.saturating_sub(suffix_len);
    let base = original_title.trim();
    let safe_base = if base.is_empty() {
        "未命名便签"
    } else {
        base
    };
    let truncated: String = safe_base.chars().take(max_prefix).collect();
    format!("{truncated}{suffix}")
}

// ==================== 本地隔离库 CRUD、FTS5 混合检索与校验 ====================

fn escape_like_pattern(keyword: &str) -> String {
    let mut escaped = String::with_capacity(keyword.len() + 4);
    for ch in keyword.chars() {
        match ch {
            '!' | '%' | '_' => {
                escaped.push('!');
                escaped.push(ch);
            }
            _ => escaped.push(ch),
        }
    }
    format!("%{escaped}%")
}

fn parse_tags_json(raw: Option<String>) -> Vec<String> {
    raw.as_deref()
        .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .unwrap_or_default()
}

fn normalize_tags(raw_tags: Option<Vec<String>>) -> Result<(Vec<String>, Option<String>), String> {
    let Some(list) = raw_tags else {
        return Ok((Vec::new(), None));
    };
    let mut unique = Vec::new();
    for item in list {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().count() > NOTE_TAG_MAX_CHARS {
            return Err(format!("单个标签长度不能超过 {NOTE_TAG_MAX_CHARS} 字符"));
        }
        if !unique.iter().any(|existing| existing == trimmed) {
            unique.push(trimmed.to_string());
        }
        if unique.len() > NOTE_MAX_TAGS {
            return Err(format!("单条便签标签数量不能超过 {NOTE_MAX_TAGS} 个"));
        }
    }
    if unique.is_empty() {
        return Ok((Vec::new(), None));
    }
    let serialized =
        serde_json::to_string(&unique).map_err(|err| format!("序列化便签标签失败: {err}"))?;
    if serialized.len() > 512 {
        return Err("便签标签序列化总长度不能超过 512 字符".to_string());
    }
    Ok((unique, Some(serialized)))
}

fn normalize_todo_status(raw: Option<&str>) -> Result<&'static str, String> {
    match raw
        .map(str::trim)
        .unwrap_or("TODO")
        .to_ascii_uppercase()
        .as_str()
    {
        "" | "TODO" => Ok("TODO"),
        "DOING" => Ok("DOING"),
        "DONE" => Ok("DONE"),
        other => Err(format!("不支持的待办状态: {other}")),
    }
}

fn normalize_todo_priority(raw: Option<&str>) -> Result<&'static str, String> {
    match raw
        .map(str::trim)
        .unwrap_or("MEDIUM")
        .to_ascii_uppercase()
        .as_str()
    {
        "LOW" => Ok("LOW"),
        "" | "MEDIUM" => Ok("MEDIUM"),
        "HIGH" => Ok("HIGH"),
        other => Err(format!("不支持的待办优先级: {other}")),
    }
}

fn validate_client_uid(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
    {
        return Err("clientUid 非法（仅允许 1~64 位安全字符）".to_string());
    }
    Ok(trimmed.to_string())
}

fn row_to_note(row: &rusqlite::Row<'_>) -> rusqlite::Result<WorkspaceNoteRecord> {
    let pinned_int: i64 = row.get(4)?;
    let tags_json: Option<String> = row.get(5)?;
    let dirty_int: i64 = row.get(9)?;
    Ok(WorkspaceNoteRecord {
        client_uid: row.get(0)?,
        server_id: row.get(1)?,
        title: row.get(2)?,
        content: row.get(3)?,
        pinned: pinned_int != 0,
        tags: parse_tags_json(tags_json),
        version: row.get(6)?,
        sync_seq: row.get(7)?,
        client_updated_at: row.get(8)?,
        dirty: dirty_int != 0,
    })
}

fn row_to_todo(row: &rusqlite::Row<'_>) -> rusqlite::Result<WorkspaceTodoRecord> {
    let dirty_int: i64 = row.get(11)?;
    Ok(WorkspaceTodoRecord {
        client_uid: row.get(0)?,
        server_id: row.get(1)?,
        title: row.get(2)?,
        description: row.get(3)?,
        status: row.get(4)?,
        priority: row.get(5)?,
        due_time: row.get(6)?,
        sort_order: row.get(7)?,
        completed_time: row.get(8)?,
        version: row.get(9)?,
        sync_seq: row.get(10)?,
        client_updated_at: row.get(12)?,
        dirty: dirty_int != 0,
        reminded_at: row.get(13)?,
    })
}

fn row_to_snippet(row: &rusqlite::Row<'_>) -> rusqlite::Result<WorkspaceSnippetRecord> {
    let dirty_int: i64 = row.get(10)?;
    Ok(WorkspaceSnippetRecord {
        client_uid: row.get(0)?,
        server_id: row.get(1)?,
        title: row.get(2)?,
        shortcut: row.get(3)?,
        category: row.get(4)?,
        content: row.get(5)?,
        use_count: row.get(6)?,
        version: row.get(7)?,
        sync_seq: row.get(8)?,
        client_updated_at: row.get(9)?,
        dirty: dirty_int != 0,
    })
}

fn set_sync_meta(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO ws_sync_state (key, value, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![key, value, unix_epoch_ms()],
    )
    .map_err(|err| format!("写入工作空间同步状态失败: {err}"))?;
    Ok(())
}

fn get_sync_meta(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT value FROM ws_sync_state WHERE key = ?1",
        params![key],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(|err| format!("读取工作空间同步状态失败: {err}"))
}

/// 读取当前隔离库的同步游标、待同步脏条目数与实体统计
pub fn get_workspace_sync_state(
    vault: &ScopedLocalVault,
    syncing: bool,
) -> Result<WorkspaceSyncStateSnapshot, String> {
    let conn = vault.connection();
    let cursor = get_sync_meta(conn, SYNC_KEY_CURSOR)?
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let last_sync_at = get_sync_meta(conn, SYNC_KEY_LAST_SYNC_AT)?
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let last_error = get_sync_meta(conn, SYNC_KEY_LAST_ERROR)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let dirty_notes: i64 = conn
        .query_row("SELECT COUNT(1) FROM ws_notes WHERE dirty = 1", [], |r| {
            r.get(0)
        })
        .unwrap_or(0);
    let dirty_todos: i64 = conn
        .query_row("SELECT COUNT(1) FROM ws_todos WHERE dirty = 1", [], |r| {
            r.get(0)
        })
        .unwrap_or(0);
    let dirty_snippets: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM ws_snippets WHERE dirty = 1",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);

    let note_count: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM ws_notes WHERE deleted_local = 0",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let todo_open_count: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM ws_todos WHERE deleted_local = 0 AND status != 'DONE'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let snippet_count: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM ws_snippets WHERE deleted_local = 0",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);

    Ok(WorkspaceSyncStateSnapshot {
        cursor,
        dirty_count: usize::try_from((dirty_notes + dirty_todos + dirty_snippets).max(0))
            .unwrap_or(0),
        last_sync_at,
        syncing,
        last_error,
        note_count: usize::try_from(note_count.max(0)).unwrap_or(0),
        todo_open_count: usize::try_from(todo_open_count.max(0)).unwrap_or(0),
        snippet_count: usize::try_from(snippet_count.max(0)).unwrap_or(0),
    })
}

/// 混合双路由查询本地便签：`>= 3` 字符走 FTS5 `trigram`，`1~2` 字符回退参数化 `LIKE ... ESCAPE '!'`
pub fn list_local_notes(
    vault: &ScopedLocalVault,
    keyword: Option<&str>,
    tag: Option<&str>,
) -> Result<Vec<WorkspaceNoteRecord>, String> {
    let conn = vault.connection();
    let kw = keyword.map(str::trim).unwrap_or("");

    let mut notes = if kw.is_empty() {
        let mut stmt = conn
            .prepare(
                "SELECT client_uid, server_id, title, content, pinned, tags_json,
                        version, sync_seq, client_updated_at, dirty
                 FROM ws_notes
                 WHERE deleted_local = 0
                 ORDER BY pinned DESC, client_updated_at DESC",
            )
            .map_err(|err| format!("准备便签列表查询失败: {err}"))?;
        let rows = stmt
            .query_map([], row_to_note)
            .map_err(|err| format!("执行便签列表查询失败: {err}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|err| format!("读取便签列表失败: {err}"))?
    } else if kw.chars().count() >= 3 {
        let fts_phrase = format!("\"{}\"", kw.replace('"', "\"\""));
        let mut stmt = conn
            .prepare(
                "SELECT n.client_uid, n.server_id, n.title, n.content, n.pinned, n.tags_json,
                        n.version, n.sync_seq, n.client_updated_at, n.dirty
                 FROM ws_notes n
                 INNER JOIN ws_notes_fts f ON f.rowid = n.rowid
                 WHERE n.deleted_local = 0
                   AND ws_notes_fts MATCH ?1
                 ORDER BY n.pinned DESC, n.client_updated_at DESC",
            )
            .map_err(|err| format!("准备便签 FTS5 查询失败: {err}"))?;
        let rows = stmt
            .query_map(params![fts_phrase], row_to_note)
            .map_err(|err| format!("执行便签 FTS5 查询失败: {err}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|err| format!("读取便签 FTS5 结果失败: {err}"))?
    } else {
        let like_pattern = escape_like_pattern(kw);
        let mut stmt = conn
            .prepare(
                "SELECT client_uid, server_id, title, content, pinned, tags_json,
                        version, sync_seq, client_updated_at, dirty
                 FROM ws_notes
                 WHERE deleted_local = 0
                   AND (title LIKE ?1 ESCAPE '!' OR content LIKE ?1 ESCAPE '!')
                 ORDER BY pinned DESC, client_updated_at DESC",
            )
            .map_err(|err| format!("准备便签短词查询失败: {err}"))?;
        let rows = stmt
            .query_map(params![like_pattern], row_to_note)
            .map_err(|err| format!("执行便签短词查询失败: {err}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|err| format!("读取便签短词结果失败: {err}"))?
    };

    if let Some(tag_filter) = tag.map(str::trim).filter(|t| !t.is_empty()) {
        notes.retain(|note| note.tags.iter().any(|t| t == tag_filter));
    }

    Ok(notes)
}

/// 新建或修改本地便签并即时标脏落盘
pub fn upsert_local_note(
    vault: &ScopedLocalVault,
    input: SaveWorkspaceNoteInput,
    now_ms: i64,
) -> Result<WorkspaceNoteRecord, String> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err("便签标题不能为空".to_string());
    }
    if title.chars().count() > NOTE_TITLE_MAX_CHARS {
        return Err(format!("便签标题不能超过 {NOTE_TITLE_MAX_CHARS} 字符"));
    }
    if input.content.chars().count() > NOTE_CONTENT_MAX_CHARS {
        return Err(format!("便签正文不能超过 {NOTE_CONTENT_MAX_CHARS} 字符"));
    }
    let (tags, tags_json) = normalize_tags(input.tags)?;
    let pinned = input.pinned.unwrap_or(false);
    let conn = vault.connection();

    let client_uid = match input
        .client_uid
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(existing_uid) => validate_client_uid(existing_uid)?,
        None => format!("n-{}", Uuid::new_v4().simple()),
    };

    let existing = conn
        .query_row(
            "SELECT server_id, version, sync_seq FROM ws_notes WHERE client_uid = ?1",
            params![&client_uid],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, i32>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|err| format!("查询已有便签失败: {err}"))?;

    if let Some((server_id, version, sync_seq)) = existing {
        conn.execute(
            "UPDATE ws_notes
             SET title = ?1, content = ?2, pinned = ?3, tags_json = ?4,
                 client_updated_at = ?5, deleted_local = 0, dirty = 1
             WHERE client_uid = ?6",
            params![
                title,
                &input.content,
                i64::from(pinned),
                &tags_json,
                now_ms,
                &client_uid
            ],
        )
        .map_err(|err| format!("更新本地便签失败: {err}"))?;
        Ok(WorkspaceNoteRecord {
            client_uid,
            server_id,
            title: title.to_string(),
            content: input.content,
            pinned,
            tags,
            version,
            sync_seq,
            client_updated_at: now_ms,
            dirty: true,
        })
    } else {
        conn.execute(
            "INSERT INTO ws_notes (
                client_uid, server_id, title, content, pinned, tags_json,
                version, sync_seq, client_updated_at, deleted_local, dirty
             ) VALUES (?1, NULL, ?2, ?3, ?4, ?5, 0, 0, ?6, 0, 1)",
            params![
                &client_uid,
                title,
                &input.content,
                i64::from(pinned),
                &tags_json,
                now_ms
            ],
        )
        .map_err(|err| format!("新建本地便签失败: {err}"))?;
        Ok(WorkspaceNoteRecord {
            client_uid,
            server_id: None,
            title: title.to_string(),
            content: input.content,
            pinned,
            tags,
            version: 0,
            sync_seq: 0,
            client_updated_at: now_ms,
            dirty: true,
        })
    }
}

/// 删除本地便签：尚未上云的纯本地记录直接物理删除，已同步记录置 `deleted_local = 1, dirty = 1` 等待推送删除动作
pub fn delete_local_note(
    vault: &ScopedLocalVault,
    client_uid: &str,
    now_ms: i64,
) -> Result<bool, String> {
    let conn = vault.connection();
    let row = conn
        .query_row(
            "SELECT server_id, sync_seq FROM ws_notes WHERE client_uid = ?1",
            params![client_uid],
            |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)?)),
        )
        .optional()
        .map_err(|err| format!("查询待删除便签失败: {err}"))?;

    let Some((server_id, sync_seq)) = row else {
        return Ok(false);
    };
    if server_id.is_none() && sync_seq == 0 {
        conn.execute(
            "DELETE FROM ws_notes WHERE client_uid = ?1",
            params![client_uid],
        )
        .map_err(|err| format!("物理删除纯本地便签失败: {err}"))?;
    } else {
        conn.execute(
            "UPDATE ws_notes
             SET deleted_local = 1, dirty = 1, client_updated_at = ?1
             WHERE client_uid = ?2",
            params![now_ms, client_uid],
        )
        .map_err(|err| format!("标记便签待删除失败: {err}"))?;
    }
    Ok(true)
}

/// 查询本地待办看板条目列表
pub fn list_local_todos(
    vault: &ScopedLocalVault,
    keyword: Option<&str>,
    status: Option<&str>,
) -> Result<Vec<WorkspaceTodoRecord>, String> {
    let conn = vault.connection();
    let kw = keyword.map(str::trim).unwrap_or("");
    let status_filter = status
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_uppercase);

    let like_pattern = if kw.is_empty() {
        None
    } else {
        Some(escape_like_pattern(kw))
    };

    let mut stmt = conn
        .prepare(
            "SELECT client_uid, server_id, title, description, status, priority,
                    due_time, sort_order, completed_time, version, sync_seq, dirty,
                    client_updated_at, reminded_at
             FROM ws_todos
             WHERE deleted_local = 0
               AND (?1 IS NULL OR status = ?1)
               AND (?2 IS NULL OR title LIKE ?2 ESCAPE '!' OR COALESCE(description, '') LIKE ?2 ESCAPE '!')
             ORDER BY sort_order ASC, client_updated_at DESC",
        )
        .map_err(|err| format!("准备待办列表查询失败: {err}"))?;

    let rows = stmt
        .query_map(params![status_filter, like_pattern], row_to_todo)
        .map_err(|err| format!("执行待办列表查询失败: {err}"))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|err| format!("读取待办列表失败: {err}"))
}

/// 新建或修改本地待办并标脏（修改截止时间时自动清零 `reminded_at` 以便重新触发提醒）
pub fn upsert_local_todo(
    vault: &ScopedLocalVault,
    input: SaveWorkspaceTodoInput,
    now_ms: i64,
) -> Result<WorkspaceTodoRecord, String> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err("待办标题不能为空".to_string());
    }
    if title.chars().count() > TODO_TITLE_MAX_CHARS {
        return Err(format!("待办标题不能超过 {TODO_TITLE_MAX_CHARS} 字符"));
    }
    let description = input
        .description
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if description
        .as_ref()
        .is_some_and(|desc| desc.chars().count() > TODO_DESC_MAX_CHARS)
    {
        return Err(format!("待办描述不能超过 {TODO_DESC_MAX_CHARS} 字符"));
    }
    let status = normalize_todo_status(input.status.as_deref())?;
    let priority = normalize_todo_priority(input.priority.as_deref())?;
    let conn = vault.connection();

    let client_uid = match input
        .client_uid
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(existing_uid) => validate_client_uid(existing_uid)?,
        None => format!("t-{}", Uuid::new_v4().simple()),
    };

    let existing = conn
        .query_row(
            "SELECT server_id, sort_order, completed_time, version, sync_seq, due_time, reminded_at
             FROM ws_todos WHERE client_uid = ?1",
            params![&client_uid],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, i32>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                    row.get::<_, i32>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, Option<i64>>(5)?,
                    row.get::<_, Option<i64>>(6)?,
                ))
            },
        )
        .optional()
        .map_err(|err| format!("查询已有待办失败: {err}"))?;

    if let Some((server_id, old_sort, old_completed, version, sync_seq, old_due, old_reminded)) =
        existing
    {
        let sort_order = input.sort_order.unwrap_or(old_sort);
        let completed_time = if status == "DONE" {
            Some(old_completed.unwrap_or(now_ms))
        } else {
            None
        };
        let reminded_at = if input.due_time != old_due {
            None
        } else {
            old_reminded
        };
        conn.execute(
            "UPDATE ws_todos
             SET title = ?1, description = ?2, status = ?3, priority = ?4,
                 due_time = ?5, sort_order = ?6, completed_time = ?7,
                 client_updated_at = ?8, deleted_local = 0, dirty = 1, reminded_at = ?9
             WHERE client_uid = ?10",
            params![
                title,
                &description,
                status,
                priority,
                input.due_time,
                sort_order,
                completed_time,
                now_ms,
                reminded_at,
                &client_uid
            ],
        )
        .map_err(|err| format!("更新本地待办失败: {err}"))?;

        Ok(WorkspaceTodoRecord {
            client_uid,
            server_id,
            title: title.to_string(),
            description,
            status: status.to_string(),
            priority: priority.to_string(),
            due_time: input.due_time,
            sort_order,
            completed_time,
            version,
            sync_seq,
            client_updated_at: now_ms,
            dirty: true,
            reminded_at,
        })
    } else {
        let sort_order = match input.sort_order {
            Some(v) => v,
            None => {
                let max_order: Option<i32> = conn
                    .query_row(
                        "SELECT MAX(sort_order) FROM ws_todos WHERE deleted_local = 0 AND status = ?1",
                        params![status],
                        |r| r.get(0),
                    )
                    .optional()
                    .unwrap_or(None)
                    .flatten();
                max_order.map_or(0, |m| m.saturating_add(10))
            }
        };
        let completed_time = if status == "DONE" { Some(now_ms) } else { None };
        conn.execute(
            "INSERT INTO ws_todos (
                client_uid, server_id, title, description, status, priority,
                due_time, sort_order, completed_time, version, sync_seq,
                client_updated_at, deleted_local, dirty, reminded_at
             ) VALUES (?1, NULL, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, 0, ?9, 0, 1, NULL)",
            params![
                &client_uid,
                title,
                &description,
                status,
                priority,
                input.due_time,
                sort_order,
                completed_time,
                now_ms
            ],
        )
        .map_err(|err| format!("新建本地待办失败: {err}"))?;

        Ok(WorkspaceTodoRecord {
            client_uid,
            server_id: None,
            title: title.to_string(),
            description,
            status: status.to_string(),
            priority: priority.to_string(),
            due_time: input.due_time,
            sort_order,
            completed_time,
            version: 0,
            sync_seq: 0,
            client_updated_at: now_ms,
            dirty: true,
            reminded_at: None,
        })
    }
}

/// 事务内批量更新拖拽看板跨列流转与列内排序权重
pub fn reorder_local_todos(
    vault: &ScopedLocalVault,
    updates: &[ReorderTodoItemInput],
    now_ms: i64,
) -> Result<usize, String> {
    if updates.is_empty() {
        return Ok(0);
    }
    let tx = vault
        .connection()
        .unchecked_transaction()
        .map_err(|err| format!("开启待办排序事务失败: {err}"))?;
    let mut affected = 0usize;

    for item in updates {
        let status = normalize_todo_status(Some(&item.status))?;
        let completed_expr = if status == "DONE" { Some(now_ms) } else { None };
        let changed = if status == "DONE" {
            tx.execute(
                "UPDATE ws_todos
                 SET status = ?1, sort_order = ?2,
                     completed_time = COALESCE(completed_time, ?3),
                     client_updated_at = ?4, dirty = 1
                 WHERE client_uid = ?5 AND deleted_local = 0",
                params![
                    status,
                    item.sort_order,
                    completed_expr,
                    now_ms,
                    &item.client_uid
                ],
            )
            .map_err(|err| format!("更新待办排序失败: {err}"))?
        } else {
            tx.execute(
                "UPDATE ws_todos
                 SET status = ?1, sort_order = ?2,
                     completed_time = NULL,
                     client_updated_at = ?3, dirty = 1
                 WHERE client_uid = ?4 AND deleted_local = 0",
                params![status, item.sort_order, now_ms, &item.client_uid],
            )
            .map_err(|err| format!("更新待办排序失败: {err}"))?
        };
        affected += changed;
    }

    tx.commit()
        .map_err(|err| format!("提交待办排序事务失败: {err}"))?;
    Ok(affected)
}

/// 删除本地待办
pub fn delete_local_todo(
    vault: &ScopedLocalVault,
    client_uid: &str,
    now_ms: i64,
) -> Result<bool, String> {
    let conn = vault.connection();
    let row = conn
        .query_row(
            "SELECT server_id, sync_seq FROM ws_todos WHERE client_uid = ?1",
            params![client_uid],
            |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)?)),
        )
        .optional()
        .map_err(|err| format!("查询待删除待办失败: {err}"))?;

    let Some((server_id, sync_seq)) = row else {
        return Ok(false);
    };
    if server_id.is_none() && sync_seq == 0 {
        conn.execute(
            "DELETE FROM ws_todos WHERE client_uid = ?1",
            params![client_uid],
        )
        .map_err(|err| format!("物理删除纯本地待办失败: {err}"))?;
    } else {
        conn.execute(
            "UPDATE ws_todos
             SET deleted_local = 1, dirty = 1, client_updated_at = ?1
             WHERE client_uid = ?2",
            params![now_ms, client_uid],
        )
        .map_err(|err| format!("标记待办待删除失败: {err}"))?;
    }
    Ok(true)
}

/// 查询本地常用文本片段列表（支持按分类及标题/`shortcut`/正文筛选）
pub fn list_local_snippets(
    vault: &ScopedLocalVault,
    keyword: Option<&str>,
    category: Option<&str>,
) -> Result<Vec<WorkspaceSnippetRecord>, String> {
    let conn = vault.connection();
    let kw = keyword.map(str::trim).unwrap_or("");
    let like_pattern = if kw.is_empty() {
        None
    } else {
        Some(escape_like_pattern(kw))
    };
    let cat_filter = category.map(str::trim).filter(|s| !s.is_empty());

    let mut stmt = conn
        .prepare(
            "SELECT client_uid, server_id, title, shortcut, category, content,
                    use_count, version, sync_seq, client_updated_at, dirty
             FROM ws_snippets
             WHERE deleted_local = 0
               AND (?1 IS NULL OR category = ?1)
               AND (?2 IS NULL
                    OR title LIKE ?2 ESCAPE '!'
                    OR COALESCE(shortcut, '') LIKE ?2 ESCAPE '!'
                    OR content LIKE ?2 ESCAPE '!')
             ORDER BY use_count DESC, client_updated_at DESC",
        )
        .map_err(|err| format!("准备常用片段列表查询失败: {err}"))?;

    let rows = stmt
        .query_map(params![cat_filter, like_pattern], row_to_snippet)
        .map_err(|err| format!("执行常用片段列表查询失败: {err}"))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|err| format!("读取常用片段列表失败: {err}"))
}

/// 新建或修改本地常用文本片段并标脏
pub fn upsert_local_snippet(
    vault: &ScopedLocalVault,
    input: SaveWorkspaceSnippetInput,
    now_ms: i64,
) -> Result<WorkspaceSnippetRecord, String> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err("文本片段标题不能为空".to_string());
    }
    if title.chars().count() > SNIPPET_TITLE_MAX_CHARS {
        return Err(format!(
            "文本片段标题不能超过 {SNIPPET_TITLE_MAX_CHARS} 字符"
        ));
    }
    let shortcut = input
        .shortcut
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if shortcut
        .as_ref()
        .is_some_and(|sc| sc.chars().count() > SNIPPET_SHORTCUT_MAX_CHARS)
    {
        return Err(format!(
            "快捷触发词不能超过 {SNIPPET_SHORTCUT_MAX_CHARS} 字符"
        ));
    }
    let category = input
        .category
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if category
        .as_ref()
        .is_some_and(|cat| cat.chars().count() > SNIPPET_CATEGORY_MAX_CHARS)
    {
        return Err(format!(
            "片段分类不能超过 {SNIPPET_CATEGORY_MAX_CHARS} 字符"
        ));
    }
    if input.content.chars().count() > SNIPPET_CONTENT_MAX_CHARS {
        return Err(format!(
            "文本片段正文不能超过 {SNIPPET_CONTENT_MAX_CHARS} 字符"
        ));
    }

    let conn = vault.connection();
    let client_uid = match input
        .client_uid
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(existing_uid) => validate_client_uid(existing_uid)?,
        None => format!("s-{}", Uuid::new_v4().simple()),
    };

    let existing = conn
        .query_row(
            "SELECT server_id, use_count, version, sync_seq FROM ws_snippets WHERE client_uid = ?1",
            params![&client_uid],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, i32>(1)?,
                    row.get::<_, i32>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()
        .map_err(|err| format!("查询已有片段失败: {err}"))?;

    if let Some((server_id, use_count, version, sync_seq)) = existing {
        conn.execute(
            "UPDATE ws_snippets
             SET title = ?1, shortcut = ?2, category = ?3, content = ?4,
                 client_updated_at = ?5, deleted_local = 0, dirty = 1
             WHERE client_uid = ?6",
            params![
                title,
                &shortcut,
                &category,
                &input.content,
                now_ms,
                &client_uid
            ],
        )
        .map_err(|err| format!("更新本地片段失败: {err}"))?;

        Ok(WorkspaceSnippetRecord {
            client_uid,
            server_id,
            title: title.to_string(),
            shortcut,
            category,
            content: input.content,
            use_count,
            version,
            sync_seq,
            client_updated_at: now_ms,
            dirty: true,
        })
    } else {
        conn.execute(
            "INSERT INTO ws_snippets (
                client_uid, server_id, title, shortcut, category, content,
                use_count, version, sync_seq, client_updated_at, deleted_local, dirty
             ) VALUES (?1, NULL, ?2, ?3, ?4, ?5, 0, 0, 0, ?6, 0, 1)",
            params![
                &client_uid,
                title,
                &shortcut,
                &category,
                &input.content,
                now_ms
            ],
        )
        .map_err(|err| format!("新建本地片段失败: {err}"))?;

        Ok(WorkspaceSnippetRecord {
            client_uid,
            server_id: None,
            title: title.to_string(),
            shortcut,
            category,
            content: input.content,
            use_count: 0,
            version: 0,
            sync_seq: 0,
            client_updated_at: now_ms,
            dirty: true,
        })
    }
}

/// 递增常用片段使用次数并标脏，返回最新记录（供复制操作调用）
pub fn increment_local_snippet_use_count(
    vault: &ScopedLocalVault,
    client_uid: &str,
    now_ms: i64,
) -> Result<WorkspaceSnippetRecord, String> {
    let conn = vault.connection();
    let changed = conn
        .execute(
            "UPDATE ws_snippets
             SET use_count = use_count + 1, client_updated_at = ?1, dirty = 1
             WHERE client_uid = ?2 AND deleted_local = 0",
            params![now_ms, client_uid],
        )
        .map_err(|err| format!("递增片段使用次数失败: {err}"))?;
    if changed == 0 {
        return Err("目标文本片段不存在或已删除".to_string());
    }
    conn.query_row(
        "SELECT client_uid, server_id, title, shortcut, category, content,
                use_count, version, sync_seq, client_updated_at, dirty
         FROM ws_snippets WHERE client_uid = ?1",
        params![client_uid],
        row_to_snippet,
    )
    .map_err(|err| format!("读取更新后的片段失败: {err}"))
}

/// 删除本地常用文本片段
pub fn delete_local_snippet(
    vault: &ScopedLocalVault,
    client_uid: &str,
    now_ms: i64,
) -> Result<bool, String> {
    let conn = vault.connection();
    let row = conn
        .query_row(
            "SELECT server_id, sync_seq FROM ws_snippets WHERE client_uid = ?1",
            params![client_uid],
            |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)?)),
        )
        .optional()
        .map_err(|err| format!("查询待删除片段失败: {err}"))?;

    let Some((server_id, sync_seq)) = row else {
        return Ok(false);
    };
    if server_id.is_none() && sync_seq == 0 {
        conn.execute(
            "DELETE FROM ws_snippets WHERE client_uid = ?1",
            params![client_uid],
        )
        .map_err(|err| format!("物理删除纯本地片段失败: {err}"))?;
    } else {
        conn.execute(
            "UPDATE ws_snippets
             SET deleted_local = 1, dirty = 1, client_updated_at = ?1
             WHERE client_uid = ?2",
            params![now_ms, client_uid],
        )
        .map_err(|err| format!("标记片段待删除失败: {err}"))?;
    }
    Ok(true)
}

/// Spotlight 离线隔离库聚合检索（检索本地便签 FTS5/LIKE、待办与片段）
pub fn search_local_workspace(
    vault: &ScopedLocalVault,
    keyword: &str,
    per_type_limit: usize,
) -> Result<Vec<WorkspaceLocalSearchHit>, String> {
    let trimmed = keyword.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let cap = per_type_limit.clamp(1, 10);
    let mut hits = Vec::new();

    for note in list_local_notes(vault, Some(trimmed), None)?
        .into_iter()
        .take(cap)
    {
        let target_id = note.server_id.as_deref().unwrap_or(&note.client_uid);
        hits.push(WorkspaceLocalSearchHit {
            entity_type: "NOTE".to_string(),
            client_uid: note.client_uid.clone(),
            server_id: note.server_id.clone(),
            title: note.title,
            subtitle: Some(if note.pinned {
                "本地置顶便签".to_string()
            } else {
                "本地离线便签".to_string()
            }),
            badge: "便签".to_string(),
            biz_url: format!("/ext/workspace?tab=notes&id={target_id}"),
            snippet_content: None,
        });
    }

    for todo in list_local_todos(vault, Some(trimmed), None)?
        .into_iter()
        .take(cap)
    {
        let target_id = todo.server_id.as_deref().unwrap_or(&todo.client_uid);
        let status_label = match todo.status.as_str() {
            "DOING" => "进行中",
            "DONE" => "已完成",
            _ => "待开始",
        };
        let prio_label = match todo.priority.as_str() {
            "HIGH" => "高优先级",
            "LOW" => "低优先级",
            _ => "中优先级",
        };
        hits.push(WorkspaceLocalSearchHit {
            entity_type: "TODO".to_string(),
            client_uid: todo.client_uid.clone(),
            server_id: todo.server_id.clone(),
            title: todo.title,
            subtitle: Some(format!("{status_label} · {prio_label}")),
            badge: "待办".to_string(),
            biz_url: format!("/ext/workspace?tab=todos&id={target_id}"),
            snippet_content: None,
        });
    }

    for snippet in list_local_snippets(vault, Some(trimmed), None)?
        .into_iter()
        .take(cap)
    {
        let target_id = snippet.server_id.as_deref().unwrap_or(&snippet.client_uid);
        let mut parts = Vec::new();
        if let Some(ref sc) = snippet.shortcut {
            parts.push(sc.as_str());
        }
        if let Some(ref cat) = snippet.category {
            parts.push(cat.as_str());
        }
        let subtitle = if parts.is_empty() {
            "回车直接复制片段".to_string()
        } else {
            format!("{} · 回车直接复制", parts.join(" · "))
        };
        hits.push(WorkspaceLocalSearchHit {
            entity_type: "SNIPPET".to_string(),
            client_uid: snippet.client_uid.clone(),
            server_id: snippet.server_id.clone(),
            title: snippet.title,
            subtitle: Some(subtitle),
            badge: "片段".to_string(),
            biz_url: format!("/ext/workspace?tab=snippets&id={target_id}"),
            snippet_content: Some(snippet.content),
        });
    }

    Ok(hits)
}

// ==================== 双向增量同步引擎（Push ➔ Pull） ====================

#[derive(Debug, Clone)]
struct PendingPushEntry {
    entity_type: &'static str,
    action: &'static str,
    client_uid: String,
    server_id: Option<String>,
    base_version: Option<i32>,
    client_updated_at: i64,
    // 实体字段（按类型填充）
    title: String,
    content: Option<String>,
    pinned: bool,
    tags: Vec<String>,
    description: Option<String>,
    status: Option<String>,
    priority: Option<String>,
    due_time: Option<i64>,
    sort_order: i32,
    completed_time: Option<i64>,
    shortcut: Option<String>,
    category: Option<String>,
    use_count: i32,
}

fn collect_dirty_entries(conn: &Connection) -> Result<Vec<PendingPushEntry>, String> {
    let mut entries = Vec::new();

    // 1. 收集脏便签
    {
        let mut stmt = conn
            .prepare(
                "SELECT client_uid, server_id, title, content, pinned, tags_json,
                        version, client_updated_at, deleted_local
                 FROM ws_notes WHERE dirty = 1 ORDER BY client_updated_at ASC",
            )
            .map_err(|err| format!("查询待推送便签失败: {err}"))?;
        let rows = stmt
            .query_map([], |row| {
                let server_id: Option<String> = row.get(1)?;
                let version: i32 = row.get(6)?;
                let deleted_local: i64 = row.get(8)?;
                let pinned_int: i64 = row.get(4)?;
                let tags_json: Option<String> = row.get(5)?;
                Ok(PendingPushEntry {
                    entity_type: "NOTE",
                    action: if deleted_local != 0 {
                        "DELETE"
                    } else {
                        "UPSERT"
                    },
                    client_uid: row.get(0)?,
                    base_version: server_id.as_ref().map(|_| version),
                    server_id,
                    client_updated_at: row.get(7)?,
                    title: row.get(2)?,
                    content: Some(row.get(3)?),
                    pinned: pinned_int != 0,
                    tags: parse_tags_json(tags_json),
                    description: None,
                    status: None,
                    priority: None,
                    due_time: None,
                    sort_order: 0,
                    completed_time: None,
                    shortcut: None,
                    category: None,
                    use_count: 0,
                })
            })
            .map_err(|err| format!("迭代待推送便签失败: {err}"))?;
        for r in rows {
            entries.push(r.map_err(|err| format!("读取待推送便签行失败: {err}"))?);
        }
    }

    // 2. 收集脏待办
    {
        let mut stmt = conn
            .prepare(
                "SELECT client_uid, server_id, title, description, status, priority,
                        due_time, sort_order, completed_time, version, client_updated_at, deleted_local
                 FROM ws_todos WHERE dirty = 1 ORDER BY client_updated_at ASC",
            )
            .map_err(|err| format!("查询待推送待办失败: {err}"))?;
        let rows = stmt
            .query_map([], |row| {
                let server_id: Option<String> = row.get(1)?;
                let version: i32 = row.get(9)?;
                let deleted_local: i64 = row.get(11)?;
                Ok(PendingPushEntry {
                    entity_type: "TODO",
                    action: if deleted_local != 0 {
                        "DELETE"
                    } else {
                        "UPSERT"
                    },
                    client_uid: row.get(0)?,
                    base_version: server_id.as_ref().map(|_| version),
                    server_id,
                    client_updated_at: row.get(10)?,
                    title: row.get(2)?,
                    content: None,
                    pinned: false,
                    tags: Vec::new(),
                    description: row.get(3)?,
                    status: Some(row.get(4)?),
                    priority: Some(row.get(5)?),
                    due_time: row.get(6)?,
                    sort_order: row.get(7)?,
                    completed_time: row.get(8)?,
                    shortcut: None,
                    category: None,
                    use_count: 0,
                })
            })
            .map_err(|err| format!("迭代待推送待办失败: {err}"))?;
        for r in rows {
            entries.push(r.map_err(|err| format!("读取待推送待办行失败: {err}"))?);
        }
    }

    // 3. 收集脏常用片段
    {
        let mut stmt = conn
            .prepare(
                "SELECT client_uid, server_id, title, shortcut, category, content,
                        use_count, version, client_updated_at, deleted_local
                 FROM ws_snippets WHERE dirty = 1 ORDER BY client_updated_at ASC",
            )
            .map_err(|err| format!("查询待推送片段失败: {err}"))?;
        let rows = stmt
            .query_map([], |row| {
                let server_id: Option<String> = row.get(1)?;
                let version: i32 = row.get(7)?;
                let deleted_local: i64 = row.get(9)?;
                Ok(PendingPushEntry {
                    entity_type: "SNIPPET",
                    action: if deleted_local != 0 {
                        "DELETE"
                    } else {
                        "UPSERT"
                    },
                    client_uid: row.get(0)?,
                    base_version: server_id.as_ref().map(|_| version),
                    server_id,
                    client_updated_at: row.get(8)?,
                    title: row.get(2)?,
                    content: Some(row.get(5)?),
                    pinned: false,
                    tags: Vec::new(),
                    description: None,
                    status: None,
                    priority: None,
                    due_time: None,
                    sort_order: 0,
                    completed_time: None,
                    shortcut: row.get(3)?,
                    category: row.get(4)?,
                    use_count: row.get(6)?,
                })
            })
            .map_err(|err| format!("迭代待推送片段失败: {err}"))?;
        for r in rows {
            entries.push(r.map_err(|err| format!("读取待推送片段行失败: {err}"))?);
        }
    }

    entries.sort_by_key(|e| e.client_updated_at);
    Ok(entries)
}

fn to_push_item_body(entry: &PendingPushEntry, tz_offset_minutes: i32) -> SyncPushItemBody {
    let client_updated_at = format_epoch_ms_to_datetime(entry.client_updated_at, tz_offset_minutes);
    let numeric_id = entry
        .server_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .map(ToString::to_string);

    if entry.action == "DELETE" {
        return SyncPushItemBody {
            entity_type: entry.entity_type.to_string(),
            action: "DELETE".to_string(),
            id: numeric_id,
            client_uid: entry.client_uid.clone(),
            base_version: entry.base_version,
            client_updated_at,
            title: None,
            content: None,
            pinned: None,
            tags: None,
            description: None,
            status: None,
            priority: None,
            due_time: None,
            sort_order: None,
            completed_time: None,
            shortcut: None,
            category: None,
            use_count: None,
        };
    }

    match entry.entity_type {
        "NOTE" => SyncPushItemBody {
            entity_type: "NOTE".to_string(),
            action: "UPSERT".to_string(),
            id: numeric_id,
            client_uid: entry.client_uid.clone(),
            base_version: entry.base_version,
            client_updated_at,
            title: Some(entry.title.clone()),
            content: entry.content.clone(),
            pinned: Some(entry.pinned),
            tags: Some(entry.tags.clone()),
            description: None,
            status: None,
            priority: None,
            due_time: None,
            sort_order: None,
            completed_time: None,
            shortcut: None,
            category: None,
            use_count: None,
        },
        "TODO" => SyncPushItemBody {
            entity_type: "TODO".to_string(),
            action: "UPSERT".to_string(),
            id: numeric_id,
            client_uid: entry.client_uid.clone(),
            base_version: entry.base_version,
            client_updated_at,
            title: Some(entry.title.clone()),
            content: None,
            pinned: None,
            tags: None,
            description: entry.description.clone(),
            status: entry.status.clone(),
            priority: entry.priority.clone(),
            due_time: entry
                .due_time
                .map(|ms| format_epoch_ms_to_datetime(ms, tz_offset_minutes)),
            sort_order: Some(entry.sort_order),
            completed_time: entry
                .completed_time
                .map(|ms| format_epoch_ms_to_datetime(ms, tz_offset_minutes)),
            shortcut: None,
            category: None,
            use_count: None,
        },
        _ => SyncPushItemBody {
            entity_type: "SNIPPET".to_string(),
            action: "UPSERT".to_string(),
            id: numeric_id,
            client_uid: entry.client_uid.clone(),
            base_version: entry.base_version,
            client_updated_at,
            title: Some(entry.title.clone()),
            content: entry.content.clone(),
            pinned: None,
            tags: None,
            description: None,
            status: None,
            priority: None,
            due_time: None,
            sort_order: None,
            completed_time: None,
            shortcut: entry.shortcut.clone(),
            category: entry.category.clone(),
            use_count: Some(entry.use_count),
        },
    }
}

/// 将服务端返回的 `SyncChangeVo` 写入本地隔离库（仅在允许覆写时调用）
fn apply_server_change_to_tx(
    tx: &rusqlite::Transaction<'_>,
    change: &SyncChangeVo,
    tz_offset_minutes: i32,
    respect_local_dirty: bool,
) -> Result<(), String> {
    let entity = change.entity_type.trim().to_ascii_uppercase();
    let is_deleted = change.deleted.unwrap_or(false);
    let version = change.version.unwrap_or(0);
    let sync_seq = change.sync_seq.unwrap_or(0);
    let updated_ms = change
        .client_updated_at
        .as_deref()
        .and_then(|s| parse_datetime_to_epoch_ms(s, tz_offset_minutes))
        .unwrap_or_else(unix_epoch_ms);

    match entity.as_str() {
        "NOTE" => {
            if respect_local_dirty {
                let local_dirty: Option<i64> = tx
                    .query_row(
                        "SELECT dirty FROM ws_notes WHERE client_uid = ?1",
                        params![&change.client_uid],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|err| format!("检查本地便签脏标失败: {err}"))?;
                if local_dirty == Some(1) {
                    return Ok(());
                }
            }
            if is_deleted {
                tx.execute(
                    "DELETE FROM ws_notes WHERE client_uid = ?1",
                    params![&change.client_uid],
                )
                .map_err(|err| format!("清理远端已删便签失败: {err}"))?;
                return Ok(());
            }
            let Some(ref note) = change.note else {
                return Ok(());
            };
            let title = note.title.as_deref().unwrap_or("未命名便签");
            let content = note.content.as_deref().unwrap_or("");
            let pinned = i64::from(note.pinned.unwrap_or(false));
            let tags_json = if note.tags.is_empty() {
                None
            } else {
                serde_json::to_string(&note.tags).ok()
            };
            tx.execute(
                "INSERT INTO ws_notes (
                    client_uid, server_id, title, content, pinned, tags_json,
                    version, sync_seq, client_updated_at, deleted_local, dirty
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, 0)
                 ON CONFLICT(client_uid) DO UPDATE SET
                    server_id = excluded.server_id,
                    title = excluded.title,
                    content = excluded.content,
                    pinned = excluded.pinned,
                    tags_json = excluded.tags_json,
                    version = excluded.version,
                    sync_seq = excluded.sync_seq,
                    client_updated_at = excluded.client_updated_at,
                    deleted_local = 0,
                    dirty = 0",
                params![
                    &change.client_uid,
                    &change.id,
                    title,
                    content,
                    pinned,
                    &tags_json,
                    version,
                    sync_seq,
                    updated_ms
                ],
            )
            .map_err(|err| format!("写入远端便签快照失败: {err}"))?;
        }
        "TODO" => {
            if respect_local_dirty && !is_deleted {
                let local_dirty: Option<i64> = tx
                    .query_row(
                        "SELECT dirty FROM ws_todos WHERE client_uid = ?1",
                        params![&change.client_uid],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|err| format!("检查本地待办脏标失败: {err}"))?;
                if local_dirty == Some(1) {
                    return Ok(());
                }
            }
            if is_deleted {
                // 墓碑优先：远端已删时强制移除本地副本（即使本地存在离线脏修改）
                tx.execute(
                    "DELETE FROM ws_todos WHERE client_uid = ?1",
                    params![&change.client_uid],
                )
                .map_err(|err| format!("清理远端已删待办失败: {err}"))?;
                return Ok(());
            }
            let Some(ref todo) = change.todo else {
                return Ok(());
            };
            let title = todo.title.as_deref().unwrap_or("未命名待办");
            let status = todo.status.as_deref().unwrap_or("TODO");
            let priority = todo.priority.as_deref().unwrap_or("MEDIUM");
            let due_time = todo
                .due_time
                .as_deref()
                .and_then(|s| parse_datetime_to_epoch_ms(s, tz_offset_minutes));
            let completed_time = todo
                .completed_time
                .as_deref()
                .and_then(|s| parse_datetime_to_epoch_ms(s, tz_offset_minutes));
            let sort_order = todo.sort_order.unwrap_or(0);

            // 若截止时间未变化则保留既有 reminded_at 防止同步后重复提醒
            let existing_reminder: Option<(Option<i64>, Option<i64>)> = tx
                .query_row(
                    "SELECT due_time, reminded_at FROM ws_todos WHERE client_uid = ?1",
                    params![&change.client_uid],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .unwrap_or(None);
            let preserved_reminded_at =
                existing_reminder.and_then(
                    |(old_due, old_rem)| {
                        if old_due == due_time {
                            old_rem
                        } else {
                            None
                        }
                    },
                );

            tx.execute(
                "INSERT INTO ws_todos (
                    client_uid, server_id, title, description, status, priority,
                    due_time, sort_order, completed_time, version, sync_seq,
                    client_updated_at, deleted_local, dirty, reminded_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0, 0, ?13)
                 ON CONFLICT(client_uid) DO UPDATE SET
                    server_id = excluded.server_id,
                    title = excluded.title,
                    description = excluded.description,
                    status = excluded.status,
                    priority = excluded.priority,
                    due_time = excluded.due_time,
                    sort_order = excluded.sort_order,
                    completed_time = excluded.completed_time,
                    version = excluded.version,
                    sync_seq = excluded.sync_seq,
                    client_updated_at = excluded.client_updated_at,
                    deleted_local = 0,
                    dirty = 0,
                    reminded_at = excluded.reminded_at",
                params![
                    &change.client_uid,
                    &change.id,
                    title,
                    &todo.description,
                    status,
                    priority,
                    due_time,
                    sort_order,
                    completed_time,
                    version,
                    sync_seq,
                    updated_ms,
                    preserved_reminded_at
                ],
            )
            .map_err(|err| format!("写入远端待办快照失败: {err}"))?;
        }
        "SNIPPET" => {
            if respect_local_dirty && !is_deleted {
                let local_dirty: Option<i64> = tx
                    .query_row(
                        "SELECT dirty FROM ws_snippets WHERE client_uid = ?1",
                        params![&change.client_uid],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|err| format!("检查本地片段脏标失败: {err}"))?;
                if local_dirty == Some(1) {
                    return Ok(());
                }
            }
            if is_deleted {
                tx.execute(
                    "DELETE FROM ws_snippets WHERE client_uid = ?1",
                    params![&change.client_uid],
                )
                .map_err(|err| format!("清理远端已删片段失败: {err}"))?;
                return Ok(());
            }
            let Some(ref snippet) = change.snippet else {
                return Ok(());
            };
            let title = snippet.title.as_deref().unwrap_or("未命名片段");
            let content = snippet.content.as_deref().unwrap_or("");
            let use_count = snippet.use_count.unwrap_or(0);
            tx.execute(
                "INSERT INTO ws_snippets (
                    client_uid, server_id, title, shortcut, category, content,
                    use_count, version, sync_seq, client_updated_at, deleted_local, dirty
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, 0)
                 ON CONFLICT(client_uid) DO UPDATE SET
                    server_id = excluded.server_id,
                    title = excluded.title,
                    shortcut = excluded.shortcut,
                    category = excluded.category,
                    content = excluded.content,
                    use_count = excluded.use_count,
                    version = excluded.version,
                    sync_seq = excluded.sync_seq,
                    client_updated_at = excluded.client_updated_at,
                    deleted_local = 0,
                    dirty = 0",
                params![
                    &change.client_uid,
                    &change.id,
                    title,
                    &snippet.shortcut,
                    &snippet.category,
                    content,
                    use_count,
                    version,
                    sync_seq,
                    updated_ms
                ],
            )
            .map_err(|err| format!("写入远端片段快照失败: {err}"))?;
        }
        _ => {}
    }

    Ok(())
}

/// 在单一 SQLite 事务内收敛一批 Push 响应结果（完整实现长文本冲突副本生成与 LWW 墓碑优先）
fn reconcile_push_batch(
    vault: &ScopedLocalVault,
    batch: &[PendingPushEntry],
    results: &[SyncPushItemResultVo],
    tz_offset_minutes: i32,
    now_ms: i64,
    outcome: &mut WorkspaceSyncOutcome,
) -> Result<(), String> {
    let tx = vault
        .connection()
        .unchecked_transaction()
        .map_err(|err| format!("开启同步推送收敛事务失败: {err}"))?;

    for (idx, res) in results.iter().enumerate() {
        let entry = batch.get(idx).or_else(|| {
            res.client_uid
                .as_deref()
                .and_then(|uid| batch.iter().find(|e| e.client_uid == uid))
        });
        let client_uid = res
            .client_uid
            .as_deref()
            .or_else(|| entry.map(|e| e.client_uid.as_str()))
            .unwrap_or("");
        if client_uid.is_empty() {
            continue;
        }
        let entity_type = res
            .entity_type
            .as_deref()
            .or_else(|| entry.map(|e| e.entity_type))
            .unwrap_or("")
            .to_ascii_uppercase();
        let status = res.status.trim().to_ascii_uppercase();

        match status.as_str() {
            "APPLIED" => {
                outcome.pushed_applied += 1;
                let was_delete = res.server_deleted.unwrap_or(false)
                    || entry.is_some_and(|e| e.action == "DELETE");
                let pushed_ts = entry.map_or(0, |e| e.client_updated_at);
                let new_ver = res.version.unwrap_or(0);
                let new_seq = res.sync_seq.unwrap_or(0);

                match entity_type.as_str() {
                    "NOTE" => {
                        if was_delete {
                            tx.execute(
                                "DELETE FROM ws_notes WHERE client_uid = ?1",
                                params![client_uid],
                            )
                            .map_err(|err| format!("清理已推送删除的便签失败: {err}"))?;
                        } else {
                            tx.execute(
                                "UPDATE ws_notes
                                 SET server_id = COALESCE(?1, server_id),
                                     version = ?2,
                                     sync_seq = ?3,
                                     dirty = CASE WHEN client_updated_at = ?4 THEN 0 ELSE dirty END
                                 WHERE client_uid = ?5",
                                params![&res.id, new_ver, new_seq, pushed_ts, client_uid],
                            )
                            .map_err(|err| format!("回填已推送便签元数据失败: {err}"))?;
                        }
                    }
                    "TODO" => {
                        if was_delete {
                            tx.execute(
                                "DELETE FROM ws_todos WHERE client_uid = ?1",
                                params![client_uid],
                            )
                            .map_err(|err| format!("清理已推送删除的待办失败: {err}"))?;
                        } else {
                            tx.execute(
                                "UPDATE ws_todos
                                 SET server_id = COALESCE(?1, server_id),
                                     version = ?2,
                                     sync_seq = ?3,
                                     dirty = CASE WHEN client_updated_at = ?4 THEN 0 ELSE dirty END
                                 WHERE client_uid = ?5",
                                params![&res.id, new_ver, new_seq, pushed_ts, client_uid],
                            )
                            .map_err(|err| format!("回填已推送待办元数据失败: {err}"))?;
                        }
                    }
                    "SNIPPET" => {
                        if was_delete {
                            tx.execute(
                                "DELETE FROM ws_snippets WHERE client_uid = ?1",
                                params![client_uid],
                            )
                            .map_err(|err| format!("清理已推送删除的片段失败: {err}"))?;
                        } else {
                            tx.execute(
                                "UPDATE ws_snippets
                                 SET server_id = COALESCE(?1, server_id),
                                     version = ?2,
                                     sync_seq = ?3,
                                     dirty = CASE WHEN client_updated_at = ?4 THEN 0 ELSE dirty END
                                 WHERE client_uid = ?5",
                                params![&res.id, new_ver, new_seq, pushed_ts, client_uid],
                            )
                            .map_err(|err| format!("回填已推送片段元数据失败: {err}"))?;
                        }
                    }
                    _ => {}
                }
            }
            "STALE_IGNORED" => {
                outcome.pushed_stale += 1;
                if res.server_deleted.unwrap_or(false) {
                    match entity_type.as_str() {
                        "TODO" => {
                            tx.execute(
                                "DELETE FROM ws_todos WHERE client_uid = ?1",
                                params![client_uid],
                            )
                            .map_err(|err| format!("执行待办墓碑清理失败: {err}"))?;
                        }
                        "SNIPPET" => {
                            tx.execute(
                                "DELETE FROM ws_snippets WHERE client_uid = ?1",
                                params![client_uid],
                            )
                            .map_err(|err| format!("执行片段墓碑清理失败: {err}"))?;
                        }
                        "NOTE" => {
                            tx.execute(
                                "DELETE FROM ws_notes WHERE client_uid = ?1",
                                params![client_uid],
                            )
                            .map_err(|err| format!("执行便签墓碑清理失败: {err}"))?;
                        }
                        _ => {}
                    }
                } else if let Some(ref server_record) = res.server_record {
                    apply_server_change_to_tx(&tx, server_record, tz_offset_minutes, false)?;
                }
            }
            "CONFLICT" => {
                // 长文本便签冲突处理：先抓取本地未提交全文 -> 收敛原记录为远端态（或移除墓碑） -> 生成带新 client_uid 的脏冲突副本
                let local_snapshot: Option<(String, String, i64, Option<String>)> = tx
                    .query_row(
                        "SELECT title, content, pinned, tags_json
                         FROM ws_notes WHERE client_uid = ?1",
                        params![client_uid],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                    )
                    .optional()
                    .map_err(|err| format!("读取冲突便签本地全文失败: {err}"))?;

                let server_deleted = res.server_deleted.unwrap_or(false)
                    || res
                        .server_record
                        .as_ref()
                        .and_then(|r| r.deleted)
                        .unwrap_or(false);

                if server_deleted {
                    tx.execute(
                        "DELETE FROM ws_notes WHERE client_uid = ?1",
                        params![client_uid],
                    )
                    .map_err(|err| format!("移除远端已删的原冲突便签失败: {err}"))?;
                } else if let Some(ref server_record) = res.server_record {
                    apply_server_change_to_tx(&tx, server_record, tz_offset_minutes, false)?;
                }

                // 若本地为编辑（非删除）冲突，必须新建冲突副本完整保留本机未提交全文，绝不静默丢字
                let was_local_edit = entry.is_none_or(|e| e.action != "DELETE");
                if let Some((local_title, local_content, local_pinned, local_tags_json)) =
                    local_snapshot.filter(|_| was_local_edit)
                {
                    let copy_uid = format!("n-{}", Uuid::new_v4().simple());
                    let copy_title =
                        build_conflict_copy_title(&local_title, now_ms, tz_offset_minutes);
                    tx.execute(
                        "INSERT INTO ws_notes (
                            client_uid, server_id, title, content, pinned, tags_json,
                            version, sync_seq, client_updated_at, deleted_local, dirty
                         ) VALUES (?1, NULL, ?2, ?3, ?4, ?5, 0, 0, ?6, 0, 1)",
                        params![
                            &copy_uid,
                            &copy_title,
                            &local_content,
                            local_pinned,
                            &local_tags_json,
                            now_ms
                        ],
                    )
                    .map_err(|err| format!("新建便签冲突副本失败: {err}"))?;

                    outcome.conflict_copies.push(WorkspaceConflictCopyNotice {
                        original_client_uid: client_uid.to_string(),
                        copy_client_uid: copy_uid,
                        original_title: local_title,
                        copy_title,
                        reason: res.error_message.clone().unwrap_or_else(|| {
                            if server_deleted {
                                "远端便签已被删除，已为您自动保留本地冲突副本".to_string()
                            } else {
                                "检测到多端并发编辑，已自动保留本地冲突副本".to_string()
                            }
                        }),
                    });
                }
            }
            "REJECTED" => {
                // 配额超限（130003）或内容超限（130004）等：完整保留本地记录与脏标，不丢失用户数据
                outcome.rejected_items.push(WorkspaceSyncRejectedItem {
                    client_uid: client_uid.to_string(),
                    entity_type,
                    error_code: res.error_code,
                    error_message: res.error_message.clone().unwrap_or_else(|| {
                        "服务端拒绝该条同步写入，请检查配额或内容长度".to_string()
                    }),
                });
            }
            _ => {}
        }
    }

    tx.commit()
        .map_err(|err| format!("提交同步推送收敛事务失败: {err}"))?;
    Ok(())
}

/// 执行完整一轮 `push ➔ pull` 双向增量同步（纯可测核心，依赖真实回环网关与隔离库）
pub async fn sync_workspace_core(
    gateway: &GatewayRuntime,
    vault_manager: &VaultManager,
    ctx: &GatewayRequestContext,
    tz_offset_minutes: i32,
    now_ms: i64,
) -> (Result<WorkspaceSyncOutcome, DesktopApiError>, bool) {
    let mut outcome = WorkspaceSyncOutcome::default();

    // 1. Push 阶段：按 <= 100 条分批推送全部本地脏条目（本轮新产生的冲突副本留至下一周期推送）
    let dirty_entries =
        match vault_manager.with_active(|vault| collect_dirty_entries(vault.connection())) {
            Ok(list) => list,
            Err(err) => return (Err(DesktopApiError::business(400, err, None)), false),
        };

    for chunk in dirty_entries.chunks(WORKSPACE_MAX_PUSH_BATCH) {
        let req_body = SyncPushRequestBody {
            items: chunk
                .iter()
                .map(|entry| to_push_item_body(entry, tz_offset_minutes))
                .collect(),
        };
        let payload = match serde_json::to_value(&req_body) {
            Ok(v) => v,
            Err(err) => {
                return (
                    Err(DesktopApiError::business(
                        500,
                        format!("序列化工作空间推送请求失败: {err}"),
                        None,
                    )),
                    false,
                );
            }
        };

        let (push_res, unauth) = gateway
            .execute_json(
                Method::POST,
                "/admin/ext/workspace/sync/push",
                Some(payload),
                ctx,
            )
            .await;
        if unauth {
            return (Err(push_res.err().unwrap_or_else(unauthorized_error)), true);
        }
        let val = match push_res {
            Ok(v) => v,
            Err(err) => {
                record_sync_error(vault_manager, &err.msg);
                return (Err(err), false);
            }
        };
        let push_vo: SyncPushResponseVo = match serde_json::from_value(val) {
            Ok(parsed) => parsed,
            Err(err) => {
                let msg = format!("解析工作空间推送响应失败: {err}");
                record_sync_error(vault_manager, &msg);
                return (Err(DesktopApiError::business(500, msg, None)), false);
            }
        };

        if let Err(err) = vault_manager.with_active(|vault| {
            reconcile_push_batch(
                vault,
                chunk,
                &push_vo.results,
                tz_offset_minutes,
                now_ms,
                &mut outcome,
            )
        }) {
            record_sync_error(vault_manager, &err);
            return (Err(DesktopApiError::business(500, err, None)), false);
        }
    }

    // 2. Pull 阶段：按单调游标循环增量拉取直至 hasMore == false
    let mut cursor = match vault_manager.with_active(|vault| {
        Ok(get_sync_meta(vault.connection(), SYNC_KEY_CURSOR)?
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0))
    }) {
        Ok(c) => c,
        Err(err) => return (Err(DesktopApiError::business(400, err, None)), false),
    };

    for _page in 0..MAX_PULL_PAGES_PER_SYNC {
        let req_body = SyncPullRequestBody {
            cursor,
            limit: WORKSPACE_PULL_LIMIT,
        };
        let payload = match serde_json::to_value(&req_body) {
            Ok(v) => v,
            Err(err) => {
                return (
                    Err(DesktopApiError::business(
                        500,
                        format!("序列化工作空间拉取请求失败: {err}"),
                        None,
                    )),
                    false,
                );
            }
        };

        let (pull_res, unauth) = gateway
            .execute_json(
                Method::POST,
                "/admin/ext/workspace/sync/pull",
                Some(payload),
                ctx,
            )
            .await;
        if unauth {
            return (Err(pull_res.err().unwrap_or_else(unauthorized_error)), true);
        }
        let val = match pull_res {
            Ok(v) => v,
            Err(err) => {
                record_sync_error(vault_manager, &err.msg);
                return (Err(err), false);
            }
        };
        let pull_vo: SyncPullResponseVo = match serde_json::from_value(val) {
            Ok(parsed) => parsed,
            Err(err) => {
                let msg = format!("解析工作空间拉取响应失败: {err}");
                record_sync_error(vault_manager, &msg);
                return (Err(DesktopApiError::business(500, msg, None)), false);
            }
        };

        let change_count = pull_vo.changes.len();
        let next_cursor = pull_vo.next_cursor.max(cursor);

        if let Err(err) = vault_manager.with_active(|vault| {
            let tx = vault
                .connection()
                .unchecked_transaction()
                .map_err(|e| format!("开启增量拉取收敛事务失败: {e}"))?;
            for change in &pull_vo.changes {
                apply_server_change_to_tx(&tx, change, tz_offset_minutes, true)?;
            }
            set_sync_meta(&tx, SYNC_KEY_CURSOR, &next_cursor.to_string())?;
            tx.commit()
                .map_err(|e| format!("提交增量拉取收敛事务失败: {e}"))?;
            Ok(())
        }) {
            record_sync_error(vault_manager, &err);
            return (Err(DesktopApiError::business(500, err, None)), false);
        }

        outcome.pulled_changes += change_count;
        cursor = next_cursor;

        if !pull_vo.has_more || change_count == 0 {
            break;
        }
    }

    // 3. 记录成功同步时间并读取最新统计快照
    let state_res = vault_manager.with_active(|vault| {
        let conn = vault.connection();
        set_sync_meta(conn, SYNC_KEY_LAST_SYNC_AT, &now_ms.to_string())?;
        set_sync_meta(conn, SYNC_KEY_LAST_ERROR, "")?;
        get_workspace_sync_state(vault, false)
    });
    match state_res {
        Ok(state) => {
            outcome.state = state;
            (Ok(outcome), false)
        }
        Err(err) => (Err(DesktopApiError::business(500, err, None)), false),
    }
}

fn record_sync_error(vault_manager: &VaultManager, msg: &str) {
    let _ = vault_manager
        .with_active(|vault| set_sync_meta(vault.connection(), SYNC_KEY_LAST_ERROR, msg));
}

fn unauthorized_error() -> DesktopApiError {
    DesktopApiError {
        kind: ApiErrorKind::Unauthorized,
        code: Some(401),
        msg: "登录会话已失效，请重新登录".to_string(),
        trace_id: None,
        http_status: Some(401),
        details: None,
    }
}

// ==================== Rust 60s 待办到期提醒扫描（遵守 DND 与锁屏防窥脱敏） ====================

#[derive(Debug, Clone)]
pub struct DueTodoCandidate {
    pub client_uid: String,
    pub server_id: Option<String>,
    pub title: String,
    pub priority: String,
    pub due_time: i64,
}

/// 待办到期提醒防打扰与锁屏防窥裁决纯函数：
/// - 命中专注免打扰时段（支持跨午夜）或静音列表包含 `WORKSPACE`/`TODO` 时静默抑制返回 `None`；
/// - 处于本机快捷 PIN 锁屏态时严禁暴露待办真实标题或深链参数，返回固定脱敏占位文案；
/// - 正常解锁态返回带待办标题与精确跳转深链的提醒载荷。
pub fn evaluate_todo_due_reminder(
    candidate: &DueTodoCandidate,
    now_ms: i64,
    dnd: &FocusDndPolicy,
    is_pin_locked: bool,
    local_now_minutes: u16,
) -> Option<WorkspaceDueReminderPayload> {
    if dnd.is_silenced_at(local_now_minutes, Some("WORKSPACE"), false)
        || dnd.is_silenced_at(local_now_minutes, Some("TODO"), false)
    {
        return None;
    }

    if is_pin_locked {
        return Some(WorkspaceDueReminderPayload {
            todo_client_uid: candidate.client_uid.clone(),
            title: LOCKSCREEN_TODO_DUE_TITLE.to_string(),
            body: LOCKSCREEN_TODO_DUE_BODY.to_string(),
            biz_url: None,
            redacted_for_lockscreen: true,
            os_notified: false,
        });
    }

    let remain_ms = candidate.due_time - now_ms;
    let (title, suffix) = if remain_ms <= 0 {
        ("待办已到期".to_string(), "已到达截止时间".to_string())
    } else {
        let mins = ((remain_ms + 59_999) / 60_000).max(1);
        (
            "待办即将到期".to_string(),
            format!("将在 {mins} 分钟内到期"),
        )
    };

    let target_id = candidate
        .server_id
        .as_deref()
        .unwrap_or(&candidate.client_uid);
    let prio_prefix = if candidate.priority.eq_ignore_ascii_case("HIGH") {
        "[高优] "
    } else {
        ""
    };

    Some(WorkspaceDueReminderPayload {
        todo_client_uid: candidate.client_uid.clone(),
        title,
        body: format!("{prio_prefix}{} · {suffix}", candidate.title),
        biz_url: Some(format!("/ext/workspace?tab=todos&id={target_id}")),
        redacted_for_lockscreen: false,
        os_notified: false,
    })
}

/// 扫描当前隔离库中未来 15 分钟内 / 刚到期的未完成且未提醒待办，按 DND 与锁屏规则去重触发提醒
pub fn scan_due_todos_core(
    vault_manager: &VaultManager,
    dnd: &FocusDndPolicy,
    is_pin_locked: bool,
    now_ms: i64,
    local_now_minutes: u16,
    notifier: &dyn WorkspaceReminderNotifierPort,
) -> Result<Vec<WorkspaceDueReminderPayload>, String> {
    let window_start = now_ms - DUE_RECENT_GRACE_MS;
    let window_end = now_ms + DUE_LOOKAHEAD_MS;

    let candidates = vault_manager.with_active(|vault| {
        let mut stmt = vault
            .connection()
            .prepare(
                "SELECT client_uid, server_id, title, priority, due_time
                 FROM ws_todos
                 WHERE deleted_local = 0
                   AND status != 'DONE'
                   AND due_time IS NOT NULL
                   AND reminded_at IS NULL
                   AND due_time >= ?1
                   AND due_time <= ?2
                 ORDER BY due_time ASC",
            )
            .map_err(|err| format!("准备待办到期扫描查询失败: {err}"))?;
        let rows = stmt
            .query_map(params![window_start, window_end], |row| {
                Ok(DueTodoCandidate {
                    client_uid: row.get(0)?,
                    server_id: row.get(1)?,
                    title: row.get(2)?,
                    priority: row.get(3)?,
                    due_time: row.get(4)?,
                })
            })
            .map_err(|err| format!("执行待办到期扫描查询失败: {err}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|err| format!("读取到期候选待办失败: {err}"))
    })?;

    let mut dispatched = Vec::new();
    for candidate in candidates {
        let Some(mut payload) =
            evaluate_todo_due_reminder(&candidate, now_ms, dnd, is_pin_locked, local_now_minutes)
        else {
            continue;
        };

        let os_ok = match notifier.notify_due_todo(&payload) {
            Ok(sent) => sent,
            Err(err) => {
                log::warn!("派发待办到期系统通知失败（保留应用内回退）: {err}");
                false
            }
        };
        payload.os_notified = os_ok;

        // 写回 reminded_at 确保同一截止时间仅去重提醒一次
        let _ = vault_manager.with_active(|vault| {
            vault
                .connection()
                .execute(
                    "UPDATE ws_todos SET reminded_at = ?1 WHERE client_uid = ?2",
                    params![now_ms, &candidate.client_uid],
                )
                .map_err(|err| format!("记录待办提醒时间戳失败: {err}"))?;
            Ok(())
        });

        dispatched.push(payload);
    }

    Ok(dispatched)
}

// ==================== 进程级运行时状态与 Tauri Setup ====================

/// 托管于 `tauri::State` 的 `ext-workspace` 运行时并发同步锁与状态标记
pub struct ExtWorkspaceRuntime {
    sync_lock: AsyncMutex<()>,
    syncing: AtomicBool,
}

impl Default for ExtWorkspaceRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl ExtWorkspaceRuntime {
    pub fn new() -> Self {
        Self {
            sync_lock: AsyncMutex::new(()),
            syncing: AtomicBool::new(false),
        }
    }

    pub fn is_syncing(&self) -> bool {
        self.syncing.load(Ordering::SeqCst)
    }
}

/// 在 `lib.rs` `.setup()` `EXT:WORKSPACE` 围栏内注册命名空间隔离库迁移并启动 60s 待办到期提醒扫描协程
pub fn setup_ext_workspace(app: &AppHandle) {
    let vault = app.state::<VaultManager>();
    if let Err(err) = vault.register_extension_migration(EXT_WORKSPACE_MIGRATION_V1) {
        log::error!("注册 ext-workspace 命名空间隔离库迁移失败: {err}");
    }

    let runtime = Arc::new(ExtWorkspaceRuntime::new());
    app.manage(Arc::clone(&runtime));

    // 启动低功耗 60s 后台截止提醒扫描协程（同时支持在线与离线受控工作态）
    let bg_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(DUE_SCAN_INTERVAL_SECS));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // 首次启动先延迟一个周期，避免冷启动登录前空跑
        interval.tick().await;

        loop {
            interval.tick().await;

            let shell = bg_app.state::<ShellRuntimeState>();
            let snap = shell.snapshot();
            let logged_in = matches!(
                snap.auth_status,
                AuthStatus::Authenticated | AuthStatus::Offline
            );
            let workspace_enabled = snap
                .current_user
                .as_ref()
                .is_some_and(|u| u.enabled_extensions.iter().any(|e| e == WORKSPACE_EXT_ID));
            if !logged_in || !workspace_enabled {
                continue;
            }

            let vault_mgr = bg_app.state::<VaultManager>();
            if !vault_mgr.has_active() {
                continue;
            }

            let hub = bg_app.state::<ExtensionRuntimeHub>();
            let dnd = hub.focus_dnd();
            let is_locked = shell.is_pin_locked();
            let now_ms = unix_epoch_ms();
            let local_mins = dnd.current_local_minutes();
            let notifier = HubReminderNotifier { hub: &hub };

            if let Ok(dispatched) =
                scan_due_todos_core(&vault_mgr, &dnd, is_locked, now_ms, local_mins, &notifier)
            {
                for item in dispatched {
                    let _ = bg_app.emit(EVENT_EXT_WORKSPACE_DUE_REMINDER, &item);
                }
            }
        }
    });
}

// ==================== Tauri Command 出口（严格归入 EXT:WORKSPACE 围栏） ====================

/// 读取当前隔离库工作空间同步状态快照
#[tauri::command]
pub fn ext_workspace_get_state(
    vault: State<'_, VaultManager>,
    runtime: State<'_, Arc<ExtWorkspaceRuntime>>,
) -> Result<WorkspaceSyncStateSnapshot, DesktopApiError> {
    vault
        .with_active(|v| get_workspace_sync_state(v, runtime.is_syncing()))
        .map_err(|err| DesktopApiError::business(400, err, None))
}

/// 同步本机时区偏移分钟数至 Core 共享策略（确保日期格式化与免打扰时段无偏移误差）
#[tauri::command]
pub fn ext_workspace_set_tz_offset(hub: State<'_, ExtensionRuntimeHub>, tz_offset_minutes: i32) {
    hub.set_local_tz_offset_minutes(tz_offset_minutes);
}

/// 查询本地隔离库便签列表（支持 `>= 3` 字符 FTS5 `trigram` 与 `1~2` 字符 LIKE 混合检索）
#[tauri::command]
pub fn ext_workspace_list_notes(
    vault: State<'_, VaultManager>,
    keyword: Option<String>,
    tag: Option<String>,
) -> Result<Vec<WorkspaceNoteRecord>, DesktopApiError> {
    vault
        .with_active(|v| list_local_notes(v, keyword.as_deref(), tag.as_deref()))
        .map_err(|err| DesktopApiError::business(400, err, None))
}

/// 新建或更新本地隔离库便签并标脏
#[tauri::command]
pub fn ext_workspace_save_note(
    vault: State<'_, VaultManager>,
    input: SaveWorkspaceNoteInput,
) -> Result<WorkspaceNoteRecord, DesktopApiError> {
    let now_ms = unix_epoch_ms();
    vault
        .with_active(|v| upsert_local_note(v, input, now_ms))
        .map_err(|err| DesktopApiError::business(400, err, None))
}

/// 删除本地隔离库便签
#[tauri::command]
pub fn ext_workspace_delete_note(
    vault: State<'_, VaultManager>,
    client_uid: String,
) -> Result<bool, DesktopApiError> {
    let now_ms = unix_epoch_ms();
    vault
        .with_active(|v| delete_local_note(v, &client_uid, now_ms))
        .map_err(|err| DesktopApiError::business(400, err, None))
}

/// 查询本地隔离库待办列表
#[tauri::command]
pub fn ext_workspace_list_todos(
    vault: State<'_, VaultManager>,
    keyword: Option<String>,
    status: Option<String>,
) -> Result<Vec<WorkspaceTodoRecord>, DesktopApiError> {
    vault
        .with_active(|v| list_local_todos(v, keyword.as_deref(), status.as_deref()))
        .map_err(|err| DesktopApiError::business(400, err, None))
}

/// 新建或更新本地隔离库待办并标脏
#[tauri::command]
pub fn ext_workspace_save_todo(
    vault: State<'_, VaultManager>,
    input: SaveWorkspaceTodoInput,
) -> Result<WorkspaceTodoRecord, DesktopApiError> {
    let now_ms = unix_epoch_ms();
    vault
        .with_active(|v| upsert_local_todo(v, input, now_ms))
        .map_err(|err| DesktopApiError::business(400, err, None))
}

/// 拖拽看板跨列流转与列内排序事务批量落盘
#[tauri::command]
pub fn ext_workspace_reorder_todos(
    vault: State<'_, VaultManager>,
    updates: Vec<ReorderTodoItemInput>,
) -> Result<usize, DesktopApiError> {
    let now_ms = unix_epoch_ms();
    vault
        .with_active(|v| reorder_local_todos(v, &updates, now_ms))
        .map_err(|err| DesktopApiError::business(400, err, None))
}

/// 删除本地隔离库待办
#[tauri::command]
pub fn ext_workspace_delete_todo(
    vault: State<'_, VaultManager>,
    client_uid: String,
) -> Result<bool, DesktopApiError> {
    let now_ms = unix_epoch_ms();
    vault
        .with_active(|v| delete_local_todo(v, &client_uid, now_ms))
        .map_err(|err| DesktopApiError::business(400, err, None))
}

/// 查询本地隔离库常用文本片段列表
#[tauri::command]
pub fn ext_workspace_list_snippets(
    vault: State<'_, VaultManager>,
    keyword: Option<String>,
    category: Option<String>,
) -> Result<Vec<WorkspaceSnippetRecord>, DesktopApiError> {
    vault
        .with_active(|v| list_local_snippets(v, keyword.as_deref(), category.as_deref()))
        .map_err(|err| DesktopApiError::business(400, err, None))
}

/// 新建或更新本地隔离库常用片段并标脏
#[tauri::command]
pub fn ext_workspace_save_snippet(
    vault: State<'_, VaultManager>,
    input: SaveWorkspaceSnippetInput,
) -> Result<WorkspaceSnippetRecord, DesktopApiError> {
    let now_ms = unix_epoch_ms();
    vault
        .with_active(|v| upsert_local_snippet(v, input, now_ms))
        .map_err(|err| DesktopApiError::business(400, err, None))
}

/// 复制常用片段至系统剪贴板并递增本地累计使用次数
#[tauri::command]
pub fn ext_workspace_use_snippet(
    app: AppHandle,
    vault: State<'_, VaultManager>,
    client_uid: String,
) -> Result<WorkspaceSnippetRecord, DesktopApiError> {
    let now_ms = unix_epoch_ms();
    let updated = vault
        .with_active(|v| increment_local_snippet_use_count(v, &client_uid, now_ms))
        .map_err(|err| DesktopApiError::business(400, err, None))?;
    app.clipboard()
        .write_text(updated.content.clone())
        .map_err(|err| DesktopApiError::business(500, format!("复制文本片段失败: {err}"), None))?;
    Ok(updated)
}

/// 删除本地隔离库常用文本片段
#[tauri::command]
pub fn ext_workspace_delete_snippet(
    vault: State<'_, VaultManager>,
    client_uid: String,
) -> Result<bool, DesktopApiError> {
    let now_ms = unix_epoch_ms();
    vault
        .with_active(|v| delete_local_snippet(v, &client_uid, now_ms))
        .map_err(|err| DesktopApiError::business(400, err, None))
}

/// Spotlight 离线受控态与片段秒搜专用：检索当前账号隔离库便签、待办与片段
#[tauri::command]
pub fn ext_workspace_search_local(
    vault: State<'_, VaultManager>,
    keyword: String,
    limit: Option<usize>,
) -> Result<Vec<WorkspaceLocalSearchHit>, DesktopApiError> {
    vault
        .with_active(|v| search_local_workspace(v, &keyword, limit.unwrap_or(5)))
        .map_err(|err| DesktopApiError::business(400, err, None))
}

/// 执行一轮序列化保护的 `push ➔ pull` 双向增量同步并广播同步结果事件
#[tauri::command]
pub async fn ext_workspace_sync_now(
    app: AppHandle,
    shell: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault: State<'_, VaultManager>,
    hub: State<'_, ExtensionRuntimeHub>,
    runtime: State<'_, Arc<ExtWorkspaceRuntime>>,
    tz_offset_minutes: Option<i32>,
) -> Result<WorkspaceSyncOutcome, DesktopApiError> {
    if let Some(offset) = tz_offset_minutes {
        hub.set_local_tz_offset_minutes(offset);
    }
    let effective_tz = hub.focus_dnd().effective_tz_offset_minutes();

    let _guard = runtime.sync_lock.lock().await;
    runtime.syncing.store(true, Ordering::SeqCst);

    let ctx_res = build_gateway_context(&shell, true, None);
    let ctx = match ctx_res {
        Ok(c) => c,
        Err(err) => {
            runtime.syncing.store(false, Ordering::SeqCst);
            return Err(err);
        }
    };

    let now_ms = unix_epoch_ms();
    let (res, triggered_401) =
        sync_workspace_core(&gateway, &vault, &ctx, effective_tz, now_ms).await;
    runtime.syncing.store(false, Ordering::SeqCst);

    if triggered_401 {
        handle_session_expired(&app, &shell, &vault, &ctx.profile_id);
    }

    let outcome = res?;
    let _ = app.emit(EVENT_EXT_WORKSPACE_SYNCED, &outcome);
    Ok(outcome)
}

// ==================== Rust 最高接缝离线单元测试 ====================

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use serde_json::json;
    use tempfile::tempdir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;
    use crate::core::secrets::{CredentialVault, InMemorySecretBackend, KeyringMode};
    use crate::core::vault::VaultScope;

    #[derive(Default)]
    struct MockReminderNotifier {
        sent: Mutex<Vec<WorkspaceDueReminderPayload>>,
    }

    impl WorkspaceReminderNotifierPort for MockReminderNotifier {
        fn notify_due_todo(&self, payload: &WorkspaceDueReminderPayload) -> Result<bool, String> {
            self.sent.lock().unwrap().push(payload.clone());
            Ok(true)
        }
    }

    async fn spawn_workspace_stub_server<F>(handler: F) -> String
    where
        F: Fn(String, String, String) -> (String, String) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let addr = listener.local_addr().expect("addr");
        let handler = Arc::new(handler);

        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let h = Arc::clone(&handler);
                tokio::spawn(async move {
                    let mut raw = Vec::new();
                    let mut tmp = [0u8; 4096];
                    let mut expected_total: Option<usize> = None;

                    loop {
                        let n = socket.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        raw.extend_from_slice(&tmp[..n]);
                        let header_end = if expected_total.is_none() {
                            raw.windows(4).position(|w| w == b"\r\n\r\n")
                        } else {
                            None
                        };
                        if let Some(pos) = header_end {
                            let header_str = String::from_utf8_lossy(&raw[..pos]);
                            let content_len = header_str
                                .lines()
                                .find_map(|line| {
                                    let (k, v) = line.split_once(':')?;
                                    if k.trim().eq_ignore_ascii_case("content-length") {
                                        v.trim().parse::<usize>().ok()
                                    } else {
                                        None
                                    }
                                })
                                .unwrap_or(0);
                            expected_total = Some(pos + 4 + content_len);
                        }
                        if expected_total.is_some_and(|total| raw.len() >= total) {
                            break;
                        }
                    }

                    if raw.is_empty() {
                        return;
                    }
                    let req = String::from_utf8_lossy(&raw);
                    let (head, body) = req.split_once("\r\n\r\n").unwrap_or((&req, ""));
                    let first_line = head.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("GET").to_string();
                    let path = parts.next().unwrap_or("/").to_string();
                    let (headers, resp_body) = h(method, path, body.to_string());
                    let _ = socket.write_all(headers.as_bytes()).await;
                    let _ = socket.write_all(resp_body.as_bytes()).await;
                    let _ = socket.flush().await;
                });
            }
        });

        format!("http://127.0.0.1:{}", addr.port())
    }

    fn json_ok_response(body: String) -> (String, String) {
        let headers = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        (headers, body)
    }

    #[test]
    fn datetime_roundtrip_and_conflict_title_formatting_are_exact() {
        let tz = 8 * 60; // UTC+8
        let ts = parse_datetime_to_epoch_ms("2026-12-30 17:35:08", tz).expect("parse datetime");
        assert_eq!(format_epoch_ms_to_datetime(ts, tz), "2026-12-30 17:35:08");
        assert_eq!(
            format_epoch_ms_to_conflict_stamp(ts, tz),
            "2026-12-30 17:35"
        );
        assert_eq!(
            build_conflict_copy_title("年度架构复盘", ts, tz),
            "年度架构复盘（冲突副本 2026-12-30 17:35）"
        );
        // 闰年日期校验
        let leap = parse_datetime_to_epoch_ms("2024-02-29T00:05:00", tz).expect("leap day");
        assert_eq!(format_epoch_ms_to_datetime(leap, tz), "2024-02-29 00:05:00");
        // 超长标题安全截断 <= 200 字符
        let long_title = "测".repeat(220);
        let conflict_title = build_conflict_copy_title(&long_title, ts, tz);
        assert!(conflict_title.chars().count() <= NOTE_TITLE_MAX_CHARS);
        assert!(conflict_title.ends_with("（冲突副本 2026-12-30 17:35）"));
    }

    #[test]
    fn offline_vault_persists_across_reopen_and_supports_fts5_trigram_and_short_like() {
        let dir = tempdir().expect("tempdir");
        let scope = VaultScope {
            profile_id: "prod".into(),
            owner_tenant_id: "88".into(),
            user_id: "u1".into(),
        };

        let manager = VaultManager::new(dir.path().to_path_buf());
        manager
            .register_extension_migration(EXT_WORKSPACE_MIGRATION_V1)
            .expect("register migration");
        manager.activate(scope.clone()).expect("activate");

        let now = 1_798_620_000_000i64;
        let (note_uid, todo_a, todo_b, snippet_uid) = manager
            .with_active(|vault| {
                let n = upsert_local_note(
                    vault,
                    SaveWorkspaceNoteInput {
                        client_uid: None,
                        title: "桌面端离线架构记录".into(),
                        content: "# 概述\n支持隔离库检索与冲突副本自动留存。".into(),
                        pinned: Some(true),
                        tags: Some(vec!["架构".into(), "离线".into()]),
                    },
                    now,
                )?;
                let t1 = upsert_local_todo(
                    vault,
                    SaveWorkspaceTodoInput {
                        client_uid: None,
                        title: "核对季度预算报表".into(),
                        description: Some("财务部周五截止".into()),
                        status: Some("TODO".into()),
                        priority: Some("HIGH".into()),
                        due_time: Some(now + 600_000),
                        sort_order: Some(0),
                    },
                    now,
                )?;
                let t2 = upsert_local_todo(
                    vault,
                    SaveWorkspaceTodoInput {
                        client_uid: None,
                        title: "整理会议纪要".into(),
                        description: None,
                        status: Some("TODO".into()),
                        priority: Some("MEDIUM".into()),
                        due_time: None,
                        sort_order: Some(10),
                    },
                    now,
                )?;
                // 模拟跨列拖拽排序：t2 移入 DOING，t1 留在 TODO
                reorder_local_todos(
                    vault,
                    &[
                        ReorderTodoItemInput {
                            client_uid: t2.client_uid.clone(),
                            status: "DOING".into(),
                            sort_order: 0,
                        },
                        ReorderTodoItemInput {
                            client_uid: t1.client_uid.clone(),
                            status: "TODO".into(),
                            sort_order: 5,
                        },
                    ],
                    now + 1000,
                )?;
                let s = upsert_local_snippet(
                    vault,
                    SaveWorkspaceSnippetInput {
                        client_uid: None,
                        title: "审批同意标准话术".into(),
                        shortcut: Some("/ok".into()),
                        category: Some("审批".into()),
                        content: "情况核实无误，同意按流程执行。".into(),
                    },
                    now,
                )?;
                let _ = increment_local_snippet_use_count(vault, &s.client_uid, now + 2000)?;
                Ok((n.client_uid, t1.client_uid, t2.client_uid, s.client_uid))
            })
            .expect("seed offline workspace");

        // 模拟应用重启：关闭并重新打开隔离库，所有离线数据完好保留
        manager.close_active();
        manager.activate(scope).expect("reopen vault");

        manager
            .with_active(|vault| {
                // >= 3 字符中文 FTS5 trigram 精确命中正文连续子串
                let fts_hits = list_local_notes(vault, Some("冲突副本"), None)?;
                assert_eq!(fts_hits.len(), 1);
                assert_eq!(fts_hits[0].client_uid, note_uid);
                assert!(fts_hits[0].pinned);
                assert_eq!(fts_hits[0].tags, vec!["架构", "离线"]);

                // 1~2 字符短词自动走参数化 LIKE 准确命中
                let short_hits = list_local_notes(vault, Some("离线"), None)?;
                assert_eq!(short_hits.len(), 1);

                // 待办拖拽结果持久保留
                let doing = list_local_todos(vault, None, Some("DOING"))?;
                assert_eq!(doing.len(), 1);
                assert_eq!(doing[0].client_uid, todo_b);
                let todos = list_local_todos(vault, None, Some("TODO"))?;
                assert_eq!(todos.len(), 1);
                assert_eq!(todos[0].client_uid, todo_a);
                assert_eq!(todos[0].sort_order, 5);

                // 片段使用次数保留且离线聚合检索命中三类实体
                let snippets = list_local_snippets(vault, Some("/ok"), None)?;
                assert_eq!(snippets.len(), 1);
                assert_eq!(snippets[0].client_uid, snippet_uid);
                assert_eq!(snippets[0].use_count, 1);

                let local_search = search_local_workspace(vault, "审批", 5)?;
                assert_eq!(local_search.len(), 1);
                assert_eq!(local_search[0].entity_type, "SNIPPET");
                assert_eq!(
                    local_search[0].snippet_content.as_deref(),
                    Some("情况核实无误，同意按流程执行。")
                );
                Ok(())
            })
            .expect("verify persisted workspace");
    }

    #[tokio::test]
    async fn real_loopback_push_pull_handles_note_conflict_copies_tombstone_lww_and_rejected() {
        let dir = tempdir().expect("tempdir");
        let vault = VaultManager::new(dir.path().to_path_buf());
        vault
            .register_extension_migration(EXT_WORKSPACE_MIGRATION_V1)
            .expect("register migration");
        vault
            .activate(VaultScope {
                profile_id: "prod".into(),
                owner_tenant_id: "88".into(),
                user_id: "u1".into(),
            })
            .expect("activate");

        let tz = 8 * 60;
        let now_ms = parse_datetime_to_epoch_ms("2026-12-30 14:20:00", tz).unwrap();

        // 预置 5 条离线脏数据：
        // 1. note-conflict-ver：并发版本冲突
        // 2. note-conflict-del：远端已删墓碑冲突
        // 3. todo-stale-del：远端已删待办（STALE_IGNORED 墓碑优先，绝不复活）
        // 4. snippet-stale-lww：远端较新片段（STALE_IGNORED 覆写本地）
        // 5. note-rejected：服务端返回 130003 配额拒收（保留本地脏数据不丢失）
        vault
            .with_active(|v| {
                let conn = v.connection();
                conn.execute(
                    "INSERT INTO ws_notes (client_uid, server_id, title, content, pinned, tags_json, version, sync_seq, client_updated_at, deleted_local, dirty)
                     VALUES
                       ('note-conflict-ver', '1001', '季度复盘草稿', '本机离线补充的完整段落 A', 1, '[\"复盘\"]', 1, 10, ?1, 0, 1),
                       ('note-conflict-del', '1002', '临时灵感记录', '远端已删但本机续写的正文 B', 0, NULL, 2, 11, ?1, 0, 1),
                       ('note-rejected', NULL, '超配额新便签', '不能被静默丢弃的正文 C', 0, NULL, 0, 0, ?1, 0, 1)",
                    params![now_ms],
                )
                .map_err(|e| e.to_string())?;
                conn.execute(
                    "INSERT INTO ws_todos (client_uid, server_id, title, status, priority, sort_order, version, sync_seq, client_updated_at, deleted_local, dirty)
                     VALUES ('todo-stale-del', '2001', '已删僵尸待办', 'DOING', 'HIGH', 0, 1, 12, ?1, 0, 1)",
                    params![now_ms],
                )
                .map_err(|e| e.to_string())?;
                conn.execute(
                    "INSERT INTO ws_snippets (client_uid, server_id, title, shortcut, category, content, use_count, version, sync_seq, client_updated_at, deleted_local, dirty)
                     VALUES ('snippet-stale-lww', '3001', '旧标题', '/sql', '开发', 'SELECT 1;', 1, 1, 13, ?1, 0, 1)",
                    params![now_ms],
                )
                .map_err(|e| e.to_string())?;
                Ok(())
            })
            .expect("seed dirty items");

        let credentials = Arc::new(CredentialVault::with_backend(
            Arc::new(InMemorySecretBackend::new(KeyringMode::OsNative)),
            None,
        ));
        credentials
            .set_session_token("prod", "tok-workspace-sync")
            .expect("seed token");
        let gateway = Arc::new(GatewayRuntime::new(Arc::clone(&credentials)));

        let base_url = spawn_workspace_stub_server(move |_method, path, body| {
            if path == "/admin/ext/workspace/sync/push" {
                let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                let items = parsed
                    .get("items")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let results: Vec<Value> = items
                    .iter()
                    .map(|item| {
                        let uid = item.get("clientUid").and_then(Value::as_str).unwrap_or("");
                        match uid {
                            "note-conflict-ver" => json!({
                                "clientUid": uid,
                                "entityType": "NOTE",
                                "status": "CONFLICT",
                                "errorMessage": "远端便签版本已变更，请生成冲突副本",
                                "id": "1001",
                                "version": 3,
                                "syncSeq": 20,
                                "serverDeleted": false,
                                "serverRecord": {
                                    "entityType": "NOTE",
                                    "id": "1001",
                                    "clientUid": uid,
                                    "version": 3,
                                    "syncSeq": 20,
                                    "deleted": false,
                                    "clientUpdatedAt": "2026-12-30 14:18:00",
                                    "note": {
                                        "title": "季度复盘草稿（云端版）",
                                        "content": "另一台设备提交的云端最新正文",
                                        "pinned": true,
                                        "tags": ["复盘", "云端"]
                                    }
                                }
                            }),
                            "note-conflict-del" => json!({
                                "clientUid": uid,
                                "entityType": "NOTE",
                                "status": "CONFLICT",
                                "errorMessage": "远端便签已被删除，请保留本地冲突副本",
                                "id": "1002",
                                "version": 3,
                                "syncSeq": 21,
                                "serverDeleted": true,
                                "serverRecord": {
                                    "entityType": "NOTE",
                                    "id": "1002",
                                    "clientUid": uid,
                                    "version": 3,
                                    "syncSeq": 21,
                                    "deleted": true,
                                    "clientUpdatedAt": "2026-12-30 14:19:00",
                                    "note": { "title": "临时灵感记录", "tags": [] }
                                }
                            }),
                            "todo-stale-del" => json!({
                                "clientUid": uid,
                                "entityType": "TODO",
                                "status": "STALE_IGNORED",
                                "id": "2001",
                                "version": 2,
                                "syncSeq": 22,
                                "serverDeleted": true,
                                "serverRecord": {
                                    "entityType": "TODO",
                                    "id": "2001",
                                    "clientUid": uid,
                                    "version": 2,
                                    "syncSeq": 22,
                                    "deleted": true,
                                    "clientUpdatedAt": "2026-12-30 14:19:30"
                                }
                            }),
                            "snippet-stale-lww" => json!({
                                "clientUid": uid,
                                "entityType": "SNIPPET",
                                "status": "STALE_IGNORED",
                                "id": "3001",
                                "version": 4,
                                "syncSeq": 23,
                                "serverDeleted": false,
                                "serverRecord": {
                                    "entityType": "SNIPPET",
                                    "id": "3001",
                                    "clientUid": uid,
                                    "version": 4,
                                    "syncSeq": 23,
                                    "deleted": false,
                                    "clientUpdatedAt": "2026-12-30 14:25:00",
                                    "snippet": {
                                        "title": "云端更新 SQL 片段",
                                        "shortcut": "/sql-v2",
                                        "category": "研发",
                                        "content": "SELECT id, name FROM sys_user LIMIT 10;",
                                        "useCount": 9
                                    }
                                }
                            }),
                            "note-rejected" => json!({
                                "clientUid": uid,
                                "entityType": "NOTE",
                                "status": "REJECTED",
                                "errorCode": 130003,
                                "errorMessage": "个人便签数量已达上限 500"
                            }),
                            _ => json!({
                                "clientUid": uid,
                                "entityType": "NOTE",
                                "status": "APPLIED",
                                "id": "9999",
                                "version": 0,
                                "syncSeq": 24,
                                "serverDeleted": false
                            }),
                        }
                    })
                    .collect();

                return json_ok_response(
                    json!({
                        "code": 200,
                        "msg": "ok",
                        "data": { "latestCursor": "25", "results": results }
                    })
                    .to_string(),
                );
            }

            if path == "/admin/ext/workspace/sync/pull" {
                let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                let cursor = parsed.get("cursor").and_then(Value::as_i64).unwrap_or(0);
                if cursor == 0 {
                    return json_ok_response(
                        json!({
                            "code": 200,
                            "msg": "ok",
                            "data": {
                                "nextCursor": "30",
                                "latestCursor": "31",
                                "hasMore": true,
                                "changes": [
                                    {
                                        "entityType": "TODO",
                                        "id": "2099",
                                        "clientUid": "todo-from-cloud",
                                        "version": 0,
                                        "syncSeq": "30",
                                        "deleted": false,
                                        "clientUpdatedAt": "2026-12-30 14:20:00",
                                        "todo": {
                                            "title": "云端同步下来的待办",
                                            "description": "另一端创建",
                                            "status": "TODO",
                                            "priority": "MEDIUM",
                                            "sortOrder": 1
                                        }
                                    }
                                ]
                            }
                        })
                        .to_string(),
                    );
                }
                return json_ok_response(
                    json!({
                        "code": 200,
                        "msg": "ok",
                        "data": {
                            "nextCursor": "31",
                            "latestCursor": "31",
                            "hasMore": false,
                            "changes": []
                        }
                    })
                    .to_string(),
                );
            }

            json_ok_response(json!({ "code": 404, "msg": "not found" }).to_string())
        })
        .await;

        let ctx = GatewayRequestContext {
            profile_id: "prod".into(),
            api_base_url: base_url,
            device_id: "dt-win-0123456789abcdef0123456789abcdef".into(),
            app_version: "0.1.0".into(),
            accept_language: "zh-CN".into(),
            tenant_id: Some("88".into()),
            user_id: Some("u1".into()),
            attach_auth: true,
        };

        let (res, unauth) = sync_workspace_core(&gateway, &vault, &ctx, tz, now_ms).await;
        assert!(!unauth);
        let outcome = res.expect("sync workspace core");

        // 1. 两个长文本便签冲突（版本冲突 + 远端已删墓碑冲突）均生成标题锁定格式的本地脏冲突副本
        assert_eq!(outcome.conflict_copies.len(), 2);
        assert!(outcome
            .conflict_copies
            .iter()
            .any(|c| c.copy_title == "季度复盘草稿（冲突副本 2026-12-30 14:20）"));
        assert!(outcome
            .conflict_copies
            .iter()
            .any(|c| c.copy_title == "临时灵感记录（冲突副本 2026-12-30 14:20）"));

        // 2. 130003 拒收项如实上报且本地未丢失
        assert_eq!(outcome.rejected_items.len(), 1);
        assert_eq!(outcome.rejected_items[0].error_code, Some(130003));
        assert_eq!(outcome.pushed_stale, 2);
        assert_eq!(outcome.pulled_changes, 1);
        assert_eq!(outcome.state.cursor, 31);

        // 3. 核验隔离库最终态：原冲突便签收敛云端、已删原便签移除、冲突副本完整保留本机全文且标脏、
        //    墓碑待办彻底清理绝不复活、陈旧片段被云端 LWW 覆写、拉取新待办落库
        vault
            .with_active(|v| {
                let notes = list_local_notes(v, None, None)?;
                let cloud_note = notes
                    .iter()
                    .find(|n| n.client_uid == "note-conflict-ver")
                    .expect("original note converged");
                assert_eq!(cloud_note.title, "季度复盘草稿（云端版）");
                assert!(!cloud_note.dirty);
                assert_eq!(cloud_note.version, 3);

                assert!(
                    !notes.iter().any(|n| n.client_uid == "note-conflict-del"),
                    "远端已删原便签须移除"
                );

                let copy_ver = notes
                    .iter()
                    .find(|n| n.title == "季度复盘草稿（冲突副本 2026-12-30 14:20）")
                    .expect("version conflict copy");
                assert_eq!(copy_ver.content, "本机离线补充的完整段落 A");
                assert!(copy_ver.dirty);
                assert!(copy_ver.server_id.is_none());

                let copy_del = notes
                    .iter()
                    .find(|n| n.title == "临时灵感记录（冲突副本 2026-12-30 14:20）")
                    .expect("tombstone conflict copy");
                assert_eq!(copy_del.content, "远端已删但本机续写的正文 B");
                assert!(copy_del.dirty);

                let rejected = notes
                    .iter()
                    .find(|n| n.client_uid == "note-rejected")
                    .expect("rejected note must stay locally");
                assert!(rejected.dirty);

                let todos = list_local_todos(v, None, None)?;
                assert!(
                    !todos.iter().any(|t| t.client_uid == "todo-stale-del"),
                    "远端已删待办严禁因离线编辑复活"
                );
                assert!(todos.iter().any(|t| t.client_uid == "todo-from-cloud"));

                let snippets = list_local_snippets(v, None, None)?;
                assert_eq!(snippets.len(), 1);
                assert_eq!(snippets[0].title, "云端更新 SQL 片段");
                assert_eq!(snippets[0].use_count, 9);
                assert!(!snippets[0].dirty);
                Ok(())
            })
            .expect("verify final vault state");
    }

    #[test]
    fn due_todo_scanner_deduplicates_and_enforces_focus_dnd_and_pin_lock_redaction() {
        let dir = tempdir().expect("tempdir");
        let vault = VaultManager::new(dir.path().to_path_buf());
        vault
            .register_extension_migration(EXT_WORKSPACE_MIGRATION_V1)
            .expect("register migration");
        vault
            .activate(VaultScope {
                profile_id: "prod".into(),
                owner_tenant_id: "88".into(),
                user_id: "u1".into(),
            })
            .expect("activate");

        let now_ms = 1_798_630_000_000i64;
        vault
            .with_active(|v| {
                // 命中：10 分钟后到期（未完成）
                upsert_local_todo(
                    v,
                    SaveWorkspaceTodoInput {
                        client_uid: Some("todo-soon".into()),
                        title: "提交绝密并购财务尽调报告".into(),
                        description: None,
                        status: Some("DOING".into()),
                        priority: Some("HIGH".into()),
                        due_time: Some(now_ms + 10 * 60 * 1000),
                        sort_order: Some(0),
                    },
                    now_ms,
                )?;
                // 命中：3 分钟前刚到期（未完成）
                upsert_local_todo(
                    v,
                    SaveWorkspaceTodoInput {
                        client_uid: Some("todo-just-due".into()),
                        title: "确认合同盖章回传".into(),
                        description: None,
                        status: Some("TODO".into()),
                        priority: Some("MEDIUM".into()),
                        due_time: Some(now_ms - 3 * 60 * 1000),
                        sort_order: Some(10),
                    },
                    now_ms,
                )?;
                // 忽略：已完成
                upsert_local_todo(
                    v,
                    SaveWorkspaceTodoInput {
                        client_uid: Some("todo-done".into()),
                        title: "已完成待办".into(),
                        description: None,
                        status: Some("DONE".into()),
                        priority: Some("HIGH".into()),
                        due_time: Some(now_ms + 5 * 60 * 1000),
                        sort_order: Some(20),
                    },
                    now_ms,
                )?;
                // 忽略：2 小时后到期（超出 15 分钟窗口）
                upsert_local_todo(
                    v,
                    SaveWorkspaceTodoInput {
                        client_uid: Some("todo-later".into()),
                        title: "稍后处理".into(),
                        description: None,
                        status: Some("TODO".into()),
                        priority: Some("LOW".into()),
                        due_time: Some(now_ms + 120 * 60 * 1000),
                        sort_order: Some(30),
                    },
                    now_ms,
                )?;
                Ok(())
            })
            .expect("seed due todos");

        let notifier = MockReminderNotifier::default();

        // 1. 跨午夜专注免打扰时段（22:00 ~ 08:00，当前 23:30）：静默抑制 0 提醒且不误标已提醒
        let overnight_dnd = FocusDndPolicy {
            dnd_enabled: true,
            dnd_start_time: Some("22:00".into()),
            dnd_end_time: Some("08:00".into()),
            muted_types: Vec::new(),
            allow_urgent_breakthrough: true,
            local_tz_offset_minutes: Some(480),
        };
        let dnd_hits = scan_due_todos_core(
            &vault,
            &overnight_dnd,
            false,
            now_ms,
            23 * 60 + 30,
            &notifier,
        )
        .expect("scan in dnd");
        assert!(dnd_hits.is_empty());
        assert!(notifier.sent.lock().unwrap().is_empty());

        // 2. PIN 锁屏态（非免打扰 10:00）：仅发送脱敏占位提醒，严禁泄露任何真实待办标题与 bizUrl
        let no_dnd = FocusDndPolicy::default();
        let locked_hits = scan_due_todos_core(&vault, &no_dnd, true, now_ms, 10 * 60, &notifier)
            .expect("scan while locked");
        assert_eq!(locked_hits.len(), 2);
        for item in &locked_hits {
            assert!(item.redacted_for_lockscreen);
            assert_eq!(item.title, LOCKSCREEN_TODO_DUE_TITLE);
            assert_eq!(item.body, LOCKSCREEN_TODO_DUE_BODY);
            assert_eq!(item.biz_url, None);
            assert!(!item.body.contains("绝密并购"));
            assert!(!item.body.contains("合同盖章"));
        }

        // 3. 去重校验：立即再跑第二轮扫描，已提醒待办不再重复提醒
        let second_round = scan_due_todos_core(
            &vault,
            &no_dnd,
            false,
            now_ms + 60_000,
            10 * 60 + 1,
            &notifier,
        )
        .expect("second scan");
        assert!(second_round.is_empty());
        assert_eq!(notifier.sent.lock().unwrap().len(), 2);

        // 4. 修改截止时间后自动重置 reminded_at，解锁态再次扫描正常展示清晰标题与深链
        vault
            .with_active(|v| {
                upsert_local_todo(
                    v,
                    SaveWorkspaceTodoInput {
                        client_uid: Some("todo-soon".into()),
                        title: "提交绝密并购财务尽调报告".into(),
                        description: None,
                        status: Some("DOING".into()),
                        priority: Some("HIGH".into()),
                        due_time: Some(now_ms + 12 * 60 * 1000),
                        sort_order: Some(0),
                    },
                    now_ms + 60_000,
                )?;
                Ok(())
            })
            .expect("reschedule due time");

        let unlocked_hits = scan_due_todos_core(
            &vault,
            &no_dnd,
            false,
            now_ms + 60_000,
            10 * 60 + 1,
            &notifier,
        )
        .expect("unlocked scan");
        assert_eq!(unlocked_hits.len(), 1);
        assert!(!unlocked_hits[0].redacted_for_lockscreen);
        assert!(unlocked_hits[0].body.contains("提交绝密并购财务尽调报告"));
        assert_eq!(
            unlocked_hits[0].biz_url.as_deref(),
            Some("/ext/workspace?tab=todos&id=todo-soon")
        );
    }
}
