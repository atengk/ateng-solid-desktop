//! `ext-file` 官方桌面扩展原生 500 MB 流式断点快传、截屏一键出链与个人文件下载直开运行时模块。
//!
//! 架构不变量与主流程概览：
//! 1. **命名空间隔离库续传表（`ext_id = 'file'`，`file_upload_tasks`）**：
//!    - 仅记录本地源文件路径、`file_size`、`file_mtime`、`content_sha256`、`upload_token` 与 `uploaded_parts` JSON，
//!      **严禁将 500 MB 源文件拷贝进隔离库**；
//!    - 应用重启或重新打开队列时，将残留未完成态（`QUEUED` / `HASHING` / `UPLOADING`）安全收敛为 `PAUSED`（可续传）。
//! 2. **三模流式断点快传引擎（最大 2 文件并发 × 单文件 3 分片并发）**：
//!    - 流式 256 KB 分块计算 SHA-256（绝不将整文件载入内存）➔ 调用 `POST /admin/ext/file/my/upload/init`；
//!    - 命中 `instantUploaded == true` 一步入库完成（秒传）；
//!    - 未命中时按 `uploadMode` 分派：`SERVER_PROXY` 走 `PUT /admin/ext/file/my/upload/proxy/{uploadToken}/{partNumber}`；
//!      `PRESIGNED_SINGLE` / `PRESIGNED_MULTIPART` 走 `GatewayRuntime::put_presigned_bytes_with_headers`（**隔离客户端，零 `satoken-admin` 泄漏**）；
//!    - 全部完成后调 `POST /admin/ext/file/my/upload/confirm` 入库；用户取消时调 `POST /admin/ext/file/my/upload/abort`；
//!    - 续传时先校验 `local_path` 仍存在且 `file_size` + `file_mtime` 未变更，再调用 `GET /admin/ext/file/my/upload/session/{uploadToken}`
//!      合并服务端已确认分片并续签剩余分片预签名 URL；若文件变动或会话过期（如 `110004`），标记为需重建提示一键重传。
//! 3. **截屏标注「一键快传并复制外链」闭环**：
//!    - 接收标注后 PNG 字节落入当前隔离库 `temp/` ➔ 复用 Rust 个人快传管线完成确认入库 ➔ 自动调用
//!      `POST /admin/ext/file/my/shares` 创建默认 `7` 天有效、无提取码的受控外链 ➔ 将
//!      `<apiBaseUrl>/public/ext/file/share/{shareCode}` 写入系统剪贴板 ➔ 无论成功或失败均立即物理删除 `temp/` 临时图。
//!
//! @author Ateng
//! @since 2026-12-30

use std::collections::{BTreeSet, HashMap};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use reqwest::Method;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::core::brand::{EVENT_EXT_FILE_CAPTURE_SHARED, EVENT_EXT_FILE_UPLOAD_UPDATED};
use crate::core::commands::{build_gateway_context, handle_session_expired};
use crate::core::extension_hub::{broadcast_extension_hub, ExtensionRuntimeHub};
use crate::core::gateway::{ApiErrorKind, DesktopApiError, GatewayRequestContext, GatewayRuntime};
use crate::core::state::ShellRuntimeState;
use crate::core::vault::{ExtensionMigration, ScopedLocalVault, VaultManager};

// ==================== 常量与命名空间 SQLite 迁移 ====================

/// `ext-file` 命名空间隔离库标识
pub const FILE_EXT_ID: &str = "file";

/// 最大同时上传文件数（Spec 13D 第 4.6 节：`2` 文件并发）
pub const MAX_CONCURRENT_FILE_UPLOADS: usize = 2;

/// 单文件最大同时上传分片数（Spec 13D 第 4.6 节：`3` 路分片并发）
pub const MAX_CONCURRENT_PARTS_PER_FILE: usize = 3;

/// 单文件最大允许体积上限（500 MB）
pub const MAX_UPLOAD_FILE_BYTES: u64 = 500 * 1024 * 1024;

/// 后端上传会话无效/过期业务错误码（与 `ExtFileResultCode.UPLOAD_SESSION_INVALID` 对齐）
pub const CODE_UPLOAD_SESSION_INVALID: i64 = 110004;

/// 流式 SHA-256 读缓冲大小（256 KB）
const HASH_READ_BUF_SIZE: usize = 256 * 1024;

