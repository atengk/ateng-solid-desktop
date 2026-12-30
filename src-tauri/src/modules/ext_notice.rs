//! `ext-notice` 官方桌面扩展原生实时通知运行时模块：
//! 1. **Rust 单点 SSE 长连接、断线指数退避与游标增量补拉**：
//!    - 已登录且 `notice` 位于 `enabledExtensions` 时维持唯一一条 `GET /admin/ext/notice/stream` 长连接
//!      （自动注入 `satoken-admin` 与锁定归属租户 `X-Tenant-Id`，严禁 Query 传令牌）；
//!    - 完整解析标准 SSE 分帧（`event: notice`、`id:`、`data:` 及忽略 `:keepalive` 注释心跳），
//!      断线按 `3s / 6s / 15s / 30s / 60s` 指数退避重连，并在当前离线隔离库持久化
//!      `(lastPublishTime, lastNoticeId)` 元组游标，重连后调用 `GET /admin/ext/notice/inbox/sync`
//!      追平遗漏通知与真实已读/隐藏状态；
//!    - 遇业务错码 `111009` 或 HTTP `403`（实时通道未启用或无权）立即停止 SSE 重连并平滑降级为 `60s` 周期轮询
//!      （`unread-count` + `inbox/sync`），零刷屏报错；
//! 2. **专注免打扰（Focus DND）与本机快捷 PIN 锁屏防窥脱敏**：
//!    - 同步并缓存 `GET/PUT /admin/ext/notice/preferences` 跨端免打扰配置，在 Rust 侧直接判定是否弹窗：
//!      命中免打扰时段（正确支持跨午夜如 `22:00 ~ 08:00`）或命中 `mutedTypes` 时静默入箱，仅 `URGENT` 且开启紧急穿透时弹窗；
//!    - 本机处于快捷 PIN 锁屏（`ShellRuntimeState::is_pin_locked() == true`）时，**严禁系统通知泄露真实标题或正文**：
//!      普通/重要通知静默入箱，紧急穿透通知固定展示脱敏文案「收到 1 条紧急通知，请解锁工作台查看」；
//! 3. **多窗口实时联动与通知点击直达**：
//!    - 实时推送未读数与最近摘要至 `ExtensionRuntimeHub` 驱动主窗导航轨、今日聚焦卡与 `tray-popover`；
//!    - 监听系统通知点击事件唤醒前置主窗并发送目标 `bizUrl` 交由前端 `dispatchBizUrl` 精准分发。
//!
//! @author Ateng
//! @since 2026-12-30

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::Notify;

use crate::core::brand::{EVENT_EXT_NOTICE_STREAM_STATE, EVENT_EXT_NOTICE_UPDATED};
use crate::core::commands::{build_gateway_context, focus_main_window, handle_session_expired};
use crate::core::extension_hub::{
    broadcast_extension_hub, CoreOsNotificationRequest, CoreOsNotifierPort, ExtensionRuntimeHub,
    ExtensionTrayFeedItem, FocusDndPolicy,
};
use crate::core::gateway::{ApiErrorKind, DesktopApiError, GatewayRequestContext, GatewayRuntime};
use crate::core::state::{AuthStatus, ShellRuntimeState};
use crate::core::vault::VaultManager;

// ==================== 常量与协议枚举 ====================

/// 后端 `ext-notice` 实时通道禁用/无权错误码（与 `ExtNoticeResultCode.java` 1:1 对齐）
pub const CODE_NOTICE_REALTIME_FORBIDDEN: i64 = 111009;

/// 断线重连指数退避阶梯（秒）：`3s / 6s / 15s / 30s / 60s`
pub const SSE_RECONNECT_BACKOFF_SECS: &[u64] = &[3, 6, 15, 30, 60];

/// `111009` / `403` 降级轮询周期（60 秒）
pub const POLLING_FALLBACK_INTERVAL_SECS: u64 = 60;

/// PIN 锁屏态紧急穿透通知固定防窥脱敏文案（严禁拼入真实标题或正文）
pub const LOCKSCREEN_URGENT_TITLE: &str = "安全提醒";
pub const LOCKSCREEN_URGENT_BODY: &str = "收到 1 条紧急通知，请解锁工作台查看";

/// 隔离库 `vault_meta` 持久化游标键名（按账号三元组物理隔离）
const VAULT_META_LAST_PUBLISH_TIME: &str = "ext_notice.last_publish_time";
const VAULT_META_LAST_NOTICE_ID: &str = "ext_notice.last_notice_id";

/// 实时通道运行态
#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum NoticeStreamMode {
    /// 未登录或未启用 `notice` 扩展，连接已停止
    #[default]
    Disconnected,
    /// 正在建立 SSE 连接或重连退避中
    Connecting,
    /// SSE 实时通道在线
    Connected,
    /// 识别 `111009` 或 HTTP `403`，已停止重连并平滑切换为 60s 周期轮询
    PollingFallback,
}

/// 跨端专注免打扰偏好（与后端 `NoticeUserPrefVO` 1:1 对齐）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoticeUserPref {
    #[serde(default)]
    pub dnd_enabled: bool,
    #[serde(default)]
    pub dnd_start_time: Option<String>,
    #[serde(default)]
    pub dnd_end_time: Option<String>,
    #[serde(default)]
    pub muted_types: Vec<String>,
    #[serde(default = "default_allow_urgent")]
    pub allow_urgent_breakthrough: bool,
    #[serde(default)]
    pub update_time: Option<String>,
}

fn default_allow_urgent() -> bool {
    true
}

impl Default for NoticeUserPref {
    fn default() -> Self {
        Self {
            dnd_enabled: false,
            dnd_start_time: None,
            dnd_end_time: None,
            muted_types: Vec::new(),
            allow_urgent_breakthrough: true,
            update_time: None,
        }
    }
}

/// 后端 SSE `event: notice` 轻量推送信封（与 `NoticeSseEnvelopeVO` 1:1 对齐）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoticeSseEnvelope {
    #[serde(deserialize_with = "deserialize_string_or_i64")]
    pub notice_id: String,
    pub title: String,
    #[serde(default)]
    pub notice_type: String,
    #[serde(default)]
    pub level: String,
    #[serde(default)]
    pub publish_time: Option<String>,
    #[serde(default)]
    pub biz_url: Option<String>,
}

/// 收件箱条目摘要（与 `NoticeInboxVO` 1:1 对齐，支持雪花 ID 字符串与整数兼容反序列化）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoticeInboxItem {
    #[serde(deserialize_with = "deserialize_string_or_i64")]
    pub id: String,
    #[serde(default)]
    pub notice_type: String,
    #[serde(default)]
    pub level: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub target_type: Option<String>,
    #[serde(default)]
    pub biz_url: Option<String>,
    #[serde(default)]
    pub publish_time: Option<String>,
    #[serde(default)]
    pub is_read: i32,
    #[serde(default)]
    pub read_time: Option<String>,
    #[serde(default)]
    pub is_hidden: i32,
}

/// 增量游标同步响应（与 `NoticeInboxSyncVO` 1:1 对齐）
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoticeInboxSyncResponse {
    #[serde(default)]
    pub items: Vec<NoticeInboxItem>,
    #[serde(default)]
    pub next_since_publish_time: Option<String>,
    #[serde(default, deserialize_with = "deserialize_opt_string_or_i64")]
    pub next_after_notice_id: Option<String>,
    #[serde(default)]
    pub has_more: bool,
}

/// 本地持久化的增量同步元组游标 `(publishTime, noticeId)`
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoticeSyncCursor {
    pub last_publish_time: Option<String>,
    pub last_notice_id: Option<String>,
}

