//! Rust 进程级跨窗口扩展状态中心（`ExtensionRuntimeHub`）。
//!
//! 架构不变量：
//! - 多 WebView 窗口（`main`、`tray-popover`、`spotlight`）各自拥有独立 JS 内存堆，
//!   各扩展的未读角标计数与托盘最近动态摘要统一以本模块为单一真源；
//! - 变更时通过 `solid://ext-badges-changed` 广播至所有存活窗口，并同步刷新系统托盘 Tooltip；
//! - 登出、切环境或 `401` 清态时调用 `clear_all()` 一次性归零，防止跨账号角标残留。
//!
//! @author Ateng
//! @since 2026-12-30

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use super::brand::{APP_DISPLAY_NAME, EVENT_EXT_BADGES_CHANGED, TRAY_ICON_ID};

/// 托盘贴靠弹层展示的轻量扩展动态条目（严禁包含敏感凭据或大正文）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionTrayFeedItem {
    pub id: String,
    pub extension_id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub badge: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub biz_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<i64>,
}

/// 暴露给所有存活窗口的跨窗口扩展角标与托盘摘要不可变快照
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionHubSnapshot {
    #[serde(default)]
    pub badges: BTreeMap<String, u32>,
    #[serde(default)]
    pub tray_feeds: BTreeMap<String, Vec<ExtensionTrayFeedItem>>,
    pub updated_at: i64,
}

impl ExtensionHubSnapshot {
    /// 统计全部已登记扩展角标聚合总数
    pub fn total_badge_count(&self) -> u32 {
        self.badges
            .values()
            .fold(0u32, |acc, &v| acc.saturating_add(v))
    }

    /// 构造系统托盘 Tooltip 文案（无待处理项时保持纯净产品名）
    pub fn format_tray_tooltip(&self, base_title: &str) -> String {
        let total = self.total_badge_count();
        if total == 0 {
            base_title.to_string()
        } else if total > 99 {
            format!("{base_title} · 99+ 项待处理")
        } else {
            format!("{base_title} · {total} 项待处理")
        }
    }
}

/// 跨扩展共享的专注免打扰（Focus DND）只读策略快照（由 `ext-notice` 写入，供 `ext-workspace` 等扩展零横向耦合读取）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FocusDndPolicy {
    #[serde(default)]
    pub dnd_enabled: bool,
    #[serde(default)]
    pub dnd_start_time: Option<String>,
    #[serde(default)]
    pub dnd_end_time: Option<String>,
    #[serde(default)]
    pub muted_types: Vec<String>,
    #[serde(default = "default_allow_urgent_breakthrough")]
    pub allow_urgent_breakthrough: bool,
    #[serde(default)]
    pub local_tz_offset_minutes: Option<i32>,
}

fn default_allow_urgent_breakthrough() -> bool {
    true
}

impl Default for FocusDndPolicy {
    fn default() -> Self {
        Self {
            dnd_enabled: false,
            dnd_start_time: None,
            dnd_end_time: None,
            muted_types: Vec::new(),
            allow_urgent_breakthrough: true,
            local_tz_offset_minutes: None,
        }
    }
}

impl FocusDndPolicy {
    /// 读取当前策略对应的有效本地时区偏移（分钟；默认东八区 +480）
    pub fn effective_tz_offset_minutes(&self) -> i32 {
        self.local_tz_offset_minutes.unwrap_or(8 * 60)
    }

    /// 计算当前本机墙钟的当日分钟数 `[0, 1439]`
    pub fn current_local_minutes(&self) -> u16 {
        let offset_secs = i64::from(self.effective_tz_offset_minutes()) * 60;
        let local_secs = (unix_epoch_secs() + offset_secs).rem_euclid(86_400);
        (local_secs / 60) as u16
    }

    /// 判断给定本地当日分钟数与类别是否应被专注免打扰静默抑制
    pub fn is_silenced_at(
        &self,
        local_now_minutes: u16,
        category: Option<&str>,
        is_urgent: bool,
    ) -> bool {
        let in_dnd_window = self.dnd_enabled
            && is_within_dnd_window(
                local_now_minutes,
                self.dnd_start_time.as_deref(),
                self.dnd_end_time.as_deref(),
            );
        let is_type_muted = category
            .map(str::trim)
            .filter(|c| !c.is_empty())
            .is_some_and(|cat| {
                self.muted_types
                    .iter()
                    .any(|m| m.trim().eq_ignore_ascii_case(cat))
            });
        (in_dnd_window || is_type_muted) && !(is_urgent && self.allow_urgent_breakthrough)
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
        now_minutes >= start && now_minutes < end
    } else {
        now_minutes >= start || now_minutes < end
    }
}