/// `ext-file` 命名空间隔离库 v1 迁移 SQL（严禁复制源文件进隔离库，仅记录路径/校验和/分片进度）
pub const EXT_FILE_MIGRATION_V1: ExtensionMigration = ExtensionMigration {
    ext_id: FILE_EXT_ID,
    version: 1,
    name: "001_init_ext_file_upload_tasks",
    sql: "
CREATE TABLE IF NOT EXISTS file_upload_tasks (
  task_id           TEXT PRIMARY KEY,
  local_path        TEXT NOT NULL,
  file_name         TEXT NOT NULL,
  file_size         INTEGER NOT NULL,
  file_mtime        INTEGER NOT NULL,
  content_sha256    TEXT,
  upload_token      TEXT,
  upload_mode       TEXT,
  chunk_size        INTEGER,
  total_parts       INTEGER NOT NULL DEFAULT 1,
  uploaded_parts    TEXT NOT NULL DEFAULT '[]',
  status            TEXT NOT NULL DEFAULT 'QUEUED',
  error_message     TEXT,
  result_file_id    TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_file_upload_tasks_updated
  ON file_upload_tasks(updated_at DESC);
",
};

// ==================== 对外数据结构与后端 1:1 契约 ====================

/// 本地断点上传任务快照（暴露给右侧统一抽屉与「快传与外链」视图）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileUploadTaskRecord {
    pub task_id: String,
    pub local_path: String,
    pub file_name: String,
    pub file_size: u64,
    pub file_mtime: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upload_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upload_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chunk_size: Option<u64>,
    pub total_parts: u32,
    pub uploaded_parts: Vec<u32>,
    /// 状态：`QUEUED` | `HASHING` | `UPLOADING` | `PAUSED` | `COMPLETED` | `FAILED` | `CANCELLED` | `NEEDS_REBUILD`
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_file_id: Option<String>,
    pub instant_uploaded: bool,
    pub progress_percent: u8,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 截屏一键快传并复制受控外链结果
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CaptureQuickShareResult {
    pub file_id: String,
    pub file_name: String,
    pub share_id: String,
    pub share_code: String,
    pub share_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expire_time: Option<String>,
}

/// 个人快传文件本机下载并打开/定位结果
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersonalFileDownloadResult {
    pub file_id: String,
    pub file_name: String,
    pub local_path: String,
    pub byte_size: u64,
    pub revealed_in_dir: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadPartUrlVo {
    part_number: u32,
    upload_url: String,
    #[serde(default)]
    headers: HashMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtFileIdVo {
    #[serde(deserialize_with = "deserialize_string_or_i64")]
    id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadInitVo {
    #[serde(default)]
    upload_token: Option<String>,
    #[serde(default)]
    upload_mode: Option<String>,
    #[serde(default, deserialize_with = "deserialize_opt_u64_or_string")]
    part_size: Option<u64>,
    #[serde(default)]
    total_parts: Option<u32>,
    #[serde(default)]
    upload_url: Option<String>,
    #[serde(default)]
    upload_headers: HashMap<String, String>,
    #[serde(default)]
    part_urls: Vec<UploadPartUrlVo>,
    #[serde(default)]
    instant_uploaded: bool,
    #[serde(default)]
    file: Option<ExtFileIdVo>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadSessionVo {
    #[serde(default)]
    upload_mode: Option<String>,
    #[serde(default, deserialize_with = "deserialize_opt_u64_or_string")]
    part_size: Option<u64>,
    #[serde(default)]
    total_parts: Option<u32>,
    #[serde(default)]
    uploaded_parts: Vec<u32>,
    #[serde(default)]
    upload_url: Option<String>,
    #[serde(default)]
    upload_headers: HashMap<String, String>,
    #[serde(default)]
    remaining_part_urls: Vec<UploadPartUrlVo>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileShareCreatedVo {
    #[serde(deserialize_with = "deserialize_string_or_i64")]
    id: String,
    share_code: String,
    #[serde(default)]
    expire_time: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileAccessUrlVo {
    url: String,
}

fn deserialize_string_or_i64<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = Value::deserialize(deserializer)?;
    match val {
        Value::String(s) => Ok(s),
        Value::Number(n) => Ok(n.to_string()),
        _ => Ok(String::new()),
    }
}

/// 兼容后端 Jackson 将 `Long`（如分片大小 `partSize`）序列化为 JSON 字符串或数值的反序列化器；
/// 遇到非法字符串或负数时显式返回解析错误，避免静默归零导致后续分片计算异常。
fn deserialize_opt_u64_or_string<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = Option::<Value>::deserialize(deserializer)?;
    match val {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => n
            .as_u64()
            .map(Some)
            .ok_or_else(|| serde::de::Error::custom(format!("非法非负整数字段: {n}"))),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                trimmed.parse::<u64>().map(Some).map_err(|err| {
                    serde::de::Error::custom(format!("无法解析整数字段 {s:?}: {err}"))
                })
            }
        }
        Some(other) => Err(serde::de::Error::custom(format!(
            "期望非负整数或数字字符串，实际为: {other}"
        ))),
    }
}

// ==================== 最外缘薄 Trait 接缝（剪贴板与文件管理器定位） ====================

/// 剪贴板写入与文件定位最外缘薄端口（单测注入内存桩，生产调 Tauri 插件）
pub trait FileOsBridgePort: Send + Sync {
    fn write_clipboard_text(&self, text: &str) -> Result<(), String>;
    fn open_local_path(&self, path: &Path) -> Result<(), String>;
    fn reveal_local_path(&self, path: &Path) -> Result<(), String>;
}

struct TauriFileOsBridge {
    app: AppHandle,
}

impl TauriFileOsBridge {
    fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl FileOsBridgePort for TauriFileOsBridge {
    fn write_clipboard_text(&self, text: &str) -> Result<(), String> {
        self.app
            .clipboard()
            .write_text(text.to_string())
            .map_err(|err| format!("写入系统剪贴板失败: {err}"))
    }

    fn open_local_path(&self, path: &Path) -> Result<(), String> {
        self.app
            .opener()
            .open_path(path.to_string_lossy().into_owned(), None::<&str>)
            .map_err(|err| format!("调用系统默认程序打开文件失败: {err}"))
    }

    fn reveal_local_path(&self, path: &Path) -> Result<(), String> {
        self.app
            .opener()
            .reveal_item_in_dir(path)
            .map_err(|err| format!("在文件管理器中定位文件失败: {err}"))
    }
}

// ==================== 工具函数：流式 SHA-256、MIME 推断、路径与进度 ====================

fn unix_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 构造公开外链提取地址：`<apiBaseUrl>/public/ext/file/share/{shareCode}`（与双轨管理端 1:1 对齐）
pub fn build_public_share_url(api_base_url: &str, share_code: &str) -> String {
    let base = api_base_url.trim().trim_end_matches('/');
    let code = share_code.trim();
    format!("{base}/public/ext/file/share/{code}")
}

/// 读取本地文件的 `(byte_size, mtime_ms)` 元数据用于上传初始化与续传完整性校验
pub fn inspect_local_file_meta(path: &Path) -> Result<(u64, i64), String> {
    let meta = fs::metadata(path).map_err(|err| format!("无法读取本地源文件元数据: {err}"))?;
    if !meta.is_file() {
        return Err("所选路径不是普通文件".to_string());
    }
    let size = meta.len();
    if size == 0 {
        return Err("不允许上传 0 字节空文件".to_string());
    }
    if size > MAX_UPLOAD_FILE_BYTES {
        return Err("单个文件大小超出 500 MB 桌面快传上限".to_string());
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Ok((size, mtime_ms))
}

/// 流式 256 KB 分块计算文件 SHA-256（64 位小写十六进制），绝不将大文件一次性加载入内存
pub fn compute_file_sha256_streaming(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|err| format!("打开源文件计算 SHA-256 失败: {err}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; HASH_READ_BUF_SIZE];
    loop {
        let read_n = file
            .read(&mut buf)
            .map_err(|err| format!("流式读取源文件计算 SHA-256 失败: {err}"))?;
        if read_n == 0 {
            break;
        }
        hasher.update(&buf[..read_n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// 读取指定 1-based 分片的精确字节区间（严禁全文件读入内存）
pub fn read_file_part_bytes(
    path: &Path,
    file_size: u64,
    chunk_size: u64,
    part_number: u32,
) -> Result<Vec<u8>, String> {
    if part_number == 0 || chunk_size == 0 {
        return Err("分片编号或分片大小非法".to_string());
    }
    let offset = u64::from(part_number - 1).saturating_mul(chunk_size);
    if offset >= file_size {
        return Err(format!("分片 {part_number} 偏移越界"));
    }
    let len = (file_size - offset).min(chunk_size) as usize;
    let mut file = File::open(path).map_err(|err| format!("打开源文件读取分片失败: {err}"))?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|err| format!("定位源文件分片偏移失败: {err}"))?;
    let mut buf = vec![0u8; len];
    file.read_exact(&mut buf)
        .map_err(|err| format!("读取源文件分片 #{part_number} 失败: {err}"))?;
    Ok(buf)
}

/// 按扩展名推断常见 MIME 类型（供初始化与预签名直传）
pub fn guess_mime_type(file_name: &str) -> &'static str {
    let ext = Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "pdf" => "application/pdf",
        "txt" | "log" | "md" => "text/plain",
        "csv" => "text/csv",
        "json" => "application/json",
        "zip" => "application/zip",
        "gz" | "tgz" => "application/gzip",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "mp4" => "video/mp4",
        _ => "application/octet-stream",
    }
}

/// 净化落盘文件名防路径穿越与非法字符
pub fn sanitize_download_filename(raw_name: &str, fallback_prefix: &str) -> String {
    let base = raw_name.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let mut cleaned = String::with_capacity(base.len());
    for ch in base.chars() {
        let bad = ch.is_control()
            || matches!(
                ch,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'
            );
        if bad {
            cleaned.push('_');
        } else {
            cleaned.push(ch);
        }
    }
    while cleaned.contains("..") {
        cleaned = cleaned.replace("..", "_");
    }
    let trimmed = cleaned.trim_matches(['.', ' ', '_']);
    if trimmed.is_empty() {
        format!("{fallback_prefix}.bin")
    } else if trimmed.chars().count() > 120 {
        trimmed.chars().take(120).collect()
    } else {
        trimmed.to_string()
    }
}

/// 在目标目录中解析不覆写同名已有文件的安全落盘路径
pub fn resolve_unique_download_path(dir: &Path, safe_name: &str) -> PathBuf {
    let candidate = dir.join(safe_name);
    if !candidate.exists() {
        return candidate;
    }
    let (stem, ext) = match safe_name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && !e.is_empty() && e.len() <= 16 => (s, Some(e)),
        _ => (safe_name, None),
    };
    for idx in 1..=999 {
        let name = match ext {
            Some(e) => format!("{stem} ({idx}).{e}"),
            None => format!("{stem} ({idx})"),
        };
        let next = dir.join(name);
        if !next.exists() {
            return next;
        }
    }
    dir.join(format!("{}-{safe_name}", Uuid::new_v4().simple()))
}

fn parse_uploaded_parts(raw: &str) -> Vec<u32> {
    serde_json::from_str::<Vec<u32>>(raw).unwrap_or_default()
}

fn compute_progress_percent(status: &str, total_parts: u32, uploaded_parts: &[u32]) -> u8 {
    match status {
        "COMPLETED" => 100,
        "HASHING" => 5,
        _ => {
            if total_parts == 0 || uploaded_parts.is_empty() {
                0
            } else {
                let ratio = (uploaded_parts.len() as u64 * 95) / u64::from(total_parts);
                (ratio.min(99)) as u8
            }
        }
    }
}

fn is_active_upload_status(status: &str) -> bool {
    matches!(status, "QUEUED" | "HASHING" | "UPLOADING")
}

// ==================== 隔离库 `file_upload_tasks` CRUD ====================

fn row_to_task_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<FileUploadTaskRecord> {
    let file_size: i64 = row.get(3)?;
    let chunk_size: Option<i64> = row.get(8)?;
    let total_parts: i64 = row.get(9)?;
    let uploaded_json: String = row.get(10)?;
    let status: String = row.get(11)?;
    let uploaded_parts = parse_uploaded_parts(&uploaded_json);
    let total_u32 = u32::try_from(total_parts.max(1)).unwrap_or(1);
    let progress_percent = compute_progress_percent(&status, total_u32, &uploaded_parts);
    let upload_mode: Option<String> = row.get(7)?;
    let instant_uploaded = upload_mode.as_deref() == Some("INSTANT");

    Ok(FileUploadTaskRecord {
        task_id: row.get(0)?,
        local_path: row.get(1)?,
        file_name: row.get(2)?,
        file_size: u64::try_from(file_size.max(0)).unwrap_or(0),
        file_mtime: row.get(4)?,
        content_sha256: row.get(5)?,
        upload_token: row.get(6)?,
        upload_mode,
        chunk_size: chunk_size.and_then(|v| u64::try_from(v).ok()),
        total_parts: total_u32,
        uploaded_parts,
        status,
        error_message: row.get(12)?,
        result_file_id: row.get(13)?,
        instant_uploaded,
        progress_percent,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
    })
}

/// 列出隔离库中全部上传任务（按最近更新倒序）
pub fn list_upload_tasks_from_vault(
    vault: &ScopedLocalVault,
) -> Result<Vec<FileUploadTaskRecord>, String> {
    let mut stmt = vault
        .connection()
        .prepare(
            "SELECT task_id, local_path, file_name, file_size, file_mtime, content_sha256,
                    upload_token, upload_mode, chunk_size, total_parts, uploaded_parts,
                    status, error_message, result_file_id, created_at, updated_at
             FROM file_upload_tasks
             ORDER BY updated_at DESC",
        )
        .map_err(|err| format!("准备上传任务列表查询失败: {err}"))?;
    let rows = stmt
        .query_map([], row_to_task_record)
        .map_err(|err| format!("执行上传任务列表查询失败: {err}"))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|err| format!("读取上传任务列表失败: {err}"))
}

/// 按 `task_id` 读取单条上传任务
pub fn get_upload_task_from_vault(
    vault: &ScopedLocalVault,
    task_id: &str,
) -> Result<Option<FileUploadTaskRecord>, String> {
    vault
        .connection()
        .query_row(
            "SELECT task_id, local_path, file_name, file_size, file_mtime, content_sha256,
                    upload_token, upload_mode, chunk_size, total_parts, uploaded_parts,
                    status, error_message, result_file_id, created_at, updated_at
             FROM file_upload_tasks WHERE task_id = ?1",
            params![task_id],
            row_to_task_record,
        )
        .optional()
        .map_err(|err| format!("查询上传任务失败: {err}"))
}

/// 应用重启后将遗留的进行中任务安全收敛为 `PAUSED`（可续传），绝不自动重传或丢失记录
pub fn mark_incomplete_tasks_paused(vault: &ScopedLocalVault) -> Result<usize, String> {
    let changed = vault
        .connection()
        .execute(
            "UPDATE file_upload_tasks
             SET status = 'PAUSED', updated_at = ?1
             WHERE status IN ('QUEUED', 'HASHING', 'UPLOADING')",
            params![unix_epoch_ms()],
        )
        .map_err(|err| format!("收敛重启残留上传任务状态失败: {err}"))?;
    Ok(changed)
}

/// 在隔离库中登记一条新的本地上传任务（仅索引源文件路径与元数据，严禁拷贝 500 MB 文件）
pub fn insert_upload_task(
    vault: &ScopedLocalVault,
    local_path: &Path,
) -> Result<FileUploadTaskRecord, String> {
    let (file_size, file_mtime) = inspect_local_file_meta(local_path)?;
    let file_name = local_path
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("unnamed.bin")
        .to_string();
    let task_id = format!("up-{}", Uuid::new_v4().simple());
    let now = unix_epoch_ms();
    let path_str = local_path.to_string_lossy().into_owned();

    vault
        .connection()
        .execute(
            "INSERT INTO file_upload_tasks (
                task_id, local_path, file_name, file_size, file_mtime, content_sha256,
                upload_token, upload_mode, chunk_size, total_parts, uploaded_parts,
                status, error_message, result_file_id, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, NULL, NULL, 1, '[]', 'QUEUED', NULL, NULL, ?6, ?6)",
            params![
                &task_id,
                &path_str,
                &file_name,
                file_size as i64,
                file_mtime,
                now
            ],
        )
        .map_err(|err| format!("登记上传任务失败: {err}"))?;

    get_upload_task_from_vault(vault, &task_id)?
        .ok_or_else(|| "新建上传任务后未能读取记录".to_string())
}

#[allow(clippy::too_many_arguments)]
fn update_task_fields(
    vault_manager: &VaultManager,
    task_id: &str,
    status: &str,
    content_sha256: Option<&str>,
    upload_token: Option<&str>,
    upload_mode: Option<&str>,
    chunk_size: Option<u64>,
    total_parts: Option<u32>,
    uploaded_parts: Option<&[u32]>,
    error_message: Option<&str>,
    result_file_id: Option<&str>,
) -> Option<FileUploadTaskRecord> {
    let now = unix_epoch_ms();
    let parts_json =
        uploaded_parts.map(|p| serde_json::to_string(p).unwrap_or_else(|_| "[]".into()));
    vault_manager
        .with_active(|vault| {
            vault
                .connection()
                .execute(
                    "UPDATE file_upload_tasks
                     SET status = ?1,
                         content_sha256 = COALESCE(?2, content_sha256),
                         upload_token = COALESCE(?3, upload_token),
                         upload_mode = COALESCE(?4, upload_mode),
                         chunk_size = COALESCE(?5, chunk_size),
                         total_parts = COALESCE(?6, total_parts),
                         uploaded_parts = COALESCE(?7, uploaded_parts),
                         error_message = ?8,
                         result_file_id = COALESCE(?9, result_file_id),
                         updated_at = ?10
                     WHERE task_id = ?11",
                    params![
                        status,
                        content_sha256,
                        upload_token,
                        upload_mode,
                        chunk_size.map(|v| v as i64),
                        total_parts.map(i64::from),
                        parts_json.as_deref(),
                        error_message,
                        result_file_id,
                        now,
                        task_id
                    ],
                )
                .map_err(|err| format!("更新上传任务状态失败: {err}"))?;
            get_upload_task_from_vault(vault, task_id)
        })
        .ok()
        .flatten()
}

fn delete_upload_task_row(vault: &ScopedLocalVault, task_id: &str) -> Result<bool, String> {
    let affected = vault
        .connection()
        .execute(
            "DELETE FROM file_upload_tasks WHERE task_id = ?1",
            params![task_id],
        )
        .map_err(|err| format!("删除上传任务记录失败: {err}"))?;
    Ok(affected > 0)
}

fn count_active_uploads(vault_manager: &VaultManager) -> u32 {
    vault_manager
        .with_active(|vault| {
            let count: i64 = vault
                .connection()
                .query_row(
                    "SELECT COUNT(1) FROM file_upload_tasks WHERE status IN ('QUEUED', 'HASHING', 'UPLOADING')",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            Ok(u32::try_from(count.max(0)).unwrap_or(0))
        })
        .unwrap_or(0)
}

// ==================== 进程级并发上传控制器（2 文件 × 3 分片） ====================

/// 托管于 `tauri::State` 的 `ext-file` 并发上传调度控制器
pub struct ExtFileUploadRuntime {
    /// 限制全局最多同时上传 `2` 个文件
    file_semaphore: Arc<Semaphore>,
    /// 单任务暂停/取消协作信号表
    cancel_flags: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// 记录已执行过重启状态收敛的隔离库目录哈希（避免运行期误暂停正在上传的任务）
    reconciled_vault_dir: Mutex<Option<String>>,
}

impl Default for ExtFileUploadRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl ExtFileUploadRuntime {
    pub fn new() -> Self {
        Self {
            file_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_FILE_UPLOADS)),
            cancel_flags: Mutex::new(HashMap::new()),
            reconciled_vault_dir: Mutex::new(None),
        }
    }

    pub fn register_cancel_flag(&self, task_id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        let mut guard = self.cancel_flags.lock().unwrap_or_else(|p| p.into_inner());
        guard.insert(task_id.to_string(), Arc::clone(&flag));
        flag
    }

    pub fn signal_cancel(&self, task_id: &str) {
        let guard = self.cancel_flags.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(flag) = guard.get(task_id) {
            flag.store(true, Ordering::SeqCst);
        }
    }

    pub fn clear_cancel_flag(&self, task_id: &str) {
        let mut guard = self.cancel_flags.lock().unwrap_or_else(|p| p.into_inner());
        guard.remove(task_id);
    }

    /// 首次打开当前隔离库队列时将应用上次异常退出残留的进行中任务收敛为 `PAUSED`
    pub fn ensure_reconciled_after_restart(&self, vault_manager: &VaultManager) {
        let Some(scope) = vault_manager.active_scope() else {
            return;
        };
        let hash = scope.dir_hash();
        let mut guard = self
            .reconciled_vault_dir
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if guard.as_deref() == Some(hash.as_str()) {
            return;
        }
        let _ = vault_manager.with_active(mark_incomplete_tasks_paused);
        *guard = Some(hash);
    }
}

// ==================== 核心上传、断点续传、截屏一键出链与下载逻辑 ====================

#[derive(Debug, Clone)]
enum PartUploadTarget {
    ServerProxy {
        upload_token: String,
    },
    PresignedSingle {
        url: String,
        headers: HashMap<String, String>,
    },
    PresignedMultipart {
        part_urls: HashMap<u32, (String, HashMap<String, String>)>,
    },
}

/// 验证本地源文件是否存在且体积与 `mtime` 未被篡改（断点续传前强校验）
pub fn verify_resume_source_unchanged(task: &FileUploadTaskRecord) -> Result<(), String> {
    let path = Path::new(&task.local_path);
    if !path.is_file() {
        return Err("本地源文件已被移动或删除，请重建上传任务".to_string());
    }
    let (size, mtime) = inspect_local_file_meta(path)?;
    if size != task.file_size || mtime != task.file_mtime {
        return Err("检测到本地源文件已被修改，原有续传会话已失效，请一键重建上传".to_string());
    }
    Ok(())
}

/// 执行单条上传或断点续传完整状态机（纯可测核心，支持 3 路分片并发、零 `satoken-admin` 预签名直传与进度回调）
#[allow(clippy::too_many_arguments)]
pub async fn run_upload_task_core<F>(
    gateway: Arc<GatewayRuntime>,
    vault_manager: &VaultManager,
    runtime: &ExtFileUploadRuntime,
    ctx: &GatewayRequestContext,
    task_id: &str,
    resume_existing: bool,
    mut on_progress: F,
) -> (Result<FileUploadTaskRecord, DesktopApiError>, bool)
where
    F: FnMut(&FileUploadTaskRecord),
{
    let initial_task = match vault_manager.with_active(|v| get_upload_task_from_vault(v, task_id)) {
        Ok(Some(t)) => t,
        Ok(None) => {
            return (
                Err(DesktopApiError::business(404, "上传任务不存在", None)),
                false,
            );
        }
        Err(err) => return (Err(DesktopApiError::business(400, err, None)), false),
    };

    let cancel_flag = runtime.register_cancel_flag(task_id);
    let _file_permit = match runtime.file_semaphore.clone().acquire_owned().await {
        Ok(p) => p,
        Err(_) => {
            runtime.clear_cancel_flag(task_id);
            return (
                Err(DesktopApiError::business(500, "上传队列调度器已关闭", None)),
                false,
            );
        }
    };

    let local_path = PathBuf::from(&initial_task.local_path);
    let mime_type = guess_mime_type(&initial_task.file_name);

    // 1. 续传分支 vs 首次初始化分支
    let (upload_token, upload_mode, chunk_size, total_parts, mut uploaded_set, target) =
        if resume_existing {
            if let Err(changed_err) = verify_resume_source_unchanged(&initial_task) {
                if let Some(updated) = update_task_fields(
                    vault_manager,
                    task_id,
                    "NEEDS_REBUILD",
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some(&changed_err),
                    None,
                ) {
                    on_progress(&updated);
                }
                runtime.clear_cancel_flag(task_id);
                return (
                    Err(DesktopApiError::business(409, changed_err, None)),
                    false,
                );
            }

            if let Some(existing_token) = initial_task
                .upload_token
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let session_path = format!("/admin/ext/file/my/upload/session/{existing_token}");
                let (sess_res, unauth) = gateway
                    .execute_json(Method::GET, &session_path, None, ctx)
                    .await;
                if unauth {
                    runtime.clear_cancel_flag(task_id);
                    return (Err(sess_res.err().unwrap_or_else(unauthorized_error)), true);
                }
                match sess_res {
                    Ok(val) => {
                        let sess: UploadSessionVo = match serde_json::from_value(val) {
                            Ok(parsed) => parsed,
                            Err(err) => {
                                let msg = format!("解析续传会话响应失败: {err}");
                                mark_failed(
                                    vault_manager,
                                    task_id,
                                    "FAILED",
                                    &msg,
                                    &mut on_progress,
                                );
                                runtime.clear_cancel_flag(task_id);
                                return (Err(DesktopApiError::business(500, msg, None)), false);
                            }
                        };
                        let mode = sess
                            .upload_mode
                            .or_else(|| initial_task.upload_mode.clone())
                            .unwrap_or_else(|| "SERVER_PROXY".to_string());
                        let p_size = sess
                            .part_size
                            .or(initial_task.chunk_size)
                            .unwrap_or(initial_task.file_size.max(1))
                            .max(1);
                        let t_parts = sess.total_parts.unwrap_or(initial_task.total_parts).max(1);
                        let mut merged: BTreeSet<u32> =
                            initial_task.uploaded_parts.iter().copied().collect();
                        merged.extend(sess.uploaded_parts);

                        let target = match mode.as_str() {
                            "PRESIGNED_SINGLE" => PartUploadTarget::PresignedSingle {
                                url: sess.upload_url.unwrap_or_default(),
                                headers: sess.upload_headers,
                            },
                            "PRESIGNED_MULTIPART" => {
                                let mut map = HashMap::new();
                                for p in sess.remaining_part_urls {
                                    map.insert(p.part_number, (p.upload_url, p.headers));
                                }
                                PartUploadTarget::PresignedMultipart { part_urls: map }
                            }
                            _ => PartUploadTarget::ServerProxy {
                                upload_token: existing_token.to_string(),
                            },
                        };

                        let merged_vec: Vec<u32> = merged.iter().copied().collect();
                        if let Some(updated) = update_task_fields(
                            vault_manager,
                            task_id,
                            "UPLOADING",
                            None,
                            Some(existing_token),
                            Some(&mode),
                            Some(p_size),
                            Some(t_parts),
                            Some(&merged_vec),
                            None,
                            None,
                        ) {
                            on_progress(&updated);
                        }
                        (
                            existing_token.to_string(),
                            mode,
                            p_size,
                            t_parts,
                            merged,
                            target,
                        )
                    }
                    Err(err) => {
                        let next_status = if err.code == Some(CODE_UPLOAD_SESSION_INVALID) {
                            "NEEDS_REBUILD"
                        } else {
                            "FAILED"
                        };
                        let msg = if err.code == Some(CODE_UPLOAD_SESSION_INVALID) {
                            "服务端续传会话已过期或失效，请点击重建上传".to_string()
                        } else {
                            err.msg.clone()
                        };
                        mark_failed(vault_manager, task_id, next_status, &msg, &mut on_progress);
                        runtime.clear_cancel_flag(task_id);
                        return (Err(err), false);
                    }
                }
            } else {
                // 尚未拿到 upload_token 即暂停过：回退至完整初始化流程
                match initialize_fresh_upload(
                    &gateway,
                    vault_manager,
                    ctx,
                    &initial_task,
                    &local_path,
                    mime_type,
                    &cancel_flag,
                    &mut on_progress,
                )
                .await
                {
                    InitFlowOutcome::InstantCompleted(done_task) => {
                        runtime.clear_cancel_flag(task_id);
                        return (Ok(done_task), false);
                    }
                    InitFlowOutcome::Ready(ready) => ready,
                    InitFlowOutcome::Failed(err, unauth) => {
                        runtime.clear_cancel_flag(task_id);
                        return (Err(err), unauth);
                    }
                }
            }
        } else {
            match initialize_fresh_upload(
                &gateway,
                vault_manager,
                ctx,
                &initial_task,
                &local_path,
                mime_type,
                &cancel_flag,
                &mut on_progress,
            )
            .await
            {
                InitFlowOutcome::InstantCompleted(done_task) => {
                    runtime.clear_cancel_flag(task_id);
                    return (Ok(done_task), false);
                }
                InitFlowOutcome::Ready(ready) => ready,
                InitFlowOutcome::Failed(err, unauth) => {
                    runtime.clear_cancel_flag(task_id);
                    return (Err(err), unauth);
                }
            }
        };

    // 2. 确定剩余未传分片并按最多 3 路分片并发上传
    let pending_parts: Vec<u32> = (1..=total_parts)
        .filter(|p| !uploaded_set.contains(p))
        .collect();

    if !pending_parts.is_empty() {
        let part_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_PARTS_PER_FILE));
        let mut join_set = tokio::task::JoinSet::new();
        let target_arc = Arc::new(target);

        for part_num in pending_parts {
            let permit = match part_sem.clone().acquire_owned().await {
                Ok(p) => p,
                Err(_) => break,
            };
            if cancel_flag.load(Ordering::SeqCst) {
                drop(permit);
                break;
            }
            let gw = Arc::clone(&gateway);
            let ctx_clone = ctx.clone();
            let path_clone = local_path.clone();
            let file_size = initial_task.file_size;
            let tgt = Arc::clone(&target_arc);
            let cancel_inner = Arc::clone(&cancel_flag);
            let content_type_str = mime_type.to_string();

            join_set.spawn(async move {
                let _guard = permit;
                if cancel_inner.load(Ordering::SeqCst) {
                    return (
                        part_num,
                        Err(DesktopApiError {
                            kind: ApiErrorKind::Cancelled,
                            code: None,
                            msg: "上传已暂停或取消".to_string(),
                            trace_id: None,
                            http_status: None,
                            details: None,
                        }),
                        false,
                    );
                }

                let bytes = match tokio::task::spawn_blocking(move || {
                    read_file_part_bytes(&path_clone, file_size, chunk_size, part_num)
                })
                .await
                {
                    Ok(Ok(b)) => b,
                    Ok(Err(err)) => {
                        return (
                            part_num,
                            Err(DesktopApiError::business(400, err, None)),
                            false,
                        );
                    }
                    Err(err) => {
                        return (
                            part_num,
                            Err(DesktopApiError::business(
                                500,
                                format!("读取文件分片任务异常: {err}"),
                                None,
                            )),
                            false,
                        );
                    }
                };

                match tgt.as_ref() {
                    PartUploadTarget::ServerProxy { upload_token } => {
                        let proxy_path =
                            format!("/admin/ext/file/my/upload/proxy/{upload_token}/{part_num}");
                        let (res, unauth) =
                            gw.put_binary_part(&proxy_path, bytes, &ctx_clone).await;
                        (part_num, res.map(|_| ()), unauth)
                    }
                    PartUploadTarget::PresignedSingle { url, headers } => {
                        if url.trim().is_empty() {
                            return (
                                part_num,
                                Err(DesktopApiError::business(
                                    500,
                                    "服务端未返回单文件预签名直传地址",
                                    None,
                                )),
                                false,
                            );
                        }
                        let res = gw
                            .put_presigned_bytes_with_headers(
                                url,
                                bytes,
                                Some(&content_type_str),
                                Some(headers),
                            )
                            .await
                            .map(|_| ());
                        (part_num, res, false)
                    }
                    PartUploadTarget::PresignedMultipart { part_urls } => {
                        let Some((url, headers)) = part_urls.get(&part_num) else {
                            return (
                                part_num,
                                Err(DesktopApiError::business(
                                    500,
                                    format!("缺少分片 #{part_num} 的预签名直传地址"),
                                    None,
                                )),
                                false,
                            );
                        };
                        let res = gw
                            .put_presigned_bytes_with_headers(url, bytes, None, Some(headers))
                            .await
                            .map(|_| ());
                        (part_num, res, false)
                    }
                }
            });
        }

        let mut first_error: Option<(DesktopApiError, bool)> = None;
        while let Some(joined) = join_set.join_next().await {
            match joined {
                Ok((part_num, Ok(()), _)) => {
                    uploaded_set.insert(part_num);
                    let sorted_parts: Vec<u32> = uploaded_set.iter().copied().collect();
                    if let Some(updated) = update_task_fields(
                        vault_manager,
                        task_id,
                        "UPLOADING",
                        None,
                        Some(&upload_token),
                        Some(&upload_mode),
                        Some(chunk_size),
                        Some(total_parts),
                        Some(&sorted_parts),
                        None,
                        None,
                    ) {
                        on_progress(&updated);
                    }
                }
                Ok((_, Err(err), unauth)) => {
                    if first_error.is_none() {
                        first_error = Some((err, unauth));
                    }
                    cancel_flag.store(true, Ordering::SeqCst);
                }
                Err(join_err) => {
                    if first_error.is_none() {
                        first_error = Some((
                            DesktopApiError::business(
                                500,
                                format!("分片上传任务异常: {join_err}"),
                                None,
                            ),
                            false,
                        ));
                    }
                    cancel_flag.store(true, Ordering::SeqCst);
                }
            }
        }

        if let Some((err, unauth)) = first_error {
            if err.kind == ApiErrorKind::Cancelled {
                if let Some(paused) = update_task_fields(
                    vault_manager,
                    task_id,
                    "PAUSED",
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                ) {
                    on_progress(&paused);
                }
            } else {
                mark_failed(vault_manager, task_id, "FAILED", &err.msg, &mut on_progress);
            }
            runtime.clear_cancel_flag(task_id);
            return (Err(err), unauth);
        }
    }

    if cancel_flag.load(Ordering::SeqCst) {
        if let Some(paused) = update_task_fields(
            vault_manager,
            task_id,
            "PAUSED",
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        ) {
            on_progress(&paused);
        }
        runtime.clear_cancel_flag(task_id);
        return (
            Err(DesktopApiError {
                kind: ApiErrorKind::Cancelled,
                code: None,
                msg: "上传已暂停".to_string(),
                trace_id: None,
                http_status: None,
                details: None,
            }),
            false,
        );
    }

    // 3. 确认上传入库 `POST /admin/ext/file/my/upload/confirm`
    let confirm_body = serde_json::json!({ "uploadToken": upload_token });
    let (confirm_res, unauth_confirm) = gateway
        .execute_json(
            Method::POST,
            "/admin/ext/file/my/upload/confirm",
            Some(confirm_body),
            ctx,
        )
        .await;
    if unauth_confirm {
        runtime.clear_cancel_flag(task_id);
        return (
            Err(confirm_res.err().unwrap_or_else(unauthorized_error)),
            true,
        );
    }
    let confirm_val = match confirm_res {
        Ok(v) => v,
        Err(err) => {
            mark_failed(vault_manager, task_id, "FAILED", &err.msg, &mut on_progress);
            runtime.clear_cancel_flag(task_id);
            return (Err(err), false);
        }
    };
    let file_vo: ExtFileIdVo = match serde_json::from_value(confirm_val) {
        Ok(parsed) => parsed,
        Err(err) => {
            let msg = format!("解析文件上传确认响应失败: {err}");
            mark_failed(vault_manager, task_id, "FAILED", &msg, &mut on_progress);
            runtime.clear_cancel_flag(task_id);
            return (Err(DesktopApiError::business(500, msg, None)), false);
        }
    };

    let all_parts: Vec<u32> = (1..=total_parts).collect();
    let final_task = update_task_fields(
        vault_manager,
        task_id,
        "COMPLETED",
        None,
        Some(&upload_token),
        Some(&upload_mode),
        Some(chunk_size),
        Some(total_parts),
        Some(&all_parts),
        None,
        Some(&file_vo.id),
    )
    .unwrap_or(initial_task);
    on_progress(&final_task);

    runtime.clear_cancel_flag(task_id);
    (Ok(final_task), false)
}