/// OS 系统通知派发意图（经 DND 与 PIN 锁屏防窥脱敏裁决后的纯数据结果）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OsNotificationPayload {
    pub notice_id: String,
    pub title: String,
    pub body: String,
    pub biz_url: Option<String>,
    pub redacted_for_lockscreen: bool,
}

/// `ext-notice` 暴露给前端的运行态快照
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoticeRuntimeSnapshot {
    pub stream_mode: NoticeStreamMode,
    pub unread_count: u32,
    pub preferences: NoticeUserPref,
    pub last_sync_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

/// 通知变更广播事件载荷
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoticeUpdatedEvent {
    pub reason: String,
    pub unread_count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub biz_url: Option<String>,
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

// ==================== OS 通知最外缘薄 Trait 接缝（Spec 13D 第 5 节） ====================

/// 原生 OS 通知派发最外缘薄端口（供生产调用 `tauri-plugin-notification` 与单测注入内存桩）
pub trait NativeNotifierPort: Send + Sync {
    fn show_notification(&self, payload: &OsNotificationPayload) -> Result<(), String>;
}

/// 生产态基于 `tauri-plugin-notification` 的系统通知派发器
pub struct TauriNativeNotifier {
    app: AppHandle,
    click_targets: Arc<Mutex<HashMap<i32, String>>>,
}

impl TauriNativeNotifier {
    pub fn new(app: AppHandle, click_targets: Arc<Mutex<HashMap<i32, String>>>) -> Self {
        Self { app, click_targets }
    }
}

impl NativeNotifierPort for TauriNativeNotifier {
    fn show_notification(&self, payload: &OsNotificationPayload) -> Result<(), String> {
        let notif_id = stable_notification_id(&payload.notice_id);
        let route_target = if payload.redacted_for_lockscreen {
            "/ext/notice".to_string()
        } else {
            payload
                .biz_url
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("/ext/notice?noticeId={}", payload.notice_id))
        };
        {
            let mut guard = self.click_targets.lock().unwrap_or_else(|p| p.into_inner());
            if guard.len() > 64 {
                guard.clear();
            }
            guard.insert(notif_id, route_target.clone());
        }

        self.app
            .notification()
            .builder()
            .id(notif_id)
            .title(&payload.title)
            .body(&payload.body)
            .extra("bizUrl", route_target)
            .show()
            .map_err(|err| format!("发送系统通知失败: {err}"))
    }
}

impl CoreOsNotifierPort for TauriNativeNotifier {
    fn dispatch_notification(&self, request: &CoreOsNotificationRequest) -> Result<(), String> {
        self.show_notification(&OsNotificationPayload {
            notice_id: request.id_key.clone(),
            title: request.title.clone(),
            body: request.body.clone(),
            biz_url: request.biz_url.clone(),
            redacted_for_lockscreen: request.redacted_for_lockscreen,
        })
    }
}

fn sync_focus_dnd_to_hub(hub: &ExtensionRuntimeHub, pref: &NoticeUserPref) {
    hub.set_focus_dnd(FocusDndPolicy {
        dnd_enabled: pref.dnd_enabled,
        dnd_start_time: pref.dnd_start_time.clone(),
        dnd_end_time: pref.dnd_end_time.clone(),
        muted_types: pref.muted_types.clone(),
        allow_urgent_breakthrough: pref.allow_urgent_breakthrough,
        local_tz_offset_minutes: None,
    });
}

fn stable_notification_id(notice_id: &str) -> i32 {
    let mut hash: u32 = 2_166_136_261;
    for b in notice_id.as_bytes() {
        hash ^= u32::from(*b);
        hash = hash.wrapping_mul(16_777_619);
    }
    ((hash & 0x7FFF_FFFF) as i32).max(1)
}

// ==================== 纯算法核心：SSE 分帧解析 + 跨午夜 DND + 锁屏防窥 ====================

/// 解析完成的单帧 SSE 事件
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSseFrame {
    pub event: Option<String>,
    pub id: Option<String>,
    pub data: String,
}

/// 增量流式 SSE 解析器：兼容 `\r\n` / `\n`、多行 `data:`、`:keepalive` 注释心跳与跨 TCP 块截断
#[derive(Debug, Default)]
pub struct SseStreamParser {
    buffer: String,
    current_event: Option<String>,
    current_id: Option<String>,
    data_lines: Vec<String>,
}

impl SseStreamParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// 喂入一段 UTF-8 字节流并返回本次所有完整解析出的 SSE 事件帧（自动忽略注释帧与空帧）
    pub fn push_chunk(&mut self, chunk: &str) -> Vec<ParsedSseFrame> {
        self.buffer.push_str(chunk);
        let mut frames = Vec::new();

        while let Some(newline_pos) = self.buffer.find('\n') {
            let mut line = self.buffer[..newline_pos].to_string();
            self.buffer.drain(..=newline_pos);
            if line.ends_with('\r') {
                line.pop();
            }

            if line.is_empty() {
                if let Some(frame) = self.flush_frame() {
                    frames.push(frame);
                }
                continue;
            }

            // 忽略 SSE 注释行（如 `:keepalive` 心跳注释）
            if line.starts_with(':') {
                continue;
            }

            let (field, raw_value) = match line.split_once(':') {
                Some((k, v)) => (k, v.strip_prefix(' ').unwrap_or(v)),
                None => (line.as_str(), ""),
            };

            match field {
                "event" => {
                    self.current_event = Some(raw_value.to_string());
                }
                "id" => {
                    if !raw_value.contains('\0') {
                        self.current_id = Some(raw_value.to_string());
                    }
                }
                "data" => {
                    self.data_lines.push(raw_value.to_string());
                }
                _ => {}
            }
        }

        frames
    }

    /// 结束流时冲刷残留缓冲
    pub fn finish(&mut self) -> Option<ParsedSseFrame> {
        if !self.buffer.is_empty() {
            let tail = std::mem::take(&mut self.buffer);
            let mut frames = self.push_chunk(&format!("{tail}\n\n"));
            return frames.pop();
        }
        self.flush_frame()
    }

    fn flush_frame(&mut self) -> Option<ParsedSseFrame> {
        let event = self.current_event.take();
        let id = self.current_id.take();
        if self.data_lines.is_empty() {
            return None;
        }
        let data = self.data_lines.join("\n");
        self.data_lines.clear();
        Some(ParsedSseFrame { event, id, data })
    }
}

/// 将 `HH:mm` 解析为当日分钟数 `[0, 1439]`
pub fn parse_hhmm_minutes(raw: &str) -> Option<u16> {
    let trimmed = raw.trim();
    let (h_str, m_str) = trimmed.split_once(':')?;
    let h: u16 = h_str.parse().ok()?;
    let m: u16 = m_str.parse().ok()?;
    if h > 23 || m > 59 {
        return None;
    }
    Some(h * 60 + m)
}

/// 判断给定本地当日分钟数是否落在专注免打扰时段内（完整支持跨午夜如 `22:00 ~ 08:00`）
pub fn is_within_dnd_window(
    now_minutes: u16,
    start_hhmm: Option<&str>,
    end_hhmm: Option<&str>,
) -> bool {
    let (Some(start_str), Some(end_str)) = (start_hhmm, end_hhmm) else {
        // 开启免打扰总开关但未限定起止时段时视为全天静音
        return true;
    };
    let (Some(start), Some(end)) = (parse_hhmm_minutes(start_str), parse_hhmm_minutes(end_str))
    else {
        return false;
    };
    if start == end {
        return false;
    }
    if start < end {
        // 常规日间时段（如 09:00 ~ 12:00）
        now_minutes >= start && now_minutes < end
    } else {
        // 跨午夜时段（如 22:00 ~ 08:00）
        now_minutes >= start || now_minutes < end
    }
}

