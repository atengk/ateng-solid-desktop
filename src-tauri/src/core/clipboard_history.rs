//! 纯本地、零上云桌面剪贴板历史管理器（低功耗跨平台后台监控 + 隔离库 SQLite FTS5 + 图片落盘）。
//!
//! 核心不变量：
//! - 严格归属当前登录态激活的 `ScopedLocalVault`（按 `(profileId, ownerTenantId, userId)` 物理隔离，严禁上云同步）；
//! - 文本/代码启发式分类直存 SQLite（单条上限 256 KB），图片以内容 SHA-256 命名落盘至同隔离库
//!   `clipboard_blobs/<sha256>.png`（单图上限 10 MB）；
//! - 按 `content_hash` 去重刷新置前；非置顶上限 500 条 FIFO 淘汰并物理清理孤儿图片，置顶项永不自动淘汰；
//! - 关键词 `>= 3` 字符走 FTS5 `trigram` 连续中文/英文子串检索，`1 ~ 2` 字符自动回退参数化 `LIKE ... ESCAPE '!'`；
//! - 未登录、PIN 锁屏、手动隐私暂停或命中一次性豁免哈希（敏感恢复码/历史回写）时严格跳过采集。
//!
//! @author Ateng
//! @since 2026-12-30

use std::fs;
use std::io::Cursor;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_clipboard_manager::ClipboardExt;
use uuid::Uuid;

use super::brand::EVENT_CLIPBOARD_CHANGED;
use super::clipboard_guard::SensitiveClipboardExemption;
use super::state::ShellRuntimeState;
use super::vault::{ScopedLocalVault, VaultManager};

/// 单条文本/代码入库上限（256 KB）
pub const MAX_TEXT_BYTES: usize = 256 * 1024;
/// 单张 PNG 图片入库上限（10 MB）
pub const MAX_IMAGE_PNG_BYTES: usize = 10 * 1024 * 1024;
/// 默认非置顶最大保留条数（置顶项豁免 FIFO 淘汰）
pub const DEFAULT_MAX_UNPINNED_ITEMS: usize = 500;
/// 列表单次查询上限
const MAX_QUERY_LIMIT: usize = 1000;

#[cfg(any(target_os = "windows", target_os = "macos"))]
const WATCHER_INTERVAL: Duration = Duration::from_millis(400);
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
const WATCHER_INTERVAL: Duration = Duration::from_millis(800);

static MONOTONIC_MS: AtomicU64 = AtomicU64::new(0);

/// 剪贴板历史条目类型
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ClipboardItemKind {
    Text,
    Code,
    Image,
}

impl ClipboardItemKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Code => "code",
            Self::Image => "image",
        }
    }

    pub fn from_db(raw: &str) -> Self {
        match raw {
            "code" => Self::Code,
            "image" => Self::Image,
            _ => Self::Text,
        }
    }
}

/// 暴露给前端渲染层的剪贴板历史条目快照
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardItemVO {
    pub id: String,
    pub kind: ClipboardItemKind,
    pub content_hash: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blob_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_height: Option<u32>,
    pub byte_size: usize,
    pub pinned: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 剪贴板历史查询入参
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardQueryInput {
    pub keyword: Option<String>,
    pub kind: Option<ClipboardItemKind>,
    pub pinned_only: Option<bool>,
    pub limit: Option<usize>,
}

/// 剪贴板历史列表响应
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardListResponse {
    pub items: Vec<ClipboardItemVO>,
    pub total_count: usize,
    pub paused: bool,
}

/// 系统剪贴板原始读取结果（供最外缘采集端口与单测内存桩共用）
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClipboardRawContent {
    Text(String),
    ImageRgba {
        rgba: Vec<u8>,
        width: u32,
        height: u32,
    },
}

/// 最外缘系统剪贴板采集薄 Trait 接缝（便于零 GUI 单元测试注入内存桩）
pub trait ClipboardCapturePort: Send + Sync {
    /// 读取轻量级系统剪贴板变更序号（Windows / macOS 返回 `Some(seq)`，Linux 返回 `None` 走 800ms 轮询）
    fn change_token(&self) -> Option<u64>;
    /// 仅在序号变化或 Linux 轮询周期触发时读取剪贴板原文/图像
    fn read_snapshot(&self) -> Option<ClipboardRawContent>;
}

/// 后台剪贴板监控线程状态游标
#[derive(Default)]
pub struct ClipboardWatcherCursor {
    pub last_token: Option<u64>,
    pub last_hash: Option<String>,
}

/// 生成严格递增的毫秒级时间戳，防止高频插入或测试下同毫秒排序抖动
fn next_timestamp_ms() -> i64 {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(1);
    let mut prev = MONOTONIC_MS.load(Ordering::Relaxed);
    loop {
        let next = if now_ms > prev { now_ms } else { prev + 1 };
        match MONOTONIC_MS.compare_exchange_weak(prev, next, Ordering::SeqCst, Ordering::Relaxed) {
            Ok(_) => return next as i64,
            Err(actual) => prev = actual,
        }
    }
}

/// 启发式区分代码片段与普通文本
pub fn classify_text_kind(text: &str) -> ClipboardItemKind {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return ClipboardItemKind::Text;
    }

    if trimmed.starts_with("#!") || trimmed.starts_with("```") {
        return ClipboardItemKind::Code;
    }

    // 完整 JSON 对象或数组
    if ((trimmed.starts_with('{') && trimmed.ends_with('}'))
        || (trimmed.starts_with('[') && trimmed.ends_with(']')))
        && trimmed.contains("\":")
    {
        return ClipboardItemKind::Code;
    }

    // 常见 SQL / 编程语言强特征关键字
    let upper = trimmed.to_ascii_uppercase();
    let sql_markers = [
        "SELECT ",
        "INSERT INTO ",
        "UPDATE ",
        "DELETE FROM ",
        "CREATE TABLE ",
        "ALTER TABLE ",
    ];
    if sql_markers.iter().any(|m| upper.starts_with(m)) && upper.contains(' ') {
        return ClipboardItemKind::Code;
    }

    let strong_prefixes = [
        "pub fn ",
        "fn ",
        "async fn ",
        "impl ",
        "struct ",
        "enum ",
        "function ",
        "export ",
        "import ",
        "const ",
        "let ",
        "interface ",
        "type ",
        "class ",
        "public class ",
        "private ",
        "def ",
        "package ",
        "curl ",
        "docker ",
        "kubectl ",
        "git ",
        "pnpm ",
        "cargo ",
    ];
    if trimmed.lines().take(3).any(|line| {
        strong_prefixes
            .iter()
            .any(|p| line.trim_start().starts_with(p))
    }) {
        return ClipboardItemKind::Code;
    }

    let has_multiline = trimmed.contains('\n');
    let code_tokens = [";", "=>", "->", "::", "==", "!=", "&&", "||", "</", "()"];
    let matched_tokens = code_tokens
        .iter()
        .filter(|tok| trimmed.contains(*tok))
        .count();
    let has_braces = trimmed.contains('{') && trimmed.contains('}');
    if (has_multiline && (has_braces || matched_tokens >= 2)) || (has_braces && matched_tokens >= 1)
    {
        return ClipboardItemKind::Code;
    }

    ClipboardItemKind::Text
}