enum InitFlowOutcome {
    InstantCompleted(FileUploadTaskRecord),
    Ready((String, String, u64, u32, BTreeSet<u32>, PartUploadTarget)),
    Failed(DesktopApiError, bool),
}

#[allow(clippy::too_many_arguments)]
async fn initialize_fresh_upload<F>(
    gateway: &GatewayRuntime,
    vault_manager: &VaultManager,
    ctx: &GatewayRequestContext,
    task: &FileUploadTaskRecord,
    local_path: &Path,
    mime_type: &str,
    cancel_flag: &AtomicBool,
    on_progress: &mut F,
) -> InitFlowOutcome
where
    F: FnMut(&FileUploadTaskRecord),
{
    // A. 流式计算 SHA-256（若任务已预计算则复用）
    let sha256 = if let Some(existing_hash) = task
        .content_sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| s.len() == 64)
    {
        existing_hash.to_string()
    } else {
        if let Some(hashing_task) = update_task_fields(
            vault_manager,
            &task.task_id,
            "HASHING",
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        ) {
            on_progress(&hashing_task);
        }
        let path_owned = local_path.to_path_buf();
        match tokio::task::spawn_blocking(move || compute_file_sha256_streaming(&path_owned)).await
        {
            Ok(Ok(hash)) => hash,
            Ok(Err(err)) => {
                mark_failed(vault_manager, &task.task_id, "FAILED", &err, on_progress);
                return InitFlowOutcome::Failed(DesktopApiError::business(400, err, None), false);
            }
            Err(err) => {
                let msg = format!("计算文件 SHA-256 任务异常: {err}");
                mark_failed(vault_manager, &task.task_id, "FAILED", &msg, on_progress);
                return InitFlowOutcome::Failed(DesktopApiError::business(500, msg, None), false);
            }
        }
    };

    if cancel_flag.load(Ordering::SeqCst) {
        if let Some(paused) = update_task_fields(
            vault_manager,
            &task.task_id,
            "PAUSED",
            Some(&sha256),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        ) {
            on_progress(&paused);
        }
        return InitFlowOutcome::Failed(
            DesktopApiError {
                kind: ApiErrorKind::Cancelled,
                code: None,
                msg: "上传已暂停".to_string(),
                trace_id: None,
                http_status: None,
                details: None,
            },
            false,
        );
    }

    // B. 调用个人快传初始化接口 `POST /admin/ext/file/my/upload/init`
    let init_payload = serde_json::json!({
        "originalName": task.file_name,
        "contentType": mime_type,
        "fileSize": task.file_size,
        "accessLevel": "PRIVATE",
        "contentSha256": sha256,
    });
    let (init_res, unauth) = gateway
        .execute_json(
            Method::POST,
            "/admin/ext/file/my/upload/init",
            Some(init_payload),
            ctx,
        )
        .await;
    if unauth {
        return InitFlowOutcome::Failed(init_res.err().unwrap_or_else(unauthorized_error), true);
    }
    let init_val = match init_res {
        Ok(v) => v,
        Err(err) => {
            mark_failed(
                vault_manager,
                &task.task_id,
                "FAILED",
                &err.msg,
                on_progress,
            );
            return InitFlowOutcome::Failed(err, false);
        }
    };
    let init_vo: UploadInitVo = match serde_json::from_value(init_val) {
        Ok(parsed) => parsed,
        Err(err) => {
            let msg = format!("解析文件上传初始化响应失败: {err}");
            mark_failed(vault_manager, &task.task_id, "FAILED", &msg, on_progress);
            return InitFlowOutcome::Failed(DesktopApiError::business(500, msg, None), false);
        }
    };

    // C. 命中服务端受控秒传：一步入库完成
    if init_vo.instant_uploaded {
        let file_id = init_vo.file.map(|f| f.id).unwrap_or_default();
        let completed = update_task_fields(
            vault_manager,
            &task.task_id,
            "COMPLETED",
            Some(&sha256),
            init_vo.upload_token.as_deref(),
            Some("INSTANT"),
            Some(task.file_size),
            Some(1),
            Some(&[1]),
            None,
            Some(&file_id),
        )
        .unwrap_or_else(|| task.clone());
        on_progress(&completed);
        return InitFlowOutcome::InstantCompleted(completed);
    }

    let Some(upload_token) = init_vo
        .upload_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
    else {
        let msg = "服务端上传初始化未返回有效 uploadToken".to_string();
        mark_failed(vault_manager, &task.task_id, "FAILED", &msg, on_progress);
        return InitFlowOutcome::Failed(DesktopApiError::business(500, msg, None), false);
    };

    let upload_mode = init_vo
        .upload_mode
        .unwrap_or_else(|| "SERVER_PROXY".to_string());
    let chunk_size = init_vo.part_size.unwrap_or(task.file_size.max(1)).max(1);
    let total_parts = init_vo.total_parts.unwrap_or(1).max(1);

    let target = match upload_mode.as_str() {
        "PRESIGNED_SINGLE" => PartUploadTarget::PresignedSingle {
            url: init_vo.upload_url.unwrap_or_default(),
            headers: init_vo.upload_headers,
        },
        "PRESIGNED_MULTIPART" => {
            let mut map = HashMap::new();
            for p in init_vo.part_urls {
                map.insert(p.part_number, (p.upload_url, p.headers));
            }
            PartUploadTarget::PresignedMultipart { part_urls: map }
        }
        _ => PartUploadTarget::ServerProxy {
            upload_token: upload_token.clone(),
        },
    };

    if let Some(uploading) = update_task_fields(
        vault_manager,
        &task.task_id,
        "UPLOADING",
        Some(&sha256),
        Some(&upload_token),
        Some(&upload_mode),
        Some(chunk_size),
        Some(total_parts),
        Some(&[]),
        None,
        None,
    ) {
        on_progress(&uploading);
    }

    InitFlowOutcome::Ready((
        upload_token,
        upload_mode,
        chunk_size,
        total_parts,
        BTreeSet::new(),
        target,
    ))
}