/// Core 层统一 OS 通知派发请求（供可选扩展通过 Hub 零横向耦合触发系统气泡提醒）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoreOsNotificationRequest {
    pub id_key: String,
    pub title: String,
    pub body: String,
    pub biz_url: Option<String>,
    pub redacted_for_lockscreen: bool,
}

/// Core 层可选 OS 通知派发薄端口（由持有通知插件的扩展在 `.setup()` 注册，被裁剪时静默回退）
pub trait CoreOsNotifierPort: Send + Sync {
    fn dispatch_notification(&self, request: &CoreOsNotificationRequest) -> Result<(), String>;
}

#[derive(Default)]
struct ExtensionHubInner {
    badges: BTreeMap<String, u32>,
    tray_feeds: BTreeMap<String, Vec<ExtensionTrayFeedItem>>,
    focus_dnd: FocusDndPolicy,
    os_notifier: Option<Arc<dyn CoreOsNotifierPort>>,
    updated_at: i64,
}

/// 托管于 `tauri::Manager::manage` 的进程级跨窗口扩展状态中心
pub struct ExtensionRuntimeHub {
    inner: Mutex<ExtensionHubInner>,
}

impl Default for ExtensionRuntimeHub {
    fn default() -> Self {
        Self::new()
    }
}

impl ExtensionRuntimeHub {
    /// 创建空的扩展状态中心
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(ExtensionHubInner::default()),
        }
    }

    /// 读取当前跨窗口扩展角标与托盘摘要快照
    pub fn snapshot(&self) -> ExtensionHubSnapshot {
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        ExtensionHubSnapshot {
            badges: guard.badges.clone(),
            tray_feeds: guard.tray_feeds.clone(),
            updated_at: guard.updated_at,
        }
    }

    /// 更新指定扩展（或子键如 `notice` / `workflow` / `file` / `task-center`）角标计数
    pub fn set_badge(&self, key: &str, count: u32) -> ExtensionHubSnapshot {
        let clean = key.trim();
        if clean.is_empty() {
            return self.snapshot();
        }
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if count == 0 {
            guard.badges.remove(clean);
        } else {
            guard.badges.insert(clean.to_string(), count);
        }
        guard.updated_at = unix_epoch_secs();
        ExtensionHubSnapshot {
            badges: guard.badges.clone(),
            tray_feeds: guard.tray_feeds.clone(),
            updated_at: guard.updated_at,
        }
    }

    /// 更新指定扩展贡献的系统托盘最近动态摘要列表（单扩展上限保留 8 条防浮窗撑爆）
    pub fn set_tray_feed(
        &self,
        extension_id: &str,
        mut items: Vec<ExtensionTrayFeedItem>,
    ) -> ExtensionHubSnapshot {
        let clean = extension_id.trim();
        if clean.is_empty() {
            return self.snapshot();
        }
        items.truncate(8);
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if items.is_empty() {
            guard.tray_feeds.remove(clean);
        } else {
            guard.tray_feeds.insert(clean.to_string(), items);
        }
        guard.updated_at = unix_epoch_secs();
        ExtensionHubSnapshot {
            badges: guard.badges.clone(),
            tray_feeds: guard.tray_feeds.clone(),
            updated_at: guard.updated_at,
        }
    }

    /// 清理指定扩展的角标计数与托盘摘要
    pub fn clear_extension(&self, extension_id: &str) -> ExtensionHubSnapshot {
        let clean = extension_id.trim();
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.badges.remove(clean);
        guard.tray_feeds.remove(clean);
        guard.updated_at = unix_epoch_secs();
        ExtensionHubSnapshot {
            badges: guard.badges.clone(),
            tray_feeds: guard.tray_feeds.clone(),
            updated_at: guard.updated_at,
        }
    }

    /// 登出、切环境或 `401` 清态时一次性清空全部扩展角标、托盘摘要与账号级免打扰缓存
    pub fn clear_all(&self) -> ExtensionHubSnapshot {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.badges.clear();
        guard.tray_feeds.clear();
        let tz = guard.focus_dnd.local_tz_offset_minutes;
        guard.focus_dnd = FocusDndPolicy {
            local_tz_offset_minutes: tz,
            ..FocusDndPolicy::default()
        };
        guard.updated_at = unix_epoch_secs();
        ExtensionHubSnapshot {
            badges: guard.badges.clone(),
            tray_feeds: guard.tray_feeds.clone(),
            updated_at: guard.updated_at,
        }
    }

    /// 更新跨扩展共享的专注免打扰策略快照（保留已记录的本地时区偏移）
    pub fn set_focus_dnd(&self, mut policy: FocusDndPolicy) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if policy.local_tz_offset_minutes.is_none() {
            policy.local_tz_offset_minutes = guard.focus_dnd.local_tz_offset_minutes;
        }
        guard.focus_dnd = policy;
    }

    /// 更新本机墙钟时区偏移分钟数（如东八区 `+480`）
    pub fn set_local_tz_offset_minutes(&self, offset_minutes: i32) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.focus_dnd.local_tz_offset_minutes = Some(offset_minutes);
    }

    /// 读取当前跨扩展共享的专注免打扰策略快照
    pub fn focus_dnd(&self) -> FocusDndPolicy {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .focus_dnd
            .clone()
    }

    /// 注册应用级 OS 通知派发器（由持有系统通知插件的扩展在 `.setup()` 注册）
    pub fn register_os_notifier(&self, notifier: Arc<dyn CoreOsNotifierPort>) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.os_notifier = Some(notifier);
    }

    /// 经已注册的 OS 通知派发器发送系统气泡；若当前包未装配系统通知插件则返回 `Ok(false)` 供调用方优雅回退
    pub fn dispatch_os_notification(
        &self,
        request: &CoreOsNotificationRequest,
    ) -> Result<bool, String> {
        let notifier = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .os_notifier
            .clone();
        match notifier {
            Some(port) => {
                port.dispatch_notification(request)?;
                Ok(true)
            }
            None => Ok(false),
        }
    }
}