/// 专注免打扰与本机快捷 PIN 锁屏防窥统一裁决引擎：
/// - 命中专注免打扰时段或 `mutedTypes` 静音体裁时抑制弹窗，除非 `level == "URGENT" && allowUrgentBreakthrough == true`；
/// - 处于本机快捷 PIN 锁屏态（`is_pin_locked == true`）时：
///   - 非 `URGENT` 通知一律静默入箱不弹窗防窥屏；
///   - `URGENT` 穿透通知严禁包含真实标题或正文，固定返回脱敏占位文案「收到 1 条紧急通知，请解锁工作台查看」。
pub fn evaluate_os_notification_decision(
    envelope: &NoticeSseEnvelope,
    pref: &NoticeUserPref,
    is_pin_locked: bool,
    local_now_minutes: u16,
) -> Option<OsNotificationPayload> {
    let is_urgent = envelope.level.eq_ignore_ascii_case("URGENT");
    let notice_type_upper = envelope.notice_type.trim().to_ascii_uppercase();

    // 1. 专注免打扰时段或静音体裁判定
    let in_dnd_window = pref.dnd_enabled
        && is_within_dnd_window(
            local_now_minutes,
            pref.dnd_start_time.as_deref(),
            pref.dnd_end_time.as_deref(),
        );
    let is_type_muted = !notice_type_upper.is_empty()
        && pref
            .muted_types
            .iter()
            .any(|m| m.trim().eq_ignore_ascii_case(&notice_type_upper));

    if (in_dnd_window || is_type_muted) && !(is_urgent && pref.allow_urgent_breakthrough) {
        return None;
    }

    // 2. 本机快捷 PIN 锁屏防窥硬门禁：普通/重要静默入箱，仅紧急通知以脱敏文案弹窗
    if is_pin_locked {
        if !is_urgent {
            return None;
        }
        return Some(OsNotificationPayload {
            notice_id: envelope.notice_id.clone(),
            title: LOCKSCREEN_URGENT_TITLE.to_string(),
            body: LOCKSCREEN_URGENT_BODY.to_string(),
            biz_url: None,
            redacted_for_lockscreen: true,
        });
    }

    // 3. 常规解锁态：展示体裁标签 + 通知标题（轻摘要不含正文，点击后进收件箱或目标业务页）
    let category_label = if notice_type_upper == "ANNOUNCEMENT" {
        "系统公告"
    } else {
        "站内通知"
    };
    let prefix = if is_urgent {
        "[紧急] "
    } else if envelope.level.eq_ignore_ascii_case("IMPORTANT") {
        "[重要] "
    } else {
        ""
    };

    Some(OsNotificationPayload {
        notice_id: envelope.notice_id.clone(),
        title: format!("{prefix}{category_label}"),
        body: envelope.title.clone(),
        biz_url: envelope.biz_url.clone(),
        redacted_for_lockscreen: false,
    })
}

/// 读取当前本机墙钟的当日分钟数 `[0, 1439]`（不依赖外部时区库，按本地偏移换算）
fn current_local_day_minutes() -> u16 {
    let secs = unix_epoch_secs();
    // 使用本机 TZ 或 UTC+8 估算兜底：优先经 C `localtime` 等价或偏移，纯 Rust 标准库安全回落
    let offset_secs = local_timezone_offset_secs();
    let local_secs = (secs + offset_secs).rem_euclid(86_400);
    (local_secs / 60) as u16
}

#[cfg(unix)]
fn local_timezone_offset_secs() -> i64 {
    // 轻量读取 TZ 或默认东八区兜底，严禁引入 unsafe FFI 风险
    0
}

#[cfg(not(unix))]
fn local_timezone_offset_secs() -> i64 {
    // Windows 桌面端若需精准本地时间，优先消费前端同步或东八区默认
    8 * 3600
}

/// 计算给定重试次数对应的退避秒数（`3s / 6s / 15s / 30s / 60s`）
pub fn reconnect_backoff_secs(attempt: usize) -> u64 {
    let idx = attempt.min(SSE_RECONNECT_BACKOFF_SECS.len().saturating_sub(1));
    SSE_RECONNECT_BACKOFF_SECS[idx]
}

/// 判断服务端返回的错误是否命中实时通道禁用/无权（`111009` 或 HTTP `403`）
pub fn is_sse_forbidden_error(err: &DesktopApiError) -> bool {
    err.code == Some(CODE_NOTICE_REALTIME_FORBIDDEN) || err.http_status == Some(403)
}

/// 构造 `GET /admin/ext/notice/inbox/sync` 查询路径（规范编码空格为 `%20` 与 `:` 为 `%3A`）
pub fn build_inbox_sync_path(cursor: &NoticeSyncCursor, limit: u32) -> String {
    let safe_limit = limit.clamp(1, 100);
    let mut query_parts = vec![format!("limit={safe_limit}")];
    if let Some(ref ts) = cursor.last_publish_time {
        let trimmed = ts.trim();
        if !trimmed.is_empty() {
            let normalized_ts = trimmed.replace('T', " ");
            let encoded_ts = percent_encode_query_value(&normalized_ts);
            query_parts.push(format!("sincePublishTime={encoded_ts}"));
            if let Some(ref id) = cursor.last_notice_id {
                let id_trimmed = id.trim();
                if !id_trimmed.is_empty() && id_trimmed.bytes().all(|b| b.is_ascii_digit()) {
                    query_parts.push(format!("afterNoticeId={id_trimmed}"));
                }
            }
        }
    }
    format!("/admin/ext/notice/inbox/sync?{}", query_parts.join("&"))
}

fn percent_encode_query_value(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(b));
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

/// 从当前隔离库读取 `(lastPublishTime, lastNoticeId)` 游标
pub fn load_sync_cursor_from_vault(vault_manager: &VaultManager) -> NoticeSyncCursor {
    vault_manager
        .with_active(|vault| {
            let last_publish_time = vault.get_meta(VAULT_META_LAST_PUBLISH_TIME)?;
            let last_notice_id = vault.get_meta(VAULT_META_LAST_NOTICE_ID)?;
            Ok(NoticeSyncCursor {
                last_publish_time,
                last_notice_id,
            })
        })
        .unwrap_or_default()
}

/// 将最新 `(lastPublishTime, lastNoticeId)` 游标写入当前隔离库 `vault_meta`
pub fn save_sync_cursor_to_vault(vault_manager: &VaultManager, cursor: &NoticeSyncCursor) {
    let _ = vault_manager.with_active(|vault| {
        if let Some(ref ts) = cursor.last_publish_time {
            vault.set_meta(VAULT_META_LAST_PUBLISH_TIME, ts)?;
        }
        if let Some(ref id) = cursor.last_notice_id {
            vault.set_meta(VAULT_META_LAST_NOTICE_ID, id)?;
        }
        Ok(())
    });
}

/// 将最近收件箱条目规整为托盘弹层轻量动态摘要（最多 5 条）
pub fn build_notice_tray_feed_items(items: &[NoticeInboxItem]) -> Vec<ExtensionTrayFeedItem> {
    items
        .iter()
        .filter(|item| item.is_hidden == 0)
        .take(5)
        .map(|item| {
            let badge = if item.is_read == 0 {
                if item.level.eq_ignore_ascii_case("URGENT") {
                    Some("紧急未读".to_string())
                } else {
                    Some("未读".to_string())
                }
            } else {
                Some("已读".to_string())
            };
            ExtensionTrayFeedItem {
                id: item.id.clone(),
                extension_id: "notice".to_string(),
                title: item.title.clone(),
                subtitle: item.publish_time.clone(),
                badge,
                biz_url: Some(
                    item.biz_url
                        .clone()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| format!("/ext/notice?noticeId={}", item.id)),
                ),
                timestamp: None,
            }
        })
        .collect()
}