fn mark_failed<F>(
    vault_manager: &VaultManager,
    task_id: &str,
    status: &str,
    msg: &str,
    on_progress: &mut F,
) where
    F: FnMut(&FileUploadTaskRecord),
{
    if let Some(updated) = update_task_fields(
        vault_manager,
        task_id,
        status,
        None,
        None,
        None,
        None,
        None,
        None,
        Some(msg),
        None,
    ) {
        on_progress(&updated);
    }
}

/// 截屏标注一键快传并复制 7 天无提取码受控外链（纯可测核心：落盘隔离库 `temp/` -> 上传入库 -> 建外链 -> 写剪贴板 -> 立即删除临时图）
pub async fn capture_quick_share_core(
    gateway: Arc<GatewayRuntime>,
    vault_manager: &VaultManager,
    runtime: &ExtFileUploadRuntime,
    os_bridge: &dyn FileOsBridgePort,
    ctx: &GatewayRequestContext,
    png_bytes: &[u8],
) -> (Result<CaptureQuickShareResult, DesktopApiError>, bool) {
    if png_bytes.is_empty() {
        return (
            Err(DesktopApiError::invalid_request("截屏图像数据不能为空")),
            false,
        );
    }

    // 1. 落入当前激活隔离库 temp/ 目录
    let temp_dir = match vault_manager.with_active(|v| Ok(v.temp_dir.clone())) {
        Ok(dir) => dir,
        Err(err) => return (Err(DesktopApiError::business(400, err, None)), false),
    };
    if let Err(err) = fs::create_dir_all(&temp_dir) {
        return (
            Err(DesktopApiError::business(
                500,
                format!("创建截屏临时上传目录失败: {err}"),
                None,
            )),
            false,
        );
    }
    let file_name = format!("screenshot-{}.png", unix_epoch_ms());
    let temp_png_path = temp_dir.join(&file_name);
    if let Err(err) = fs::write(&temp_png_path, png_bytes) {
        return (
            Err(DesktopApiError::business(
                500,
                format!("写入截屏临时 PNG 失败: {err}"),
                None,
            )),
            false,
        );
    }

    // 2. 登记并复用 Rust 个人快传管线上传确认入库
    let task_record = match vault_manager.with_active(|v| insert_upload_task(v, &temp_png_path)) {
        Ok(rec) => rec,
        Err(err) => {
            let _ = fs::remove_file(&temp_png_path);
            return (Err(DesktopApiError::business(400, err, None)), false);
        }
    };

    let (upload_res, unauth_up) = run_upload_task_core(
        Arc::clone(&gateway),
        vault_manager,
        runtime,
        ctx,
        &task_record.task_id,
        false,
        |_| {},
    )
    .await;

    // 无论成功或失败，立即物理删除隔离库 temp/ 中的临时截屏文件，避免敏感残留
    let _ = fs::remove_file(&temp_png_path);

    if unauth_up {
        return (
            Err(upload_res.err().unwrap_or_else(unauthorized_error)),
            true,
        );
    }
    let uploaded = match upload_res {
        Ok(done) => done,
        Err(err) => return (Err(err), false),
    };

    let Some(file_id) = uploaded
        .result_file_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
    else {
        return (
            Err(DesktopApiError::business(
                500,
                "截屏上传完成但未返回文件编号",
                None,
            )),
            false,
        );
    };

    // 3. 自动创建一条默认 7 天有效、无提取码的受控外链
    let share_payload = serde_json::json!({
        "fileId": file_id,
        "expireDays": 7
    });
    let (share_res, unauth_share) = gateway
        .execute_json(
            Method::POST,
            "/admin/ext/file/my/shares",
            Some(share_payload),
            ctx,
        )
        .await;
    if unauth_share {
        return (
            Err(share_res.err().unwrap_or_else(unauthorized_error)),
            true,
        );
    }
    let share_val = match share_res {
        Ok(v) => v,
        Err(err) => return (Err(err), false),
    };
    let share_vo: FileShareCreatedVo = match serde_json::from_value(share_val) {
        Ok(parsed) => parsed,
        Err(err) => {
            return (
                Err(DesktopApiError::business(
                    500,
                    format!("解析外链创建响应失败: {err}"),
                    None,
                )),
                false,
            );
        }
    };

    let share_url = build_public_share_url(&ctx.api_base_url, &share_vo.share_code);
    if let Err(err) = os_bridge.write_clipboard_text(&share_url) {
        return (Err(DesktopApiError::business(500, err, None)), false);
    }

    (
        Ok(CaptureQuickShareResult {
            file_id,
            file_name,
            share_id: share_vo.id,
            share_code: share_vo.share_code,
            share_url,
            expire_time: share_vo.expire_time,
        }),
        false,
    )
}