/// 从文本中提取单行紧凑标题（按字符安全截断至 72 字）
pub fn build_text_title(text: &str) -> String {
    let first_line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("空白文本");
    let compact: String = first_line.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = compact.chars();
    let truncated: String = chars.by_ref().take(72).collect();
    if chars.next().is_some() {
        format!("{truncated}…")
    } else {
        truncated
    }
}

/// 将 RGBA8 像素编码为标准无损 PNG 字节流
pub fn encode_rgba_to_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err("剪贴板图像尺寸非法".to_string());
    }
    let expected_len = (width as usize)
        .checked_mul(height as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| "剪贴板图像尺寸溢出".to_string())?;
    if rgba.len() != expected_len {
        return Err(format!(
            "RGBA 缓冲长度与尺寸不匹配: expected={expected_len}, actual={}",
            rgba.len()
        ));
    }

    let mut png_bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png_bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|err| format!("写入 PNG 文件头失败: {err}"))?;
        writer
            .write_image_data(rgba)
            .map_err(|err| format!("编码剪贴板 PNG 数据失败: {err}"))?;
    }
    Ok(png_bytes)
}

/// 将 PNG 字节流解码回标准 RGBA8 像素缓冲与尺寸
pub fn decode_png_to_rgba(png_bytes: &[u8]) -> Result<(Vec<u8>, u32, u32), String> {
    let decoder = png::Decoder::new(Cursor::new(png_bytes));
    let mut reader = decoder
        .read_info()
        .map_err(|err| format!("解析 PNG 文件头失败: {err}"))?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|err| format!("解码 PNG 像素帧失败: {err}"))?;
    buf.truncate(info.buffer_size());

    let rgba = match info.color_type {
        png::ColorType::Rgba => buf,
        png::ColorType::Rgb => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for chunk in buf.as_chunks::<3>().0 {
                out.extend_from_slice(&[chunk[0], chunk[1], chunk[2], 255]);
            }
            out
        }
        png::ColorType::Grayscale => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for &gray in &buf {
                out.extend_from_slice(&[gray, gray, gray, 255]);
            }
            out
        }
        png::ColorType::GrayscaleAlpha => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for chunk in buf.as_chunks::<2>().0 {
                out.extend_from_slice(&[chunk[0], chunk[0], chunk[0], chunk[1]]);
            }
            out
        }
        other => {
            return Err(format!("暂不支持该 PNG 色彩格式回写系统剪贴板: {other:?}"));
        }
    };

    Ok((rgba, info.width, info.height))
}

fn validate_blob_filename(blob_path: &str) -> Result<&str, String> {
    if blob_path.is_empty()
        || blob_path.contains('/')
        || blob_path.contains('\\')
        || blob_path.contains("..")
        || !blob_path.ends_with(".png")
    {
        return Err("非法的剪贴板图片文件名".to_string());
    }
    Ok(blob_path)
}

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