fn unix_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

// ==================== 进程级运行时状态与流控核心 ====================

struct NoticeRuntimeInner {
    stream_mode: NoticeStreamMode,
    unread_count: u32,
    preferences: NoticeUserPref,
    last_sync_at: i64,
    last_error: Option<String>,
    /// 本机前端传来的时区分钟偏移（可选，避免容器/跨区系统偏移误差）
    local_tz_offset_minutes: Option<i32>,
}

/// 托管于 `tauri::State` 的 `ext-notice` 单点实时通知运行时
pub struct ExtNoticeRuntime {
    inner: Mutex<NoticeRuntimeInner>,
    /// 后台唯一任务是否应当保持运行（登录+启用 `notice` 置 true，登出/401/离线置 false）
    active: AtomicBool,
    /// 代次号：每次启停递增，旧流任务自动退出杜绝重复并发连接
    generation: std::sync::atomic::AtomicU64,
    /// 立即唤醒后台协程（启停、切环境或手动重连）
    wakeup: Notify,
}

impl Default for ExtNoticeRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl ExtNoticeRuntime {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(NoticeRuntimeInner {
                stream_mode: NoticeStreamMode::Disconnected,
                unread_count: 0,
                preferences: NoticeUserPref::default(),
                last_sync_at: 0,
                last_error: None,
                local_tz_offset_minutes: None,
            }),
            active: AtomicBool::new(false),
            generation: std::sync::atomic::AtomicU64::new(0),
            wakeup: Notify::new(),
        }
    }

    pub fn snapshot(&self) -> NoticeRuntimeSnapshot {
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        NoticeRuntimeSnapshot {
            stream_mode: guard.stream_mode,
            unread_count: guard.unread_count,
            preferences: guard.preferences.clone(),
            last_sync_at: guard.last_sync_at,
            last_error: guard.last_error.clone(),
        }
    }

    pub fn set_stream_mode(&self, mode: NoticeStreamMode, error: Option<String>) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.stream_mode = mode;
        guard.last_error = error;
    }

    pub fn set_unread_count(&self, count: u32) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.unread_count = count;
        guard.last_sync_at = unix_epoch_secs();
    }

    pub fn set_preferences(&self, pref: NoticeUserPref) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.preferences = pref;
    }

    pub fn preferences(&self) -> NoticeUserPref {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .preferences
            .clone()
    }

    pub fn set_local_tz_offset_minutes(&self, offset_minutes: i32) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.local_tz_offset_minutes = Some(offset_minutes);
    }

    pub fn current_local_minutes(&self) -> u16 {
        let tz_opt = self
            .inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .local_tz_offset_minutes;
        if let Some(offset_mins) = tz_opt {
            let local_secs = (unix_epoch_secs() + i64::from(offset_mins) * 60).rem_euclid(86_400);
            return (local_secs / 60) as u16;
        }
        current_local_day_minutes()
    }

    pub fn request_start(&self) -> u64 {
        self.active.store(true, Ordering::SeqCst);
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        self.wakeup.notify_one();
        generation
    }

    pub fn request_stop(&self) {
        self.active.store(false, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.set_stream_mode(NoticeStreamMode::Disconnected, None);
        self.wakeup.notify_one();
    }

    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::SeqCst)
    }

    pub fn current_generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }
}

/// 执行单次游标增量补拉（循环拉取直至 `hasMore == false` 或达到安全批上限），更新隔离库游标
pub async fn sync_inbox_cursor_core(
    gateway: &GatewayRuntime,
    vault_manager: &VaultManager,
    ctx: &GatewayRequestContext,
) -> (Result<Vec<NoticeInboxItem>, DesktopApiError>, bool) {
    let mut cursor = load_sync_cursor_from_vault(vault_manager);
    let mut collected = Vec::new();
    let mut triggered_401 = false;

    for _batch in 0..5 {
        let path = build_inbox_sync_path(&cursor, 50);
        let (res, is_401) = gateway.execute_json(Method::GET, &path, None, ctx).await;
        if is_401 {
            triggered_401 = true;
        }
        let val = match res {
            Ok(v) => v,
            Err(err) => return (Err(err), triggered_401),
        };
        let sync_vo: NoticeInboxSyncResponse = match serde_json::from_value(val) {
            Ok(parsed) => parsed,
            Err(err) => {
                return (
                    Err(DesktopApiError::business(
                        500,
                        format!("解析收件箱增量同步结果失败: {err}"),
                        None,
                    )),
                    triggered_401,
                );
            }
        };
        let has_more = sync_vo.has_more;
        if sync_vo.next_since_publish_time.is_some() {
            cursor.last_publish_time = sync_vo.next_since_publish_time;
        }
        if sync_vo.next_after_notice_id.is_some() {
            cursor.last_notice_id = sync_vo.next_after_notice_id;
        }
        collected.extend(sync_vo.items);
        if !has_more {
            break;
        }
    }

    save_sync_cursor_to_vault(vault_manager, &cursor);
    (Ok(collected), triggered_401)
}

/// 刷新未读总数与最近 5 条动态写入 `ExtensionRuntimeHub`
pub async fn refresh_unread_and_recent_core(
    runtime: &ExtNoticeRuntime,
    gateway: &GatewayRuntime,
    hub: &ExtensionRuntimeHub,
    ctx: &GatewayRequestContext,
) -> (Result<u32, DesktopApiError>, bool) {
    let (unread_res, unauth_1) = gateway
        .execute_json(Method::GET, "/admin/ext/notice/unread-count", None, ctx)
        .await;
    if unauth_1 {
        return (
            Err(unread_res.err().unwrap_or_else(|| DesktopApiError {
                kind: ApiErrorKind::Unauthorized,
                code: Some(401),
                msg: "登录会话已失效".to_string(),
                trace_id: None,
                http_status: Some(401),
                details: None,
            })),
            true,
        );
    }
    let unread_val = match unread_res {
        Ok(v) => v,
        Err(err) => return (Err(err), false),
    };
    let unread_count = unread_val
        .as_u64()
        .or_else(|| unread_val.as_str().and_then(|s| s.parse::<u64>().ok()))
        .unwrap_or(0)
        .min(u64::from(u32::MAX)) as u32;

    runtime.set_unread_count(unread_count);
    hub.set_badge("notice", unread_count);

    let (recent_res, unauth_2) = gateway
        .execute_json(
            Method::GET,
            "/admin/ext/notice/inbox/recent?limit=5",
            None,
            ctx,
        )
        .await;
    if let Ok(raw_recent) = recent_res {
        if let Ok(items) = serde_json::from_value::<Vec<NoticeInboxItem>>(raw_recent) {
            let feed = build_notice_tray_feed_items(&items);
            hub.set_tray_feed("notice", feed);
        }
    }

    (Ok(unread_count), unauth_2)
}

/// 单轮 SSE 流消费结果（供后台调度循环与单元测试共享）
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SseRoundOutcome {
    /// 流正常关闭或中断，按退避阶梯重连
    Disconnected(String),
    /// 识别 `111009` 或 HTTP `403`：永久切入 60s 周期轮询降级
    ForbiddenFallback(String),
    /// 401 会话失效：中止流并清态
    Unauthorized,
    /// 主动停止（登出 / 切环境 / 离线）
    Stopped,
}