/// 取消上传任务：若已建服务端会话则调用 `/admin/ext/file/my/upload/abort` 释放残留分片
pub async fn cancel_upload_task_core(
    gateway: &GatewayRuntime,
    vault_manager: &VaultManager,
    runtime: &ExtFileUploadRuntime,
    ctx: &GatewayRequestContext,
    task_id: &str,
) -> (Result<FileUploadTaskRecord, DesktopApiError>, bool) {
    runtime.signal_cancel(task_id);
    let existing = match vault_manager.with_active(|v| get_upload_task_from_vault(v, task_id)) {
        Ok(Some(t)) => t,
        Ok(None) => {
            return (
                Err(DesktopApiError::business(404, "上传任务不存在", None)),
                false,
            );
        }
        Err(err) => return (Err(DesktopApiError::business(400, err, None)), false),
    };

    let mut triggered_401 = false;
    if let Some(token) = existing
        .upload_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && existing.status != "COMPLETED")
    {
        let (_, unauth) = gateway
            .execute_json(
                Method::POST,
                "/admin/ext/file/my/upload/abort",
                Some(serde_json::json!({ "uploadToken": token })),
                ctx,
            )
            .await;
        triggered_401 = unauth;
    }

    let cancelled = update_task_fields(
        vault_manager,
        task_id,
        "CANCELLED",
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .unwrap_or(existing);

    (Ok(cancelled), triggered_401)
}