fn row_to_item(row: &rusqlite::Row<'_>) -> rusqlite::Result<ClipboardItemVO> {
    let kind_raw: String = row.get(1)?;
    let image_width: Option<i64> = row.get(6)?;
    let image_height: Option<i64> = row.get(7)?;
    let byte_size: i64 = row.get(8)?;
    let pinned: i64 = row.get(9)?;
    Ok(ClipboardItemVO {
        id: row.get(0)?,
        kind: ClipboardItemKind::from_db(&kind_raw),
        content_hash: row.get(2)?,
        title: row.get(3)?,
        text_content: row.get(4)?,
        blob_path: row.get(5)?,
        image_width: image_width.and_then(|v| u32::try_from(v).ok()),
        image_height: image_height.and_then(|v| u32::try_from(v).ok()),
        byte_size: usize::try_from(byte_size.max(0)).unwrap_or(0),
        pinned: pinned != 0,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

fn find_item_by_id(vault: &ScopedLocalVault, id: &str) -> Result<Option<ClipboardItemVO>, String> {
    vault
        .connection()
        .query_row(
            "SELECT id, kind, content_hash, title, text_content, blob_path,
                    image_width, image_height, byte_size, pinned, created_at, updated_at
             FROM clipboard_items
             WHERE id = ?1",
            params![id],
            row_to_item,
        )
        .optional()
        .map_err(|err| format!("查询剪贴板条目失败: {err}"))
}

fn find_item_by_hash(
    vault: &ScopedLocalVault,
    content_hash: &str,
) -> Result<Option<ClipboardItemVO>, String> {
    vault
        .connection()
        .query_row(
            "SELECT id, kind, content_hash, title, text_content, blob_path,
                    image_width, image_height, byte_size, pinned, created_at, updated_at
             FROM clipboard_items
             WHERE content_hash = ?1",
            params![content_hash],
            row_to_item,
        )
        .optional()
        .map_err(|err| format!("按哈希查询剪贴板条目失败: {err}"))
}

fn remove_blob_if_unreferenced(vault: &ScopedLocalVault, blob_path: &str) {
    let Ok(safe_name) = validate_blob_filename(blob_path) else {
        return;
    };
    let still_referenced: i64 = vault
        .connection()
        .query_row(
            "SELECT COUNT(1) FROM clipboard_items WHERE blob_path = ?1",
            params![safe_name],
            |row| row.get(0),
        )
        .unwrap_or(1);
    if still_referenced == 0 {
        let full_path = vault.clipboard_blobs_dir.join(safe_name);
        if full_path.is_file() {
            let _ = fs::remove_file(full_path);
        }
    }
}

/// 按时间 FIFO 淘汰超出上限的非置顶记录并同步删除孤儿图片文件（置顶项豁免淘汰）
pub fn evict_overflow_unpinned(
    vault: &ScopedLocalVault,
    max_unpinned: usize,
) -> Result<usize, String> {
    let conn = vault.connection();
    let mut stmt = conn
        .prepare(
            "SELECT id, blob_path FROM clipboard_items
             WHERE pinned = 0
             ORDER BY updated_at DESC, rowid DESC
             LIMIT -1 OFFSET ?1",
        )
        .map_err(|err| format!("准备剪贴板淘汰查询失败: {err}"))?;

    let rows = stmt
        .query_map(params![max_unpinned as i64], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .map_err(|err| format!("执行剪贴板淘汰查询失败: {err}"))?;

    let mut doomed: Vec<(String, Option<String>)> = Vec::new();
    for entry in rows {
        doomed.push(entry.map_err(|err| format!("读取淘汰目标行失败: {err}"))?);
    }
    drop(stmt);

    if doomed.is_empty() {
        return Ok(0);
    }

    for (id, _) in &doomed {
        conn.execute("DELETE FROM clipboard_items WHERE id = ?1", params![id])
            .map_err(|err| format!("淘汰剪贴板旧条目失败: {err}"))?;
    }

    for (_, blob_opt) in &doomed {
        if let Some(blob) = blob_opt {
            remove_blob_if_unreferenced(vault, blob);
        }
    }

    Ok(doomed.len())
}

/// 采集纯文本或代码片段入库（超 256 KB 静默跳过，相同哈希仅刷新时间置前）
pub fn ingest_text(
    vault: &ScopedLocalVault,
    text: &str,
    max_unpinned: usize,
) -> Result<Option<ClipboardItemVO>, String> {
    if text.trim().is_empty() || text.len() > MAX_TEXT_BYTES {
        return Ok(None);
    }

    let content_hash = SensitiveClipboardExemption::digest_text(text);
    let now = next_timestamp_ms();

    if let Some(existing) = find_item_by_hash(vault, &content_hash)? {
        vault
            .connection()
            .execute(
                "UPDATE clipboard_items SET updated_at = ?1 WHERE id = ?2",
                params![now, &existing.id],
            )
            .map_err(|err| format!("刷新重复文本剪贴板时间戳失败: {err}"))?;
        let mut updated = existing;
        updated.updated_at = now;
        return Ok(Some(updated));
    }

    let id = Uuid::new_v4().to_string();
    let kind = classify_text_kind(text);
    let title = build_text_title(text);
    let byte_size = text.len();

    vault
        .connection()
        .execute(
            "INSERT INTO clipboard_items (
                id, kind, content_hash, title, text_content, blob_path,
                image_width, image_height, byte_size, pinned, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, NULL, ?6, 0, ?7, ?7)",
            params![
                &id,
                kind.as_str(),
                &content_hash,
                &title,
                text,
                byte_size as i64,
                now
            ],
        )
        .map_err(|err| format!("写入文本剪贴板条目失败: {err}"))?;

    let _ = evict_overflow_unpinned(vault, max_unpinned)?;

    Ok(Some(ClipboardItemVO {
        id,
        kind,
        content_hash,
        title,
        text_content: Some(text.to_string()),
        blob_path: None,
        image_width: None,
        image_height: None,
        byte_size,
        pinned: false,
        created_at: now,
        updated_at: now,
    }))
}

/// 采集 RGBA 图像编码为 PNG 并落盘 `clipboard_blobs/<sha256>.png`（超 10 MB 静默跳过）
pub fn ingest_image_rgba(
    vault: &ScopedLocalVault,
    rgba: &[u8],
    width: u32,
    height: u32,
    max_unpinned: usize,
) -> Result<Option<ClipboardItemVO>, String> {
    let png_bytes = encode_rgba_to_png(rgba, width, height)?;
    ingest_image_png(vault, &png_bytes, width, height, max_unpinned)
}

/// 将已编码的 PNG 图片字节流按内容 SHA-256 去重落盘并写入隔离库
pub fn ingest_image_png(
    vault: &ScopedLocalVault,
    png_bytes: &[u8],
    width: u32,
    height: u32,
    max_unpinned: usize,
) -> Result<Option<ClipboardItemVO>, String> {
    if png_bytes.is_empty() || png_bytes.len() > MAX_IMAGE_PNG_BYTES {
        return Ok(None);
    }

    let content_hash = SensitiveClipboardExemption::digest_bytes(png_bytes);
    let blob_filename = format!("{content_hash}.png");
    let full_blob_path = vault.clipboard_blobs_dir.join(&blob_filename);
    let now = next_timestamp_ms();

    if !full_blob_path.is_file() {
        fs::create_dir_all(&vault.clipboard_blobs_dir)
            .map_err(|err| format!("创建剪贴板图片目录失败: {err}"))?;
        fs::write(&full_blob_path, png_bytes)
            .map_err(|err| format!("落盘剪贴板 PNG 文件失败: {err}"))?;
    }

    if let Some(existing) = find_item_by_hash(vault, &content_hash)? {
        vault
            .connection()
            .execute(
                "UPDATE clipboard_items SET updated_at = ?1 WHERE id = ?2",
                params![now, &existing.id],
            )
            .map_err(|err| format!("刷新重复图片剪贴板时间戳失败: {err}"))?;
        let mut updated = existing;
        updated.updated_at = now;
        return Ok(Some(updated));
    }

    let id = Uuid::new_v4().to_string();
    let title = format!("图片 {width}×{height}");
    let byte_size = png_bytes.len();

    vault
        .connection()
        .execute(
            "INSERT INTO clipboard_items (
                id, kind, content_hash, title, text_content, blob_path,
                image_width, image_height, byte_size, pinned, created_at, updated_at
             ) VALUES (?1, 'image', ?2, ?3, NULL, ?4, ?5, ?6, ?7, 0, ?8, ?8)",
            params![
                &id,
                &content_hash,
                &title,
                &blob_filename,
                i64::from(width),
                i64::from(height),
                byte_size as i64,
                now
            ],
        )
        .map_err(|err| format!("写入图片剪贴板条目失败: {err}"))?;

    let _ = evict_overflow_unpinned(vault, max_unpinned)?;

    Ok(Some(ClipboardItemVO {
        id,
        kind: ClipboardItemKind::Image,
        content_hash,
        title,
        text_content: None,
        blob_path: Some(blob_filename),
        image_width: Some(width),
        image_height: Some(height),
        byte_size,
        pinned: false,
        created_at: now,
        updated_at: now,
    }))
}

/// 混合双路由查询剪贴板历史（`>= 3` 字符走 FTS5 `trigram`，`1 ~ 2` 字符回退参数化 `LIKE ... ESCAPE '!'`）
pub fn query_clipboard_items(
    vault: &ScopedLocalVault,
    query: &ClipboardQueryInput,
) -> Result<(Vec<ClipboardItemVO>, usize), String> {
    let conn = vault.connection();
    let total_count: usize = conn
        .query_row("SELECT COUNT(1) FROM clipboard_items", [], |row| {
            row.get::<_, i64>(0)
        })
        .map(|c| usize::try_from(c.max(0)).unwrap_or(0))
        .map_err(|err| format!("统计剪贴板历史总数失败: {err}"))?;

    let kind_filter: Option<&str> = query.kind.map(ClipboardItemKind::as_str);
    let pinned_only: i64 = i64::from(query.pinned_only.unwrap_or(false));
    let limit = query
        .limit
        .unwrap_or(DEFAULT_MAX_UNPINNED_ITEMS)
        .clamp(1, MAX_QUERY_LIMIT) as i64;
    let keyword = query.keyword.as_deref().map(str::trim).unwrap_or("");

    let items = if keyword.is_empty() {
        let mut stmt = conn
            .prepare(
                "SELECT id, kind, content_hash, title, text_content, blob_path,
                        image_width, image_height, byte_size, pinned, created_at, updated_at
                 FROM clipboard_items
                 WHERE (?1 IS NULL OR kind = ?1)
                   AND (?2 = 0 OR pinned = 1)
                 ORDER BY pinned DESC, updated_at DESC
                 LIMIT ?3",
            )
            .map_err(|err| format!("准备剪贴板列表查询失败: {err}"))?;
        let rows = stmt
            .query_map(params![kind_filter, pinned_only, limit], row_to_item)
            .map_err(|err| format!("执行剪贴板列表查询失败: {err}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|err| format!("解析剪贴板列表结果失败: {err}"))?
    } else if keyword.chars().count() >= 3 {
        let fts_phrase = format!("\"{}\"", keyword.replace('"', "\"\""));
        let mut stmt = conn
            .prepare(
                "SELECT c.id, c.kind, c.content_hash, c.title, c.text_content, c.blob_path,
                        c.image_width, c.image_height, c.byte_size, c.pinned, c.created_at, c.updated_at
                 FROM clipboard_items c
                 INNER JOIN clipboard_items_fts f ON f.rowid = c.rowid
                 WHERE clipboard_items_fts MATCH ?1
                   AND (?2 IS NULL OR c.kind = ?2)
                   AND (?3 = 0 OR c.pinned = 1)
                 ORDER BY c.pinned DESC, c.updated_at DESC
                 LIMIT ?4",
            )
            .map_err(|err| format!("准备剪贴板 FTS5 查询失败: {err}"))?;
        let rows = stmt
            .query_map(
                params![fts_phrase, kind_filter, pinned_only, limit],
                row_to_item,
            )
            .map_err(|err| format!("执行剪贴板 FTS5 查询失败: {err}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|err| format!("解析剪贴板 FTS5 结果失败: {err}"))?
    } else {
        let like_pattern = escape_like_pattern(keyword);
        let mut stmt = conn
            .prepare(
                "SELECT id, kind, content_hash, title, text_content, blob_path,
                        image_width, image_height, byte_size, pinned, created_at, updated_at
                 FROM clipboard_items
                 WHERE (title LIKE ?1 ESCAPE '!' OR COALESCE(text_content, '') LIKE ?1 ESCAPE '!')
                   AND (?2 IS NULL OR kind = ?2)
                   AND (?3 = 0 OR pinned = 1)
                 ORDER BY pinned DESC, updated_at DESC
                 LIMIT ?4",
            )
            .map_err(|err| format!("准备剪贴板短词查询失败: {err}"))?;
        let rows = stmt
            .query_map(
                params![like_pattern, kind_filter, pinned_only, limit],
                row_to_item,
            )
            .map_err(|err| format!("执行剪贴板短词查询失败: {err}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|err| format!("解析剪贴板短词结果失败: {err}"))?
    };

    Ok((items, total_count))
}

/// 切换条目置顶状态（取消置顶若超出非置顶上限同步触发 FIFO 淘汰）
pub fn set_clipboard_item_pinned(
    vault: &ScopedLocalVault,
    id: &str,
    pinned: bool,
) -> Result<ClipboardItemVO, String> {
    let changed = vault
        .connection()
        .execute(
            "UPDATE clipboard_items SET pinned = ?1 WHERE id = ?2",
            params![i64::from(pinned), id],
        )
        .map_err(|err| format!("更新剪贴板置顶状态失败: {err}"))?;
    if changed == 0 {
        return Err("目标剪贴板记录不存在".to_string());
    }
    let item = find_item_by_id(vault, id)?.ok_or_else(|| "更新后无法读取剪贴板记录".to_string())?;
    if !pinned {
        let _ = evict_overflow_unpinned(vault, DEFAULT_MAX_UNPINNED_ITEMS)?;
    }
    Ok(item)
}

/// 删除单条剪贴板记录并物理清理无引用的图片文件
pub fn delete_clipboard_item(vault: &ScopedLocalVault, id: &str) -> Result<bool, String> {
    let existing = find_item_by_id(vault, id)?;
    let Some(item) = existing else {
        return Ok(false);
    };
    vault
        .connection()
        .execute("DELETE FROM clipboard_items WHERE id = ?1", params![id])
        .map_err(|err| format!("删除剪贴板记录失败: {err}"))?;
    if let Some(blob) = item.blob_path.as_deref() {
        remove_blob_if_unreferenced(vault, blob);
    }
    Ok(true)
}

/// 清空当前隔离库全部剪贴板历史并同步清空 `clipboard_blobs/` 目录
pub fn clear_clipboard_history(vault: &ScopedLocalVault) -> Result<usize, String> {
    let deleted = vault
        .connection()
        .execute("DELETE FROM clipboard_items", [])
        .map_err(|err| format!("清空剪贴板历史失败: {err}"))?;

    clear_blobs_dir(&vault.clipboard_blobs_dir)?;
    Ok(deleted)
}

fn clear_blobs_dir(dir: &Path) -> Result<(), String> {
    if !dir.is_dir() {
        return Ok(());
    }
    let entries = fs::read_dir(dir).map_err(|err| format!("遍历图片缓存目录失败: {err}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            let _ = fs::remove_file(path);
        }
    }
    Ok(())
}

/// 读取指定图片条目的原始 PNG 字节流与内容哈希（仅限当前激活隔离库内合法文件）
pub fn read_clipboard_image_png(
    vault: &ScopedLocalVault,
    id: &str,
) -> Result<(Vec<u8>, String), String> {
    let item = find_item_by_id(vault, id)?.ok_or_else(|| "目标剪贴板图片条目不存在".to_string())?;
    let blob_name = item
        .blob_path
        .as_deref()
        .ok_or_else(|| "该剪贴板条目不包含本地图片文件".to_string())?;
    let safe_name = validate_blob_filename(blob_name)?;
    let full_path = vault.clipboard_blobs_dir.join(safe_name);
    let bytes = fs::read(&full_path).map_err(|err| format!("读取本地剪贴板图片文件失败: {err}"))?;
    Ok((bytes, item.content_hash))
}

/// 读取指定图片条目的 `data:image/png;base64,...` 预览串（零宽放磁盘路径权限）
pub fn read_clipboard_image_data_url(vault: &ScopedLocalVault, id: &str) -> Result<String, String> {
    let (bytes, _) = read_clipboard_image_png(vault, id)?;
    Ok(format!(
        "data:image/png;base64,{}",
        BASE64_STANDARD.encode(&bytes)
    ))
}

/// 读取指定历史条目准备回写系统剪贴板（返回内容体与供豁免登记的 `content_hash`）
pub enum ClipboardRestorePayload {
    Text {
        text: String,
        content_hash: String,
    },
    Image {
        rgba: Vec<u8>,
        width: u32,
        height: u32,
        content_hash: String,
    },
}

pub fn load_item_for_restore(
    vault: &ScopedLocalVault,
    id: &str,
) -> Result<ClipboardRestorePayload, String> {
    let item = find_item_by_id(vault, id)?.ok_or_else(|| "目标剪贴板记录不存在".to_string())?;
    match item.kind {
        ClipboardItemKind::Text | ClipboardItemKind::Code => {
            let text = item
                .text_content
                .ok_or_else(|| "该文本条目内容为空".to_string())?;
            Ok(ClipboardRestorePayload::Text {
                text,
                content_hash: item.content_hash,
            })
        }
        ClipboardItemKind::Image => {
            let (png_bytes, content_hash) = read_clipboard_image_png(vault, id)?;
            let (rgba, width, height) = decode_png_to_rgba(&png_bytes)?;
            Ok(ClipboardRestorePayload::Image {
                rgba,
                width,
                height,
                content_hash,
            })
        }
    }
}

/// 执行单轮低功耗剪贴板采集检测（可被后台监控线程与离线单测直接驱动）
pub fn poll_clipboard_once(
    should_capture: bool,
    exemption: &SensitiveClipboardExemption,
    vault_manager: &VaultManager,
    port: &dyn ClipboardCapturePort,
    cursor: &mut ClipboardWatcherCursor,
) -> Result<bool, String> {
    let current_token = port.change_token();

    // 未登录、PIN 锁屏、隐私暂停或无激活隔离库时严格跳过采集，并前推序号防解锁后追溯入库
    if !should_capture || !vault_manager.has_active() {
        if current_token.is_some() {
            cursor.last_token = current_token;
        }
        return Ok(false);
    }

    // Windows / macOS：序号未变化直接短路返回（空闲待机 CPU 近似 0%）
    if let Some(token) = current_token {
        if cursor.last_token == Some(token) {
            return Ok(false);
        }
        cursor.last_token = Some(token);
    }

    let Some(raw) = port.read_snapshot() else {
        return Ok(false);
    };

    match raw {
        ClipboardRawContent::Text(text) => {
            if text.trim().is_empty() || text.len() > MAX_TEXT_BYTES {
                return Ok(false);
            }
            let content_hash = SensitiveClipboardExemption::digest_text(&text);
            if cursor.last_hash.as_deref() == Some(content_hash.as_str()) {
                return Ok(false);
            }
            cursor.last_hash = Some(content_hash.clone());
            if exemption.consume_if_exempt(&content_hash) {
                return Ok(false);
            }
            let ingested = vault_manager
                .with_active(|vault| ingest_text(vault, &text, DEFAULT_MAX_UNPINNED_ITEMS))?;
            Ok(ingested.is_some())
        }
        ClipboardRawContent::ImageRgba {
            rgba,
            width,
            height,
        } => {
            let png_bytes = encode_rgba_to_png(&rgba, width, height)?;
            if png_bytes.is_empty() || png_bytes.len() > MAX_IMAGE_PNG_BYTES {
                return Ok(false);
            }
            let content_hash = SensitiveClipboardExemption::digest_bytes(&png_bytes);
            if cursor.last_hash.as_deref() == Some(content_hash.as_str()) {
                return Ok(false);
            }
            cursor.last_hash = Some(content_hash.clone());
            if exemption.consume_if_exempt(&content_hash) {
                return Ok(false);
            }
            let ingested = vault_manager.with_active(|vault| {
                ingest_image_png(vault, &png_bytes, width, height, DEFAULT_MAX_UNPINNED_ITEMS)
            })?;
            Ok(ingested.is_some())
        }
    }
}

#[cfg(target_os = "windows")]
fn platform_clipboard_change_token() -> Option<u64> {
    #[link(name = "user32")]
    extern "system" {
        fn GetClipboardSequenceNumber() -> u32;
    }
    // SAFETY: GetClipboardSequenceNumber 为无副作用 Win32 只读系统调用
    Some(u64::from(unsafe { GetClipboardSequenceNumber() }))
}

#[cfg(target_os = "macos")]
fn platform_clipboard_change_token() -> Option<u64> {
    let count = objc2_app_kit::NSPasteboard::generalPasteboard().changeCount();
    Some(count as u64)
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn platform_clipboard_change_token() -> Option<u64> {
    None
}

struct TauriClipboardPort {
    app: AppHandle,
}

impl ClipboardCapturePort for TauriClipboardPort {
    fn change_token(&self) -> Option<u64> {
        platform_clipboard_change_token()
    }

    fn read_snapshot(&self) -> Option<ClipboardRawContent> {
        if let Ok(text) = self.app.clipboard().read_text() {
            if !text.trim().is_empty() {
                return Some(ClipboardRawContent::Text(text));
            }
        }
        if let Ok(image) = self.app.clipboard().read_image() {
            let width = image.width();
            let height = image.height();
            let rgba = image.rgba().to_vec();
            if width > 0 && height > 0 && !rgba.is_empty() {
                return Some(ClipboardRawContent::ImageRgba {
                    rgba,
                    width,
                    height,
                });
            }
        }
        None
    }
}

/// 启动低功耗跨平台后台剪贴板监控线程（独立工作线程，避免阻塞主线程与 Linux WebView 死锁）
pub fn spawn_clipboard_watcher(app: AppHandle) {
    let spawn_result = thread::Builder::new()
        .name("solid-clipboard-watcher".to_string())
        .spawn(move || {
            let port = TauriClipboardPort { app: app.clone() };
            let mut cursor = ClipboardWatcherCursor {
                last_token: port.change_token(),
                last_hash: None,
            };

            loop {
                thread::sleep(WATCHER_INTERVAL);
                let shell_state = app.state::<ShellRuntimeState>();
                let vault_manager = app.state::<VaultManager>();
                let exemption = app.state::<SensitiveClipboardExemption>();

                let should_capture = shell_state.should_capture_clipboard();
                match poll_clipboard_once(
                    should_capture,
                    &exemption,
                    &vault_manager,
                    &port,
                    &mut cursor,
                ) {
                    Ok(true) => {
                        let _ = app.emit(EVENT_CLIPBOARD_CHANGED, ());
                    }
                    Ok(false) => {}
                    Err(err) => {
                        log::debug!("后台剪贴板采集跳过本次异常: {err}");
                    }
                }
            }
        });

    if let Err(err) = spawn_result {
        log::warn!("启动后台剪贴板监控线程失败: {err}");
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use tempfile::tempdir;

    use super::*;
    use crate::core::vault::VaultScope;

    struct MockClipboardPort {
        token: Mutex<Option<u64>>,
        content: Mutex<Option<ClipboardRawContent>>,
    }

    impl MockClipboardPort {
        fn new() -> Self {
            Self {
                token: Mutex::new(Some(1)),
                content: Mutex::new(None),
            }
        }

        fn push(&self, seq: u64, content: ClipboardRawContent) {
            *self.token.lock().expect("lock token") = Some(seq);
            *self.content.lock().expect("lock content") = Some(content);
        }
    }

    impl ClipboardCapturePort for MockClipboardPort {
        fn change_token(&self) -> Option<u64> {
            *self.token.lock().expect("lock token")
        }

        fn read_snapshot(&self) -> Option<ClipboardRawContent> {
            self.content.lock().expect("lock content").clone()
        }
    }

    fn sample_rgba_2x2(r: u8, g: u8, b: u8) -> Vec<u8> {
        vec![r, g, b, 255, r, g, b, 255, r, g, b, 255, r, g, b, 255]
    }

    #[test]
    fn text_code_image_dedup_fts5_trigram_and_short_like_search_work_end_to_end() {
        let dir = tempdir().expect("tempdir");
        let scope = VaultScope {
            profile_id: "prod".into(),
            owner_tenant_id: "0".into(),
            user_id: "1001".into(),
        };
        let vault = ScopedLocalVault::open(dir.path(), scope).expect("open vault");

        let first = ingest_text(&vault, "企业差旅报销审批流程说明_100%", 500)
            .expect("ingest text")
            .expect("text item");
        assert_eq!(first.kind, ClipboardItemKind::Text);

        let code = ingest_text(
            &vault,
            "pub fn compute_hash(input: &str) -> String {\n    input.to_string()\n}",
            500,
        )
        .expect("ingest code")
        .expect("code item");
        assert_eq!(code.kind, ClipboardItemKind::Code);

        let img = ingest_image_rgba(&vault, &sample_rgba_2x2(12, 98, 224), 2, 2, 500)
            .expect("ingest image")
            .expect("image item");
        assert_eq!(img.kind, ClipboardItemKind::Image);
        let blob_name = img.blob_path.as_deref().expect("blob_path");
        assert!(vault.clipboard_blobs_dir.join(blob_name).is_file());

        // 重复复制相同文本不新增行，仅刷新 updated_at 置前
        let dedup = ingest_text(&vault, "企业差旅报销审批流程说明_100%", 500)
            .expect("dedup text")
            .expect("dedup item");
        assert_eq!(dedup.id, first.id);
        assert!(dedup.updated_at > first.updated_at);

        let (all_items, total) =
            query_clipboard_items(&vault, &ClipboardQueryInput::default()).expect("list all");
        assert_eq!(total, 3);
        assert_eq!(all_items[0].id, first.id);

        // >= 3 字符中文连续子串走 FTS5 trigram 精准命中
        let (fts_hits, _) = query_clipboard_items(
            &vault,
            &ClipboardQueryInput {
                keyword: Some("报销审批".into()),
                ..Default::default()
            },
        )
        .expect("fts search");
        assert_eq!(fts_hits.len(), 1);
        assert_eq!(fts_hits[0].id, first.id);

        // >= 3 字符英文代码子串走 FTS5 trigram 精准命中
        let (code_hits, _) = query_clipboard_items(
            &vault,
            &ClipboardQueryInput {
                keyword: Some("compute_hash".into()),
                kind: Some(ClipboardItemKind::Code),
                ..Default::default()
            },
        )
        .expect("code fts search");
        assert_eq!(code_hits.len(), 1);
        assert_eq!(code_hits[0].id, code.id);

        // 1~2 字符短查询走参数化 LIKE ESCAPE '!'（含 % / _ 通配符字面量安全转义）
        let (short_cn, _) = query_clipboard_items(
            &vault,
            &ClipboardQueryInput {
                keyword: Some("差旅".into()),
                ..Default::default()
            },
        )
        .expect("short cn search");
        assert_eq!(short_cn.len(), 1);
        assert_eq!(short_cn[0].id, first.id);

        let (escaped_like, _) = query_clipboard_items(
            &vault,
            &ClipboardQueryInput {
                keyword: Some("0%".into()),
                ..Default::default()
            },
        )
        .expect("escaped like search");
        assert_eq!(escaped_like.len(), 1);
        assert_eq!(escaped_like[0].id, first.id);

        // 验证 PNG 编解码回读与 Data URL 输出
        let data_url = read_clipboard_image_data_url(&vault, &img.id).expect("data url");
        assert!(data_url.starts_with("data:image/png;base64,"));
        let restored = load_item_for_restore(&vault, &img.id).expect("restore image");
        match restored {
            ClipboardRestorePayload::Image {
                rgba,
                width,
                height,
                ..
            } => {
                assert_eq!((width, height), (2, 2));
                assert_eq!(rgba, sample_rgba_2x2(12, 98, 224));
            }
            ClipboardRestorePayload::Text { .. } => panic!("expected image payload"),
        }

        // 清空历史后 SQLite 与 clipboard_blobs/ 均归零
        let cleared = clear_clipboard_history(&vault).expect("clear all");
        assert_eq!(cleared, 3);
        let (_, remaining) =
            query_clipboard_items(&vault, &ClipboardQueryInput::default()).expect("after clear");
        assert_eq!(remaining, 0);
        assert!(!vault.clipboard_blobs_dir.join(blob_name).exists());
    }

    #[test]
    fn fifo_evicts_oldest_unpinned_and_deletes_orphan_blob_while_preserving_pinned() {
        let dir = tempdir().expect("tempdir");
        let scope = VaultScope {
            profile_id: "prod".into(),
            owner_tenant_id: "0".into(),
            user_id: "2002".into(),
        };
        let vault = ScopedLocalVault::open(dir.path(), scope).expect("open vault");

        // 插入 1 条最早置顶图片 + 501 条非置顶项（第 1 条非置顶为图片，应被 FIFO 淘汰并删除物理 PNG）
        let pinned_img = ingest_image_rgba(&vault, &sample_rgba_2x2(255, 0, 0), 2, 2, 500)
            .expect("pinned img")
            .expect("item");
        set_clipboard_item_pinned(&vault, &pinned_img.id, true).expect("pin image");

        let oldest_unpinned_img = ingest_image_rgba(&vault, &sample_rgba_2x2(0, 255, 0), 2, 2, 500)
            .expect("unpinned img")
            .expect("item");
        let evicted_blob = oldest_unpinned_img
            .blob_path
            .clone()
            .expect("unpinned blob");
        let pinned_blob = pinned_img.blob_path.clone().expect("pinned blob");
        assert!(vault.clipboard_blobs_dir.join(&evicted_blob).is_file());

        for idx in 1..=500 {
            ingest_text(&vault, &format!("常规本地剪贴板历史条目 #{idx:03}"), 500)
                .expect("ingest loop");
        }

        let (items, total) = query_clipboard_items(
            &vault,
            &ClipboardQueryInput {
                limit: Some(600),
                ..Default::default()
            },
        )
        .expect("list after 501");
        // 1 条置顶 + 500 条非置顶 = 501 条
        assert_eq!(total, 501);
        assert_eq!(items[0].id, pinned_img.id);
        assert!(items[0].pinned);
        assert!(vault.clipboard_blobs_dir.join(&pinned_blob).is_file());
        // 最早那条非置顶图片已被 FIFO 淘汰，孤儿 PNG 文件同步删除
        assert!(!items.iter().any(|i| i.id == oldest_unpinned_img.id));
        assert!(!vault.clipboard_blobs_dir.join(&evicted_blob).exists());
    }

    #[test]
    fn watcher_respects_privacy_pause_lock_exemption_and_account_isolation() {
        let dir = tempdir().expect("tempdir");
        let manager = VaultManager::new(dir.path().to_path_buf());
        let exemption = SensitiveClipboardExemption::default();
        let port = MockClipboardPort::new();
        let mut cursor = ClipboardWatcherCursor::default();

        // 1. 未登录（无激活隔离库）严格不入库
        port.push(2, ClipboardRawContent::Text("未登录期间的剪贴板".into()));
        assert!(
            !poll_clipboard_once(true, &exemption, &manager, &port, &mut cursor).expect("poll")
        );

        // 激活账号 A 隔离库
        let scope_a = VaultScope {
            profile_id: "prod".into(),
            owner_tenant_id: "0".into(),
            user_id: "alice".into(),
        };
        manager.activate(scope_a).expect("activate A");

        // 2. PIN 锁屏或隐私暂停态（should_capture = false）不入库，且解除后不会追溯入库
        port.push(3, ClipboardRawContent::Text("锁屏期间复制的机密".into()));
        assert!(
            !poll_clipboard_once(false, &exemption, &manager, &port, &mut cursor).expect("locked")
        );
        assert!(
            !poll_clipboard_once(true, &exemption, &manager, &port, &mut cursor)
                .expect("unlocked no retroactive")
        );

        // 3. 命中 clipboard_write_sensitive 一次性豁免哈希绝不入库
        let secret = "MFA-RECOVERY-1111-2222";
        exemption.register_text(secret);
        port.push(4, ClipboardRawContent::Text(secret.into()));
        assert!(
            !poll_clipboard_once(true, &exemption, &manager, &port, &mut cursor).expect("exempt")
        );

        // 4. 正常文本采集入库至账号 A
        port.push(
            5,
            ClipboardRawContent::Text("账号 A 的正常剪贴板记录".into()),
        );
        assert!(
            poll_clipboard_once(true, &exemption, &manager, &port, &mut cursor).expect("capture A")
        );
        let (_, count_a) = manager
            .with_active(|v| query_clipboard_items(v, &ClipboardQueryInput::default()))
            .expect("query A");
        assert_eq!(count_a, 1);

        // 5. 切换账号 B 隔离库后彻底不可见账号 A 历史
        let scope_b = VaultScope {
            profile_id: "prod".into(),
            owner_tenant_id: "0".into(),
            user_id: "bob".into(),
        };
        manager.activate(scope_b).expect("activate B");
        let (_, count_b) = manager
            .with_active(|v| query_clipboard_items(v, &ClipboardQueryInput::default()))
            .expect("query B");
        assert_eq!(count_b, 0);
    }
}