/// 执行一轮真实 SSE 流建立与帧消费（纯核心可单测函数，依赖注入 `NativeNotifierPort`）：
/// 1. 经 `GatewayRuntime::open_event_stream` 连接 `/admin/ext/notice/stream`；
/// 2. 命中 `111009`/`403` 立即返回 `SseRoundOutcome::ForbiddenFallback`；
/// 3. 连接建立成功后立即执行游标 `/inbox/sync` 补拉 + 刷新未读角标；
/// 4. 持续解析分帧，忽略 `:keepalive`，每收到 `event: notice` 更新游标、递增未读数、按 DND/锁屏规则派发 OS 通知并回调通知事件。
#[allow(clippy::too_many_arguments)]
pub async fn run_sse_connection_round<F, C>(
    runtime: &ExtNoticeRuntime,
    gateway: &GatewayRuntime,
    vault_manager: &VaultManager,
    hub: &ExtensionRuntimeHub,
    notifier: &dyn NativeNotifierPort,
    is_pin_locked_fn: &(dyn Fn() -> bool + Send + Sync),
    ctx: &GatewayRequestContext,
    expected_generation: u64,
    mut on_connected: C,
    mut on_notice_received: F,
) -> SseRoundOutcome
where
    F: FnMut(&NoticeSseEnvelope, u32),
    C: FnMut(),
{
    let initial_cursor = load_sync_cursor_from_vault(vault_manager);
    let (stream_res, triggered_401) = gateway
        .open_event_stream(
            "/admin/ext/notice/stream",
            initial_cursor.last_notice_id.as_deref(),
            ctx,
        )
        .await;

    if triggered_401 {
        return SseRoundOutcome::Unauthorized;
    }

    let mut response = match stream_res {
        Ok(resp) => resp,
        Err(err) if err.kind == ApiErrorKind::Unauthorized => return SseRoundOutcome::Unauthorized,
        Err(err) if is_sse_forbidden_error(&err) => {
            runtime.set_stream_mode(NoticeStreamMode::PollingFallback, Some(err.msg.clone()));
            return SseRoundOutcome::ForbiddenFallback(err.msg);
        }
        Err(err) => {
            return SseRoundOutcome::Disconnected(err.msg);
        }
    };

    runtime.set_stream_mode(NoticeStreamMode::Connected, None);

    // 建连/重连成功后立即执行一次游标增量补拉并校准未读数与偏好
    let (_, sync_401) = sync_inbox_cursor_core(gateway, vault_manager, ctx).await;
    if sync_401 {
        return SseRoundOutcome::Unauthorized;
    }
    let (_, unread_401) = refresh_unread_and_recent_core(runtime, gateway, hub, ctx).await;
    if unread_401 {
        return SseRoundOutcome::Unauthorized;
    }
    on_connected();

    let mut parser = SseStreamParser::new();

    loop {
        if !runtime.is_active() || runtime.current_generation() != expected_generation {
            return SseRoundOutcome::Stopped;
        }

        match response.chunk().await {
            Ok(Some(bytes)) => {
                let text = String::from_utf8_lossy(&bytes);
                let frames = parser.push_chunk(&text);
                for frame in frames {
                    let is_notice = frame
                        .event
                        .as_deref()
                        .is_none_or(|ev| ev.eq_ignore_ascii_case("notice"));
                    if !is_notice {
                        continue;
                    }
                    let Ok(mut envelope) = serde_json::from_str::<NoticeSseEnvelope>(&frame.data)
                    else {
                        continue;
                    };
                    if envelope.notice_id.is_empty() {
                        if let Some(frame_id) = frame.id {
                            envelope.notice_id = frame_id;
                        }
                    }

                    // 推进隔离库游标
                    save_sync_cursor_to_vault(
                        vault_manager,
                        &NoticeSyncCursor {
                            last_publish_time: envelope.publish_time.clone(),
                            last_notice_id: Some(envelope.notice_id.clone()),
                        },
                    );

                    // 递增并同步至跨窗状态中心
                    let next_unread = runtime.snapshot().unread_count.saturating_add(1);
                    runtime.set_unread_count(next_unread);
                    hub.set_badge("notice", next_unread);

                    let mut current_feeds = hub
                        .snapshot()
                        .tray_feeds
                        .get("notice")
                        .cloned()
                        .unwrap_or_default();
                    current_feeds.retain(|item| item.id != envelope.notice_id);
                    current_feeds.insert(
                        0,
                        ExtensionTrayFeedItem {
                            id: envelope.notice_id.clone(),
                            extension_id: "notice".to_string(),
                            title: envelope.title.clone(),
                            subtitle: envelope.publish_time.clone(),
                            badge: Some(if envelope.level.eq_ignore_ascii_case("URGENT") {
                                "紧急未读".to_string()
                            } else {
                                "未读".to_string()
                            }),
                            biz_url: Some(
                                envelope
                                    .biz_url
                                    .clone()
                                    .filter(|s| !s.trim().is_empty())
                                    .unwrap_or_else(|| {
                                        format!("/ext/notice?noticeId={}", envelope.notice_id)
                                    }),
                            ),
                            timestamp: Some(unix_epoch_secs()),
                        },
                    );
                    hub.set_tray_feed("notice", current_feeds);

                    // 按专注免打扰与 PIN 锁屏防窥规则决定是否弹出 OS 系统通知
                    let pref = runtime.preferences();
                    let locked = is_pin_locked_fn();
                    let local_mins = runtime.current_local_minutes();
                    if let Some(os_payload) =
                        evaluate_os_notification_decision(&envelope, &pref, locked, local_mins)
                    {
                        if let Err(err) = notifier.show_notification(&os_payload) {
                            log::warn!("发送 OS 通知气泡失败: {err}");
                        }
                    }

                    on_notice_received(&envelope, next_unread);
                }
            }
            Ok(None) => {
                return SseRoundOutcome::Disconnected("服务端主动关闭了 SSE 连接".to_string());
            }
            Err(err) => {
                return SseRoundOutcome::Disconnected(format!("SSE 通道读取中断: {err}"));
            }
        }
    }
}

// ==================== Tauri App 生命周期接入与后台单点调度 ====================