/// 下载本人快传文件至系统下载目录并在文件管理器定位（或直接用默认程序打开）
pub async fn download_personal_file_core(
    gateway: &GatewayRuntime,
    os_bridge: &dyn FileOsBridgePort,
    ctx: &GatewayRequestContext,
    download_dir: &Path,
    file_id: &str,
    preferred_name: Option<&str>,
    open_after_download: bool,
) -> (Result<PersonalFileDownloadResult, DesktopApiError>, bool) {
    let clean_id = file_id.trim();
    if clean_id.is_empty() || !clean_id.bytes().all(|b| b.is_ascii_digit()) {
        return (
            Err(DesktopApiError::invalid_request("文件编号仅允许数字标识")),
            false,
        );
    }
    if let Err(err) = fs::create_dir_all(download_dir) {
        return (
            Err(DesktopApiError::business(
                500,
                format!("创建本地下载目录失败: {err}"),
                None,
            )),
            false,
        );
    }

    let meta_path = format!("/admin/ext/file/my/{clean_id}/access-url?disposition=attachment");
    let (url_res, unauth) = gateway
        .execute_json(Method::GET, &meta_path, None, ctx)
        .await;
    if unauth {
        return (Err(url_res.err().unwrap_or_else(unauthorized_error)), true);
    }
    let val = match url_res {
        Ok(v) => v,
        Err(err) => return (Err(err), false),
    };
    let access_vo: FileAccessUrlVo = match serde_json::from_value(val) {
        Ok(parsed) => parsed,
        Err(err) => {
            return (
                Err(DesktopApiError::business(
                    500,
                    format!("解析个人文件下载地址失败: {err}"),
                    None,
                )),
                false,
            );
        }
    };

    let fallback_name = format!("file-{clean_id}");
    let safe_name =
        sanitize_download_filename(preferred_name.unwrap_or(&fallback_name), &fallback_name);
    let target_path = resolve_unique_download_path(download_dir, &safe_name);

    let url_trimmed = access_vo.url.trim();
    let byte_size = if url_trimmed.starts_with('/') {
        let (dl_res, dl_unauth) = gateway
            .download_to_file(url_trimmed, &target_path, ctx)
            .await;
        if dl_unauth {
            return (Err(dl_res.err().unwrap_or_else(unauthorized_error)), true);
        }
        match dl_res {
            Ok(n) => n,
            Err(err) => return (Err(err), false),
        }
    } else {
        match gateway
            .download_presigned_to_file(url_trimmed, &target_path)
            .await
        {
            Ok(n) => n,
            Err(err) => return (Err(err), false),
        }
    };

    let revealed = if open_after_download {
        if let Err(err) = os_bridge.open_local_path(&target_path) {
            return (Err(DesktopApiError::business(500, err, None)), false);
        }
        false
    } else {
        if let Err(err) = os_bridge.reveal_local_path(&target_path) {
            return (Err(DesktopApiError::business(500, err, None)), false);
        }
        true
    };

    (
        Ok(PersonalFileDownloadResult {
            file_id: clean_id.to_string(),
            file_name: safe_name,
            local_path: target_path.to_string_lossy().into_owned(),
            byte_size,
            revealed_in_dir: revealed,
        }),
        false,
    )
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

fn sync_file_hub_badge(app: &AppHandle, vault_manager: &VaultManager) {
    let active = count_active_uploads(vault_manager);
    let hub = app.state::<ExtensionRuntimeHub>();
    let snap = hub.set_badge("file", active);
    broadcast_extension_hub(app, &snap);
}

fn spawn_background_upload(app: AppHandle, task_id: String, resume_existing: bool) {
    tauri::async_runtime::spawn(async move {
        let shell = app.state::<ShellRuntimeState>();
        let Ok(ctx) = build_gateway_context(&shell, true, None) else {
            return;
        };
        let gateway = app.state::<Arc<GatewayRuntime>>().inner().clone();
        let vault = app.state::<VaultManager>();
        let runtime = app.state::<Arc<ExtFileUploadRuntime>>().inner().clone();

        let app_for_emit = app.clone();
        let (_res, unauth) = run_upload_task_core(
            gateway,
            &vault,
            &runtime,
            &ctx,
            &task_id,
            resume_existing,
            |record| {
                let _ = app_for_emit.emit(EVENT_EXT_FILE_UPLOAD_UPDATED, record);
                let vault_state = app_for_emit.state::<VaultManager>();
                sync_file_hub_badge(&app_for_emit, &vault_state);
            },
        )
        .await;

        if unauth {
            handle_session_expired(&app, &shell, &vault, &ctx.profile_id);
        }
        sync_file_hub_badge(&app, &vault);
    });
}

// ==================== Tauri Setup 与 Command 出口（严格归入 EXT:FILE 围栏） ====================

/// 在 `lib.rs` `.setup()` 围栏内注册 `ext-file` 命名空间隔离库迁移并托管上传运行时
pub fn setup_ext_file(app: &AppHandle) {
    let vault = app.state::<VaultManager>();
    if let Err(err) = vault.register_extension_migration(EXT_FILE_MIGRATION_V1) {
        log::error!("注册 ext-file 命名空间隔离库迁移失败: {err}");
    }
    app.manage(Arc::new(ExtFileUploadRuntime::new()));
}

/// 列出本地隔离库中全部上传任务（首次调用自动将重启遗留的进行中任务收敛为可续传 `PAUSED`）
#[tauri::command]
pub fn ext_file_list_upload_tasks(
    app: AppHandle,
    vault: State<'_, VaultManager>,
    runtime: State<'_, Arc<ExtFileUploadRuntime>>,
) -> Result<Vec<FileUploadTaskRecord>, DesktopApiError> {
    runtime.ensure_reconciled_after_restart(&vault);
    let tasks = vault
        .with_active(list_upload_tasks_from_vault)
        .map_err(|err| DesktopApiError::business(400, err, None))?;
    sync_file_hub_badge(&app, &vault);
    Ok(tasks)
}

/// 批量入队本地文件路径并在 Rust 后台队列按 2 文件 × 3 分片并发启动快传
#[tauri::command]
pub fn ext_file_enqueue_uploads(
    app: AppHandle,
    vault: State<'_, VaultManager>,
    runtime: State<'_, Arc<ExtFileUploadRuntime>>,
    paths: Vec<String>,
) -> Result<Vec<FileUploadTaskRecord>, DesktopApiError> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    runtime.ensure_reconciled_after_restart(&vault);
    let mut created = Vec::with_capacity(paths.len());
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let rec = vault
            .with_active(|v| insert_upload_task(v, Path::new(trimmed)))
            .map_err(|err| DesktopApiError::business(400, err, None))?;
        let _ = app.emit(EVENT_EXT_FILE_UPLOAD_UPDATED, &rec);
        spawn_background_upload(app.clone(), rec.task_id.clone(), false);
        created.push(rec);
    }
    sync_file_hub_badge(&app, &vault);
    Ok(created)
}

/// 暂停正在上传的任务（保留 `upload_token` 与已传分片供后续断点续传）
#[tauri::command]
pub fn ext_file_pause_upload(
    app: AppHandle,
    vault: State<'_, VaultManager>,
    runtime: State<'_, Arc<ExtFileUploadRuntime>>,
    task_id: String,
) -> Result<FileUploadTaskRecord, DesktopApiError> {
    runtime.signal_cancel(&task_id);
    let updated = update_task_fields(
        &vault, &task_id, "PAUSED", None, None, None, None, None, None, None, None,
    )
    .ok_or_else(|| DesktopApiError::business(404, "上传任务不存在", None))?;
    let _ = app.emit(EVENT_EXT_FILE_UPLOAD_UPDATED, &updated);
    sync_file_hub_badge(&app, &vault);
    Ok(updated)
}

/// 续传已暂停/失败任务（前置校验本地源文件未变动并调用 `/my/upload/session/{uploadToken}` 续签剩余分片）
#[tauri::command]
pub fn ext_file_resume_upload(
    app: AppHandle,
    vault: State<'_, VaultManager>,
    runtime: State<'_, Arc<ExtFileUploadRuntime>>,
    task_id: String,
) -> Result<FileUploadTaskRecord, DesktopApiError> {
    runtime.ensure_reconciled_after_restart(&vault);
    let existing = vault
        .with_active(|v| get_upload_task_from_vault(v, &task_id))
        .map_err(|err| DesktopApiError::business(400, err, None))?
        .ok_or_else(|| DesktopApiError::business(404, "上传任务不存在", None))?;

    if let Err(err) = verify_resume_source_unchanged(&existing) {
        let needs = update_task_fields(
            &vault,
            &task_id,
            "NEEDS_REBUILD",
            None,
            None,
            None,
            None,
            None,
            None,
            Some(&err),
            None,
        )
        .unwrap_or(existing);
        let _ = app.emit(EVENT_EXT_FILE_UPLOAD_UPDATED, &needs);
        return Err(DesktopApiError::business(409, err, None));
    }

    let queued = update_task_fields(
        &vault, &task_id, "QUEUED", None, None, None, None, None, None, None, None,
    )
    .unwrap_or(existing);
    let _ = app.emit(EVENT_EXT_FILE_UPLOAD_UPDATED, &queued);
    spawn_background_upload(app.clone(), task_id, true);
    sync_file_hub_badge(&app, &vault);
    Ok(queued)
}

/// 一键重建失效上传任务（清理旧行并按当前源文件路径新建任务从头上传）
#[tauri::command]
pub fn ext_file_rebuild_upload(
    app: AppHandle,
    vault: State<'_, VaultManager>,
    task_id: String,
) -> Result<FileUploadTaskRecord, DesktopApiError> {
    let existing = vault
        .with_active(|v| get_upload_task_from_vault(v, &task_id))
        .map_err(|err| DesktopApiError::business(400, err, None))?
        .ok_or_else(|| DesktopApiError::business(404, "原上传任务不存在", None))?;

    let source_path = PathBuf::from(&existing.local_path);
    let created = vault
        .with_active(|v| {
            let _ = delete_upload_task_row(v, &task_id)?;
            insert_upload_task(v, &source_path)
        })
        .map_err(|err| DesktopApiError::business(400, err, None))?;

    let _ = app.emit(EVENT_EXT_FILE_UPLOAD_UPDATED, &created);
    spawn_background_upload(app.clone(), created.task_id.clone(), false);
    sync_file_hub_badge(&app, &vault);
    Ok(created)
}