/// 将最新扩展状态中心快照广播至所有存活窗口，并同步刷新操作系统托盘 Tooltip
pub fn broadcast_extension_hub(app: &AppHandle, snapshot: &ExtensionHubSnapshot) {
    let _ = app.emit(EVENT_EXT_BADGES_CHANGED, snapshot);
    if let Some(tray) = app.tray_by_id(TRAY_ICON_ID) {
        let tooltip = snapshot.format_tray_tooltip(APP_DISPLAY_NAME);
        let _ = tray.set_tooltip(Some(tooltip));
    }
}

fn unix_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hub_tracks_badges_tray_feeds_tooltip_and_clears_cleanly() {
        let hub = ExtensionRuntimeHub::new();
        assert_eq!(hub.snapshot().total_badge_count(), 0);
        assert_eq!(
            hub.snapshot().format_tray_tooltip(APP_DISPLAY_NAME),
            APP_DISPLAY_NAME
        );

        let snap = hub.set_badge("notice", 3);
        assert_eq!(snap.badges.get("notice"), Some(&3));
        assert_eq!(
            snap.format_tray_tooltip(APP_DISPLAY_NAME),
            format!("{APP_DISPLAY_NAME} · 3 项待处理")
        );

        let snap = hub.set_badge("workflow", 105);
        assert_eq!(snap.total_badge_count(), 108);
        assert_eq!(
            snap.format_tray_tooltip(APP_DISPLAY_NAME),
            format!("{APP_DISPLAY_NAME} · 99+ 项待处理")
        );

        // 超过 8 条动态摘要自动截断保护托盘弹层高度
        let feeds = (0..12)
            .map(|idx| ExtensionTrayFeedItem {
                id: format!("n-{idx}"),
                extension_id: "notice".into(),
                title: format!("通知 {idx}"),
                subtitle: Some("系统站内信".into()),
                badge: Some("未读".into()),
                biz_url: Some(format!("/ext/notice?id={idx}")),
                timestamp: Some(1_700_000_000 + idx),
            })
            .collect();
        let snap = hub.set_tray_feed("notice", feeds);
        assert_eq!(snap.tray_feeds.get("notice").map(Vec::len), Some(8));

        // 置零自动移除键；单扩展清理不影响其他扩展
        let snap = hub.set_badge("notice", 0);
        assert!(!snap.badges.contains_key("notice"));
        assert_eq!(snap.badges.get("workflow"), Some(&105));

        let snap = hub.clear_extension("notice");
        assert!(!snap.tray_feeds.contains_key("notice"));
        assert_eq!(snap.badges.get("workflow"), Some(&105));

        // 登出或切环境全量清空
        let cleared = hub.clear_all();
        assert!(cleared.badges.is_empty());
        assert!(cleared.tray_feeds.is_empty());
        assert_eq!(cleared.total_badge_count(), 0);
    }
}