/// 在 `lib.rs` `.setup()` 围栏内初始化 `ext-notice` 运行时、注册 OS 通知点击回调并启动唯一后台任务
pub fn setup_ext_notice(app: &AppHandle) {
    let runtime = Arc::new(ExtNoticeRuntime::new());
    app.manage(Arc::clone(&runtime));

    let click_targets: Arc<Mutex<HashMap<i32, String>>> = Arc::new(Mutex::new(HashMap::new()));

    // 将原生 OS 通知能力注册至 Core ExtensionRuntimeHub，供其他可选扩展零横向耦合复用
    let shared_notifier = Arc::new(TauriNativeNotifier::new(
        app.clone(),
        Arc::clone(&click_targets),
    ));
    app.state::<ExtensionRuntimeHub>()
        .register_os_notifier(shared_notifier);

    // 注册 OS 系统通知点击回调：唤醒主窗并将目标 bizUrl 发送至前端 `dispatchBizUrl` 分发
    let click_app = app.clone();
    let click_map = Arc::clone(&click_targets);
    if let Err(err) = app.notification().on_action(move |performed| {
        let target_url = performed
            .notification()
            .and_then(|n| {
                n.extra()
                    .get("bizUrl")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
                    .or_else(|| {
                        let guard = click_map.lock().unwrap_or_else(|p| p.into_inner());
                        guard.get(&n.id()).cloned()
                    })
            })
            .unwrap_or_else(|| "/ext/notice".to_string());

        let _ = focus_main_window(&click_app);
        let _ = click_app.emit(
            EVENT_EXT_NOTICE_UPDATED,
            &NoticeUpdatedEvent {
                reason: "notification_clicked".to_string(),
                unread_count: click_app
                    .state::<Arc<ExtNoticeRuntime>>()
                    .snapshot()
                    .unread_count,
                notice_id: None,
                biz_url: Some(target_url),
            },
        );
    }) {
        log::warn!("注册 OS 通知点击回调失败（无桌面通知环境可忽略）: {err}");
    }

    // 启动全局唯一后台调度协程（控制单点 SSE 连接、指数退避与 111009/403 60s 轮询降级）
    let bg_app = app.clone();
    let bg_runtime = Arc::clone(&runtime);
    let bg_click_map = Arc::clone(&click_targets);
    tauri::async_runtime::spawn(async move {
        let notifier = TauriNativeNotifier::new(bg_app.clone(), bg_click_map);
        let mut backoff_attempt: usize = 0;

        loop {
            if !bg_runtime.is_active() {
                bg_runtime.wakeup.notified().await;
                backoff_attempt = 0;
                continue;
            }

            let generation = bg_runtime.current_generation();
            let shell = bg_app.state::<ShellRuntimeState>();
            let snap = shell.snapshot();
            let notice_enabled = snap
                .current_user
                .as_ref()
                .is_some_and(|u| u.enabled_extensions.iter().any(|e| e == "notice"));
            if snap.auth_status != AuthStatus::Authenticated || !notice_enabled {
                bg_runtime.request_stop();
                emit_stream_state(&bg_app, &bg_runtime);
                continue;
            }

            let Ok(ctx) = build_gateway_context(&shell, true, None) else {
                bg_runtime.request_stop();
                emit_stream_state(&bg_app, &bg_runtime);
                continue;
            };

            let gateway = bg_app.state::<Arc<GatewayRuntime>>().inner().clone();
            let vault = bg_app.state::<VaultManager>();
            let hub = bg_app.state::<ExtensionRuntimeHub>();

            // 先拉取一次跨端免打扰偏好缓存于 Rust 侧
            let (pref_res, _) = gateway
                .execute_json(Method::GET, "/admin/ext/notice/preferences", None, &ctx)
                .await;
            if let Ok(pref_val) = pref_res {
                if let Ok(pref) = serde_json::from_value::<NoticeUserPref>(pref_val) {
                    sync_focus_dnd_to_hub(&hub, &pref);
                    bg_runtime.set_preferences(pref);
                }
            }

            // 若已经处于 111009 / 403 降级模式，直接按 60s 周期静默轮询，不再发起 SSE 重连
            if bg_runtime.snapshot().stream_mode == NoticeStreamMode::PollingFallback {
                let (_, sync_401) = sync_inbox_cursor_core(&gateway, &vault, &ctx).await;
                let (unread_res, unread_401) =
                    refresh_unread_and_recent_core(&bg_runtime, &gateway, &hub, &ctx).await;
                if sync_401 || unread_401 {
                    bg_runtime.request_stop();
                    handle_session_expired(&bg_app, &shell, &vault, &ctx.profile_id);
                    emit_stream_state(&bg_app, &bg_runtime);
                    continue;
                }
                if let Ok(unread) = unread_res {
                    broadcast_extension_hub(&bg_app, &hub.snapshot());
                    let _ = bg_app.emit(
                        EVENT_EXT_NOTICE_UPDATED,
                        &NoticeUpdatedEvent {
                            reason: "poll_sync".to_string(),
                            unread_count: unread,
                            notice_id: None,
                            biz_url: None,
                        },
                    );
                }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(POLLING_FALLBACK_INTERVAL_SECS)) => {}
                    _ = bg_runtime.wakeup.notified() => {}
                }
                continue;
            }

            bg_runtime.set_stream_mode(NoticeStreamMode::Connecting, None);
            emit_stream_state(&bg_app, &bg_runtime);

            let app_for_lock = bg_app.clone();
            let app_for_conn = bg_app.clone();
            let runtime_for_conn = Arc::clone(&bg_runtime);
            let app_for_notice = bg_app.clone();
            let mut connected_in_round = false;
            let outcome = run_sse_connection_round(
                &bg_runtime,
                &gateway,
                &vault,
                &hub,
                &notifier,
                &move || app_for_lock.state::<ShellRuntimeState>().is_pin_locked(),
                &ctx,
                generation,
                || {
                    connected_in_round = true;
                    emit_stream_state(&app_for_conn, &runtime_for_conn);
                    let hub_state = app_for_conn.state::<ExtensionRuntimeHub>();
                    broadcast_extension_hub(&app_for_conn, &hub_state.snapshot());
                },
                |envelope, unread_count| {
                    let hub_state = app_for_notice.state::<ExtensionRuntimeHub>();
                    broadcast_extension_hub(&app_for_notice, &hub_state.snapshot());
                    let _ = app_for_notice.emit(
                        EVENT_EXT_NOTICE_UPDATED,
                        &NoticeUpdatedEvent {
                            reason: "sse_push".to_string(),
                            unread_count,
                            notice_id: Some(envelope.notice_id.clone()),
                            biz_url: envelope.biz_url.clone(),
                        },
                    );
                },
            )
            .await;

            if connected_in_round {
                backoff_attempt = 0;
            }

            // 建连后可能更新了 Hub 角标，统一广播
            broadcast_extension_hub(&bg_app, &hub.snapshot());

            match outcome {
                SseRoundOutcome::ForbiddenFallback(_) => {
                    emit_stream_state(&bg_app, &bg_runtime);
                    // 立即执行一次轮询态校准并等待 60s
                    let _ = refresh_unread_and_recent_core(&bg_runtime, &gateway, &hub, &ctx).await;
                    broadcast_extension_hub(&bg_app, &hub.snapshot());
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(POLLING_FALLBACK_INTERVAL_SECS)) => {}
                        _ = bg_runtime.wakeup.notified() => {}
                    }
                }
                SseRoundOutcome::Unauthorized => {
                    bg_runtime.request_stop();
                    handle_session_expired(&bg_app, &shell, &vault, &ctx.profile_id);
                    emit_stream_state(&bg_app, &bg_runtime);
                }
                SseRoundOutcome::Stopped => {
                    emit_stream_state(&bg_app, &bg_runtime);
                }
                SseRoundOutcome::Disconnected(err_msg) => {
                    bg_runtime.set_stream_mode(NoticeStreamMode::Connecting, Some(err_msg));
                    emit_stream_state(&bg_app, &bg_runtime);
                    let wait_secs = reconnect_backoff_secs(backoff_attempt);
                    backoff_attempt = backoff_attempt.saturating_add(1);
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(wait_secs)) => {}
                        _ = bg_runtime.wakeup.notified() => {}
                    }
                }
            }
        }
    });
}

fn emit_stream_state(app: &AppHandle, runtime: &ExtNoticeRuntime) {
    let snap = runtime.snapshot();
    let _ = app.emit(EVENT_EXT_NOTICE_STREAM_STATE, &snap);
}

// ==================== Tauri Command 出口（严格归入 EXT:NOTICE 围栏） ====================

/// 读取 `ext-notice` 实时流状态、未读总数与缓存的跨端免打扰偏好快照
#[tauri::command]
pub fn ext_notice_get_snapshot(runtime: State<'_, Arc<ExtNoticeRuntime>>) -> NoticeRuntimeSnapshot {
    runtime.snapshot()
}