/// 取消上传任务并通知后端中止会话释放分片
#[tauri::command]
pub async fn ext_file_cancel_upload(
    app: AppHandle,
    shell: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault: State<'_, VaultManager>,
    runtime: State<'_, Arc<ExtFileUploadRuntime>>,
    task_id: String,
) -> Result<FileUploadTaskRecord, DesktopApiError> {
    let ctx = build_gateway_context(&shell, true, None)?;
    let (res, unauth) = cancel_upload_task_core(&gateway, &vault, &runtime, &ctx, &task_id).await;
    if unauth {
        handle_session_expired(&app, &shell, &vault, &ctx.profile_id);
    }
    let cancelled = res?;
    let _ = app.emit(EVENT_EXT_FILE_UPLOAD_UPDATED, &cancelled);
    sync_file_hub_badge(&app, &vault);
    Ok(cancelled)
}

/// 移除已完成、已取消或失败的历史上传记录（运行中任务拒绝直接移除）
#[tauri::command]
pub fn ext_file_remove_upload_task(
    app: AppHandle,
    vault: State<'_, VaultManager>,
    task_id: String,
) -> Result<bool, DesktopApiError> {
    let existing = vault
        .with_active(|v| get_upload_task_from_vault(v, &task_id))
        .map_err(|err| DesktopApiError::business(400, err, None))?;
    if existing
        .as_ref()
        .is_some_and(|task| is_active_upload_status(&task.status))
    {
        return Err(DesktopApiError::business(
            400,
            "请先暂停或取消正在传输的任务再移除记录",
            None,
        ));
    }
    let deleted = vault
        .with_active(|v| delete_upload_task_row(v, &task_id))
        .map_err(|err| DesktopApiError::business(400, err, None))?;
    sync_file_hub_badge(&app, &vault);
    Ok(deleted)
}

/// 截屏标注「一键快传并复制外链」命令：接收 PNG 字节上传、自动建 7 天无提取码外链、写剪贴板并删临时图
#[tauri::command]
pub async fn ext_file_capture_quick_share(
    app: AppHandle,
    shell: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault: State<'_, VaultManager>,
    runtime: State<'_, Arc<ExtFileUploadRuntime>>,
    png_bytes: Vec<u8>,
) -> Result<CaptureQuickShareResult, DesktopApiError> {
    let ctx = build_gateway_context(&shell, true, None)?;
    let os_bridge = TauriFileOsBridge::new(app.clone());
    let (res, unauth) = capture_quick_share_core(
        gateway.inner().clone(),
        &vault,
        &runtime,
        &os_bridge,
        &ctx,
        &png_bytes,
    )
    .await;
    if unauth {
        handle_session_expired(&app, &shell, &vault, &ctx.profile_id);
    }
    let shared = res?;
    let _ = app.emit(EVENT_EXT_FILE_CAPTURE_SHARED, &shared);
    sync_file_hub_badge(&app, &vault);
    Ok(shared)
}

/// 将本人快传文件经 Rust 安全下载至系统下载目录并高亮定位（或调系统默认程序打开）
#[tauri::command]
pub async fn ext_file_download_personal(
    app: AppHandle,
    shell: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault: State<'_, VaultManager>,
    file_id: String,
    file_name: Option<String>,
    open_after_download: Option<bool>,
) -> Result<PersonalFileDownloadResult, DesktopApiError> {
    let ctx = build_gateway_context(&shell, true, None)?;
    let download_dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|err| {
            DesktopApiError::business(500, format!("无法解析系统下载目录: {err}"), None)
        })?;
    let os_bridge = TauriFileOsBridge::new(app.clone());
    let (res, unauth) = download_personal_file_core(
        &gateway,
        &os_bridge,
        &ctx,
        &download_dir,
        &file_id,
        file_name.as_deref(),
        open_after_download.unwrap_or(false),
    )
    .await;
    if unauth {
        handle_session_expired(&app, &shell, &vault, &ctx.profile_id);
    }
    res
}

// ==================== Rust 最高接缝离线单元测试 ====================

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;

    use serde_json::json;
    use tempfile::tempdir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;
    use crate::core::secrets::{CredentialVault, InMemorySecretBackend, KeyringMode};
    use crate::core::vault::VaultScope;

    #[derive(Default)]
    struct MockFileOsBridge {
        clipboard: Mutex<Vec<String>>,
        opened: Mutex<Vec<PathBuf>>,
        revealed: Mutex<Vec<PathBuf>>,
    }

    impl FileOsBridgePort for MockFileOsBridge {
        fn write_clipboard_text(&self, text: &str) -> Result<(), String> {
            self.clipboard.lock().unwrap().push(text.to_string());
            Ok(())
        }

        fn open_local_path(&self, path: &Path) -> Result<(), String> {
            self.opened.lock().unwrap().push(path.to_path_buf());
            Ok(())
        }

        fn reveal_local_path(&self, path: &Path) -> Result<(), String> {
            self.revealed.lock().unwrap().push(path.to_path_buf());
            Ok(())
        }
    }

    async fn spawn_file_stub_server<F>(handler: F) -> String
    where
        F: Fn(String, String, String, Vec<u8>) -> (String, Vec<u8>) + Send + Sync + 'static,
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
                    let mut tmp = [0u8; 8192];
                    let mut header_end: Option<usize> = None;
                    let mut expected_total: Option<usize> = None;

                    loop {
                        let n = socket.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        raw.extend_from_slice(&tmp[..n]);
                        if header_end.is_none() {
                            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                                header_end = Some(pos);
                                let head_str = String::from_utf8_lossy(&raw[..pos]);
                                let cl = head_str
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
                                expected_total = Some(pos + 4 + cl);
                            }
                        }
                        if expected_total.is_some_and(|total| raw.len() >= total) {
                            break;
                        }
                    }

                    let Some(h_end) = header_end else {
                        return;
                    };
                    let head_str = String::from_utf8_lossy(&raw[..h_end]).into_owned();
                    let body = raw[h_end + 4..].to_vec();
                    let first_line = head_str.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("GET").to_string();
                    let path = parts.next().unwrap_or("/").to_string();
                    let (resp_headers, resp_body) = h(method, path, head_str, body);
                    let _ = socket.write_all(resp_headers.as_bytes()).await;
                    let _ = socket.write_all(&resp_body).await;
                    let _ = socket.flush().await;
                });
            }
        });

        format!("http://127.0.0.1:{}", addr.port())
    }

    fn json_resp(val: Value) -> (String, Vec<u8>) {
        let body = val.to_string().into_bytes();
        let headers = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        (headers, body)
    }

    #[tokio::test]
    async fn streaming_sha256_instant_proxy_presigned_zero_token_resume_and_capture_share() {
        let dir = tempdir().expect("tempdir");
        let vault = VaultManager::new(dir.path().to_path_buf());
        vault
            .register_extension_migration(EXT_FILE_MIGRATION_V1)
            .expect("register file migration");
        vault
            .activate(VaultScope {
                profile_id: "prod".into(),
                owner_tenant_id: "88".into(),
                user_id: "u1".into(),
            })
            .expect("activate vault");

        let credentials = Arc::new(CredentialVault::with_backend(
            Arc::new(InMemorySecretBackend::new(KeyringMode::OsNative)),
            None,
        ));
        credentials
            .set_session_token("prod", "tok-super-secret-do-not-leak")
            .expect("seed token");
        let gateway = Arc::new(GatewayRuntime::new(Arc::clone(&credentials)));
        let runtime = ExtFileUploadRuntime::new();
        let os_bridge = MockFileOsBridge::default();

        // 创建 3 个测试文件：秒传文件、SERVER_PROXY 分片文件、PRESIGNED_MULTIPART 续传文件
        let instant_path = dir.path().join("instant.txt");
        fs::write(&instant_path, b"instant-upload-hit-content").unwrap();
        let instant_sha = compute_file_sha256_streaming(&instant_path).unwrap();

        let proxy_path = dir.path().join("proxy-report.bin");
        fs::write(&proxy_path, vec![b'P'; 25_000]).unwrap();

        let presigned_path = dir.path().join("design-archive.zip");
        fs::write(&presigned_path, vec![b'Z'; 30_000]).unwrap();

        let presigned_headers_seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let presigned_headers_srv = Arc::clone(&presigned_headers_seen);
        let proxy_parts_seen: Arc<Mutex<Vec<u32>>> = Arc::new(Mutex::new(Vec::new()));
        let proxy_parts_srv = Arc::clone(&proxy_parts_seen);
        let presigned_parts_seen: Arc<Mutex<Vec<u32>>> = Arc::new(Mutex::new(Vec::new()));
        let presigned_parts_srv = Arc::clone(&presigned_parts_seen);
        let session_renew_calls = Arc::new(AtomicUsize::new(0));
        let session_renew_srv = Arc::clone(&session_renew_calls);

        let origin_holder: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
        let origin_srv = Arc::clone(&origin_holder);
        let instant_sha_srv = instant_sha.clone();

        let base_url = spawn_file_stub_server(move |method, path, raw_headers, body| {
            let origin = origin_srv.lock().unwrap().clone();

            if method == "POST" && path == "/admin/ext/file/my/upload/init" {
                let req: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                let name = req.get("originalName").and_then(Value::as_str).unwrap_or("");
                let sha = req
                    .get("contentSha256")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if sha == instant_sha_srv {
                    return json_resp(json!({
                        "code": 200,
                        "msg": "ok",
                        "data": {
                            "instantUploaded": true,
                            "file": { "id": "9001" }
                        }
                    }));
                }
                if name == "proxy-report.bin" {
                    return json_resp(json!({
                        "code": 200,
                        "msg": "ok",
                        "data": {
                            "uploadToken": "tok-proxy-1",
                            "uploadMode": "SERVER_PROXY",
                            "partSize": 10000,
                            "totalParts": 3,
                            "instantUploaded": false
                        }
                    }));
                }
                if name == "design-archive.zip" {
                    return json_resp(json!({
                        "code": 200,
                        "msg": "ok",
                        "data": {
                            "uploadToken": "tok-presign-1",
                            "uploadMode": "PRESIGNED_MULTIPART",
                            "partSize": 10000,
                            "totalParts": 3,
                            "partUrls": [
                                { "partNumber": 1, "uploadUrl": format!("{origin}/oss-presign/part/1"), "headers": { "x-oss-meta": "ok", "satoken-admin": "must-strip" } },
                                { "partNumber": 2, "uploadUrl": format!("{origin}/oss-presign/part/2"), "headers": {} },
                                { "partNumber": 3, "uploadUrl": format!("{origin}/oss-presign/part/3"), "headers": {} }
                            ],
                            "instantUploaded": false
                        }
                    }));
                }
                // 截屏一键快传 PNG
                return json_resp(json!({
                    "code": 200,
                    "msg": "ok",
                    "data": {
                        "uploadToken": "tok-cap-1",
                        "uploadMode": "PRESIGNED_SINGLE",
                        "partSize": 1048576,
                        "totalParts": 1,
                        "uploadUrl": format!("{origin}/oss-presign/capture"),
                        "uploadHeaders": {},
                        "instantUploaded": false
                    }
                }));
            }

            if method == "PUT" && path.starts_with("/admin/ext/file/my/upload/proxy/tok-proxy-1/") {
                let p_num: u32 = path.rsplit('/').next().unwrap_or("0").parse().unwrap_or(0);
                proxy_parts_srv.lock().unwrap().push(p_num);
                return json_resp(json!({
                    "code": 200,
                    "msg": "ok",
                    "data": { "uploadToken": "tok-proxy-1", "partNumber": p_num, "partSize": body.len() }
                }));
            }

            if method == "PUT" && path.starts_with("/oss-presign/") {
                // 记录完整请求头以严格断言绝对不含 satoken-admin
                presigned_headers_srv.lock().unwrap().push(raw_headers);
                if let Some(p) = path
                    .strip_prefix("/oss-presign/part/")
                    .and_then(|s| s.parse::<u32>().ok())
                {
                    presigned_parts_srv.lock().unwrap().push(p);
                }
                return (
                    "HTTP/1.1 200 OK\r\nETag: \"etag-part\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_string(),
                    Vec::new(),
                );
            }

            if method == "GET" && path == "/admin/ext/file/my/upload/session/tok-presign-resume" {
                session_renew_srv.fetch_add(1, Ordering::SeqCst);
                return json_resp(json!({
                    "code": 200,
                    "msg": "ok",
                    "data": {
                        "uploadToken": "tok-presign-resume",
                        "uploadMode": "PRESIGNED_MULTIPART",
                        "partSize": 10000,
                        "totalParts": 3,
                        "uploadedParts": [1],
                        "remainingPartUrls": [
                            { "partNumber": 2, "uploadUrl": format!("{origin}/oss-presign/part/2"), "headers": {} },
                            { "partNumber": 3, "uploadUrl": format!("{origin}/oss-presign/part/3"), "headers": {} }
                        ]
                    }
                }));
            }

            if method == "POST" && path == "/admin/ext/file/my/upload/confirm" {
                let req: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                let token = req.get("uploadToken").and_then(Value::as_str).unwrap_or("");
                let file_id = match token {
                    "tok-proxy-1" => "9002",
                    "tok-presign-resume" => "9003",
                    "tok-cap-1" => "9004",
                    _ => "9099",
                };
                return json_resp(json!({ "code": 200, "msg": "ok", "data": { "id": file_id } }));
            }

            if method == "POST" && path == "/admin/ext/file/my/shares" {
                return json_resp(json!({
                    "code": 200,
                    "msg": "ok",
                    "data": {
                        "id": "88001",
                        "shareCode": "AbCd1234EfGh",
                        "expireTime": "2027-01-06 17:30:00"
                    }
                }));
            }

            json_resp(json!({ "code": 404, "msg": "not found" }))
        })
        .await;
        *origin_holder.lock().unwrap() = base_url.clone();

        let ctx = GatewayRequestContext {
            profile_id: "prod".into(),
            api_base_url: base_url.clone(),
            device_id: "dt-win-0123456789abcdef0123456789abcdef".into(),
            app_version: "0.1.0".into(),
            accept_language: "zh-CN".into(),
            tenant_id: Some("88".into()),
            user_id: Some("u1".into()),
            attach_auth: true,
        };

        // 1. 流式 SHA-256 命中秒传一步完成
        let t_instant = vault
            .with_active(|v| insert_upload_task(v, &instant_path))
            .unwrap();
        let (res_instant, _) = run_upload_task_core(
            Arc::clone(&gateway),
            &vault,
            &runtime,
            &ctx,
            &t_instant.task_id,
            false,
            |_| {},
        )
        .await;
        let done_instant = res_instant.expect("instant upload");
        assert_eq!(done_instant.status, "COMPLETED");
        assert!(done_instant.instant_uploaded);
        assert_eq!(done_instant.result_file_id.as_deref(), Some("9001"));

        // 2. SERVER_PROXY 3 分片并发上传确认入库
        let t_proxy = vault
            .with_active(|v| insert_upload_task(v, &proxy_path))
            .unwrap();
        let (res_proxy, _) = run_upload_task_core(
            Arc::clone(&gateway),
            &vault,
            &runtime,
            &ctx,
            &t_proxy.task_id,
            false,
            |_| {},
        )
        .await;
        let done_proxy = res_proxy.expect("server proxy upload");
        assert_eq!(done_proxy.status, "COMPLETED");
        assert_eq!(done_proxy.result_file_id.as_deref(), Some("9002"));
        assert_eq!(proxy_parts_seen.lock().unwrap().len(), 3);

        // 3. 模拟应用重启后的断点续传：任务处于 UPLOADING -> 重启收敛 PAUSED -> 续签剩余分片 2/3 -> 预签名直传零 satoken-admin
        let t_resume = vault
            .with_active(|v| insert_upload_task(v, &presigned_path))
            .unwrap();
        let _ = update_task_fields(
            &vault,
            &t_resume.task_id,
            "UPLOADING",
            Some(&compute_file_sha256_streaming(&presigned_path).unwrap()),
            Some("tok-presign-resume"),
            Some("PRESIGNED_MULTIPART"),
            Some(10000),
            Some(3),
            Some(&[1]),
            None,
            None,
        );
        let paused_n = vault.with_active(mark_incomplete_tasks_paused).unwrap();
        assert_eq!(paused_n, 1);

        let (res_resume, _) = run_upload_task_core(
            Arc::clone(&gateway),
            &vault,
            &runtime,
            &ctx,
            &t_resume.task_id,
            true,
            |_| {},
        )
        .await;
        let done_resume = res_resume.expect("presigned multipart resume");
        assert_eq!(done_resume.status, "COMPLETED");
        assert_eq!(done_resume.result_file_id.as_deref(), Some("9003"));
        assert_eq!(session_renew_calls.load(Ordering::SeqCst), 1);

        let mut uploaded_part_nums = presigned_parts_seen.lock().unwrap().clone();
        uploaded_part_nums.sort();
        assert_eq!(uploaded_part_nums, vec![2, 3]);

        // 4. 源文件被篡改时续传前精准拦截标记 NEEDS_REBUILD
        let t_tampered = vault
            .with_active(|v| insert_upload_task(v, &presigned_path))
            .unwrap();
        fs::write(&presigned_path, vec![b'X'; 30_500]).unwrap();
        let (res_tampered, _) = run_upload_task_core(
            Arc::clone(&gateway),
            &vault,
            &runtime,
            &ctx,
            &t_tampered.task_id,
            true,
            |_| {},
        )
        .await;
        assert!(res_tampered.is_err());
        let tampered_row = vault
            .with_active(|v| get_upload_task_from_vault(v, &t_tampered.task_id))
            .unwrap()
            .unwrap();
        assert_eq!(tampered_row.status, "NEEDS_REBUILD");

        // 5. 截屏标注一键快传并复制 7 天无提取码外链 + 清理隔离库 temp/ 临时图
        let fake_png = b"\x89PNG\r\n\x1a\nannotated-capture-bytes";
        let (cap_res, _) = capture_quick_share_core(
            Arc::clone(&gateway),
            &vault,
            &runtime,
            &os_bridge,
            &ctx,
            fake_png,
        )
        .await;
        let shared = cap_res.expect("capture quick share");
        let expected_url = format!("{base_url}/public/ext/file/share/AbCd1234EfGh");
        assert_eq!(shared.share_url, expected_url);
        assert_eq!(
            os_bridge.clipboard.lock().unwrap().as_slice(),
            &[expected_url]
        );
        // 断言隔离库 temp/ 中无遗留 screenshot-*.png
        let temp_dir = vault.with_active(|v| Ok(v.temp_dir.clone())).unwrap();
        let remaining_temp: Vec<_> = fs::read_dir(&temp_dir)
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert!(remaining_temp.is_empty(), "截屏临时图必须立删零残留");

        // 6. 硬红线断言：全部对象存储预签名直传请求头均严格不含 satoken-admin
        let all_presigned_headers = presigned_headers_seen.lock().unwrap();
        assert!(!all_presigned_headers.is_empty());
        for hdr in all_presigned_headers.iter() {
            let lower = hdr.to_ascii_lowercase();
            assert!(
                !lower.contains("satoken-admin"),
                "预签名直传请求严禁携带 satoken-admin: {hdr}"
            );
            assert!(
                !lower.contains("tok-super-secret"),
                "预签名直传请求严禁泄露会话令牌: {hdr}"
            );
        }
    }

    #[test]
    fn upload_vo_accepts_jackson_stringified_long_part_size() {
        let init_str: UploadInitVo = serde_json::from_value(json!({
            "uploadToken": "ut-1",
            "uploadMode": "SERVER_PROXY",
            "partSize": "45271",
            "totalParts": 1,
            "instantUploaded": false
        }))
        .expect("init with string partSize");
        assert_eq!(init_str.part_size, Some(45271));

        let init_num: UploadInitVo = serde_json::from_value(json!({
            "uploadToken": "ut-2",
            "uploadMode": "SERVER_PROXY",
            "partSize": 460307,
            "totalParts": 1
        }))
        .expect("init with numeric partSize");
        assert_eq!(init_num.part_size, Some(460307));

        let sess_str: UploadSessionVo = serde_json::from_value(json!({
            "uploadMode": "PRESIGNED_MULTIPART",
            "partSize": "5242880",
            "totalParts": 2,
            "uploadedParts": [1]
        }))
        .expect("session with string partSize");
        assert_eq!(sess_str.part_size, Some(5_242_880));

        let init_bad = serde_json::from_value::<UploadInitVo>(json!({
            "uploadToken": "ut-3",
            "partSize": "not-a-number"
        }));
        assert!(init_bad.is_err());
    }
}