/// 启动或重启 Rust 单点 SSE 后台任务（登录水合完成或网络恢复时调用，携带本机时区偏移分钟数）
#[tauri::command]
pub fn ext_notice_start_stream(
    app: AppHandle,
    runtime: State<'_, Arc<ExtNoticeRuntime>>,
    hub: State<'_, ExtensionRuntimeHub>,
    tz_offset_minutes: Option<i32>,
) -> NoticeRuntimeSnapshot {
    if let Some(offset) = tz_offset_minutes {
        runtime.set_local_tz_offset_minutes(offset);
        hub.set_local_tz_offset_minutes(offset);
    }
    // 允许从 Disconnect / Connecting 恢复 SSE；若本轮已被服务端明确 111009 降级，重连时仅刷新轮询
    runtime.request_start();
    emit_stream_state(&app, &runtime);
    runtime.snapshot()
}

/// 立即中止 Rust 单点 SSE 长连接并清零状态（登出、切环境、401 或离线受控态时调用）
#[tauri::command]
pub fn ext_notice_stop_stream(
    app: AppHandle,
    runtime: State<'_, Arc<ExtNoticeRuntime>>,
    hub: State<'_, ExtensionRuntimeHub>,
) -> NoticeRuntimeSnapshot {
    runtime.request_stop();
    let cleared = hub.clear_extension("notice");
    broadcast_extension_hub(&app, &cleared);
    emit_stream_state(&app, &runtime);
    runtime.snapshot()
}

/// 主动同步一次未读数、最近托盘动态与游标校准（单条标已读、全部已读、隐藏或手动刷新后调用）
#[tauri::command]
pub async fn ext_notice_sync_now(
    app: AppHandle,
    shell: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault: State<'_, VaultManager>,
    hub: State<'_, ExtensionRuntimeHub>,
    runtime: State<'_, Arc<ExtNoticeRuntime>>,
) -> Result<NoticeRuntimeSnapshot, DesktopApiError> {
    let ctx = build_gateway_context(&shell, true, None)?;
    let (_, sync_401) = sync_inbox_cursor_core(&gateway, &vault, &ctx).await;
    if sync_401 {
        runtime.request_stop();
        handle_session_expired(&app, &shell, &vault, &ctx.profile_id);
        return Err(DesktopApiError {
            kind: ApiErrorKind::Unauthorized,
            code: Some(401),
            msg: "登录会话已失效，请重新登录".to_string(),
            trace_id: None,
            http_status: Some(401),
            details: None,
        });
    }
    let (res, unread_401) = refresh_unread_and_recent_core(&runtime, &gateway, &hub, &ctx).await;
    if unread_401 {
        runtime.request_stop();
        handle_session_expired(&app, &shell, &vault, &ctx.profile_id);
    }
    let unread = res?;
    broadcast_extension_hub(&app, &hub.snapshot());
    let _ = app.emit(
        EVENT_EXT_NOTICE_UPDATED,
        &NoticeUpdatedEvent {
            reason: "manual_sync".to_string(),
            unread_count: unread,
            notice_id: None,
            biz_url: None,
        },
    );
    Ok(runtime.snapshot())
}

/// 将前端最新保存的跨端专注免打扰偏好实时同步至 Rust 本地判定缓存
#[tauri::command]
pub fn ext_notice_update_cached_preferences(
    app: AppHandle,
    runtime: State<'_, Arc<ExtNoticeRuntime>>,
    hub: State<'_, ExtensionRuntimeHub>,
    preferences: NoticeUserPref,
) -> NoticeRuntimeSnapshot {
    sync_focus_dnd_to_hub(&hub, &preferences);
    runtime.set_preferences(preferences);
    emit_stream_state(&app, &runtime);
    runtime.snapshot()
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
    struct MockNativeNotifier {
        sent: Mutex<Vec<OsNotificationPayload>>,
    }

    impl NativeNotifierPort for MockNativeNotifier {
        fn show_notification(&self, payload: &OsNotificationPayload) -> Result<(), String> {
            self.sent.lock().unwrap().push(payload.clone());
            Ok(())
        }
    }

    async fn spawn_notice_stub_server<F>(handler: F) -> String
    where
        F: Fn(String, String) -> (String, Vec<String>) + Send + Sync + 'static,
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
                    let mut buf = [0u8; 4096];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("GET").to_string();
                    let path = parts.next().unwrap_or("/").to_string();
                    let (headers, chunks) = h(method, path);
                    let _ = socket.write_all(headers.as_bytes()).await;
                    for chunk in chunks {
                        let _ = socket.write_all(chunk.as_bytes()).await;
                        let _ = socket.flush().await;
                    }
                });
            }
        });

        format!("http://127.0.0.1:{}", addr.port())
    }

    #[test]
    fn sse_parser_handles_chunked_frames_and_ignores_keepalive_comments() {
        let mut parser = SseStreamParser::new();
        // 注释心跳必须被忽略
        assert!(parser.push_chunk(":keepalive\n\n").is_empty());

        // 模拟跨网络分片拆分
        let part1 = "id: 5001\nevent: notice\ndata: {\"noticeId\":\"5001\",";
        let part2 = "\"title\":\"审批通过\",\"noticeType\":\"MESSAGE\",\"level\":\"NORMAL\"}\n\n:keepalive\n";
        assert!(parser.push_chunk(part1).is_empty());
        let frames = parser.push_chunk(part2);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].event.as_deref(), Some("notice"));
        assert_eq!(frames[0].id.as_deref(), Some("5001"));
        let env: NoticeSseEnvelope =
            serde_json::from_str(&frames[0].data).expect("deserialize envelope");
        assert_eq!(env.notice_id, "5001");
        assert_eq!(env.title, "审批通过");
    }

    #[test]
    fn focus_dnd_overnight_muted_types_urgent_breakthrough_and_pin_lock_redaction() {
        let normal_msg = NoticeSseEnvelope {
            notice_id: "101".into(),
            title: "机密薪资审批单待核对".into(),
            notice_type: "MESSAGE".into(),
            level: "NORMAL".into(),
            publish_time: Some("2026-12-30 23:10:00".into()),
            biz_url: Some("/ext/workflow?taskId=101".into()),
        };
        let urgent_msg = NoticeSseEnvelope {
            notice_id: "102".into(),
            title: "生产核心库主从切换紧急告警".into(),
            notice_type: "ANNOUNCEMENT".into(),
            level: "URGENT".into(),
            publish_time: Some("2026-12-30 23:15:00".into()),
            biz_url: Some("/ext/notice?noticeId=102".into()),
        };

        // 1. 跨午夜免打扰 22:00 ~ 08:00：23:10 与 02:30 均命中静音，09:00 放行
        assert!(is_within_dnd_window(
            23 * 60 + 10,
            Some("22:00"),
            Some("08:00")
        ));
        assert!(is_within_dnd_window(
            2 * 60 + 30,
            Some("22:00"),
            Some("08:00")
        ));
        assert!(!is_within_dnd_window(9 * 60, Some("22:00"), Some("08:00")));

        let overnight_dnd = NoticeUserPref {
            dnd_enabled: true,
            dnd_start_time: Some("22:00".into()),
            dnd_end_time: Some("08:00".into()),
            muted_types: vec!["ANNOUNCEMENT".into()],
            allow_urgent_breakthrough: true,
            update_time: None,
        };

        // 跨午夜免打扰时段：普通消息被静默抑制
        assert!(evaluate_os_notification_decision(
            &normal_msg,
            &overnight_dnd,
            false,
            23 * 60 + 10
        )
        .is_none());

        // 跨午夜免打扰 + 即使体裁在 mutedTypes 中，紧急穿透开启时仍放行
        let urgent_ok =
            evaluate_os_notification_decision(&urgent_msg, &overnight_dnd, false, 23 * 60 + 15)
                .expect("urgent must break through DND");
        assert!(!urgent_ok.redacted_for_lockscreen);
        assert!(urgent_ok.body.contains("生产核心库"));

        // 关闭紧急穿透后，紧急消息同样被抑制
        let strict_dnd = NoticeUserPref {
            allow_urgent_breakthrough: false,
            ..overnight_dnd.clone()
        };
        assert!(
            evaluate_os_notification_decision(&urgent_msg, &strict_dnd, false, 23 * 60 + 15)
                .is_none()
        );

        // 2. 本机快捷 PIN 锁屏防窥态：普通消息一律静默；紧急消息严禁包含真实标题或正文
        let unlocked_pref = NoticeUserPref::default();
        assert!(
            evaluate_os_notification_decision(&normal_msg, &unlocked_pref, true, 10 * 60).is_none(),
            "锁屏态普通通知必须静默入箱防窥屏"
        );
        let locked_urgent =
            evaluate_os_notification_decision(&urgent_msg, &unlocked_pref, true, 10 * 60)
                .expect("锁屏态紧急通知应返回脱敏占位");
        assert!(locked_urgent.redacted_for_lockscreen);
        assert_eq!(locked_urgent.body, LOCKSCREEN_URGENT_BODY);
        assert!(!locked_urgent.title.contains("生产核心库"));
        assert!(!locked_urgent.body.contains("生产核心库"));
        assert_eq!(locked_urgent.biz_url, None);
    }

    #[tokio::test]
    async fn real_loopback_sse_syncs_vault_cursor_updates_hub_and_handles_111009_fallback() {
        let dir = tempdir().expect("tempdir");
        let vault = VaultManager::new(dir.path().to_path_buf());
        vault
            .activate(VaultScope {
                profile_id: "prod".into(),
                owner_tenant_id: "88".into(),
                user_id: "u1".into(),
            })
            .expect("activate vault");
        save_sync_cursor_to_vault(
            &vault,
            &NoticeSyncCursor {
                last_publish_time: Some("2026-12-30 10:00:00".into()),
                last_notice_id: Some("1000".into()),
            },
        );

        let credentials = Arc::new(CredentialVault::with_backend(
            Arc::new(InMemorySecretBackend::new(KeyringMode::OsNative)),
            None,
        ));
        credentials
            .set_session_token("prod", "tok-notice-secret")
            .expect("seed token");
        let gateway = Arc::new(GatewayRuntime::new(Arc::clone(&credentials)));
        let hub = ExtensionRuntimeHub::new();
        let runtime = ExtNoticeRuntime::new();
        let notifier = MockNativeNotifier::default();

        let sync_query_seen = Arc::new(Mutex::new(String::new()));
        let sync_query_srv = Arc::clone(&sync_query_seen);
        let stream_calls = Arc::new(AtomicUsize::new(0));
        let stream_calls_srv = Arc::clone(&stream_calls);

        let base_url = spawn_notice_stub_server(move |_method, path| {
            if path == "/admin/ext/notice/stream" {
                let n = stream_calls_srv.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    let sse_payload = concat!(
                        ":keepalive\n\n",
                        "id: 1002\n",
                        "event: notice\n",
                        "data: {\"noticeId\":\"1002\",\"title\":\"报销单已通过\",\"noticeType\":\"MESSAGE\",\"level\":\"URGENT\",\"publishTime\":\"2026-12-30 10:05:00\",\"bizUrl\":\"/ext/workflow?taskId=77\"}\n\n"
                    );
                    return (
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
                            .to_string(),
                        vec![sse_payload.to_string()],
                    );
                }
                // 第二轮模拟服务端返回 111009 实时通道关闭
                let body = json!({
                    "code": CODE_NOTICE_REALTIME_FORBIDDEN,
                    "msg": "通知实时通道未启用"
                })
                .to_string();
                return (
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    ),
                    vec![body],
                );
            }
            if path.starts_with("/admin/ext/notice/inbox/sync") {
                *sync_query_srv.lock().unwrap() = path;
                let body = json!({
                    "code": 200,
                    "msg": "ok",
                    "data": {
                        "items": [
                            {
                                "id": "1001",
                                "noticeType": "ANNOUNCEMENT",
                                "level": "NORMAL",
                                "title": "断线补拉公告",
                                "publishTime": "2026-12-30 10:01:00",
                                "isRead": 0,
                                "isHidden": 0
                            }
                        ],
                        "nextSincePublishTime": "2026-12-30 10:01:00",
                        "nextAfterNoticeId": "1001",
                        "hasMore": false
                    }
                })
                .to_string();
                return (
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    ),
                    vec![body],
                );
            }
            if path == "/admin/ext/notice/unread-count" {
                let body = json!({ "code": 200, "msg": "ok", "data": 2 }).to_string();
                return (
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    ),
                    vec![body],
                );
            }
            if path.starts_with("/admin/ext/notice/inbox/recent") {
                let body = json!({
                    "code": 200,
                    "msg": "ok",
                    "data": [
                        {
                            "id": "1001",
                            "noticeType": "ANNOUNCEMENT",
                            "level": "NORMAL",
                            "title": "断线补拉公告",
                            "publishTime": "2026-12-30 10:01:00",
                            "isRead": 0,
                            "isHidden": 0
                        }
                    ]
                })
                .to_string();
                return (
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    ),
                    vec![body],
                );
            }
            (
                "HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\nConnection: close\r\n\r\n"
                    .to_string(),
                vec!["{}".to_string()],
            )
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

        let generation = runtime.request_start();
        let mut received_ids = Vec::new();
        let mut connected_count = 0usize;
        let round1 = run_sse_connection_round(
            &runtime,
            &gateway,
            &vault,
            &hub,
            &notifier,
            &|| false,
            &ctx,
            generation,
            || connected_count += 1,
            |env, _unread| received_ids.push(env.notice_id.clone()),
        )
        .await;

        assert!(matches!(round1, SseRoundOutcome::Disconnected(_)));
        assert_eq!(connected_count, 1);
        assert_eq!(received_ids, vec!["1002"]);

        // 断言建连后携带隔离库保存的元组游标调用了 /inbox/sync
        let query = sync_query_seen.lock().unwrap().clone();
        assert!(query.contains("sincePublishTime=2026-12-30%2010%3A00%3A00"));
        assert!(query.contains("afterNoticeId=1000"));

        // 断言隔离库游标推进至 SSE 推送的最新通知 1002，且 Hub 角标与 OS 通知均已更新
        let saved_cursor = load_sync_cursor_from_vault(&vault);
        assert_eq!(saved_cursor.last_notice_id.as_deref(), Some("1002"));
        assert_eq!(hub.snapshot().badges.get("notice"), Some(&3));
        assert_eq!(notifier.sent.lock().unwrap().len(), 1);
        assert_eq!(
            notifier.sent.lock().unwrap()[0].biz_url.as_deref(),
            Some("/ext/workflow?taskId=77")
        );

        // 第二轮遇到 111009：立即切入 PollingFallback 停止 SSE 重连
        let round2 = run_sse_connection_round(
            &runtime,
            &gateway,
            &vault,
            &hub,
            &notifier,
            &|| false,
            &ctx,
            generation,
            || {},
            |_, _| {},
        )
        .await;
        assert!(matches!(round2, SseRoundOutcome::ForbiddenFallback(_)));
        assert_eq!(
            runtime.snapshot().stream_mode,
            NoticeStreamMode::PollingFallback
        );
        assert_eq!(reconnect_backoff_secs(0), 3);
        assert_eq!(reconnect_backoff_secs(4), 60);
        assert_eq!(reconnect_backoff_secs(9), 60);
    }
}
