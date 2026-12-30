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
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use super::brand::{EVENT_EXT_BADGES_CHANGED, TRAY_ICON_ID};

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

#[derive(Debug, Default)]
struct ExtensionHubInner {
    badges: BTreeMap<String, u32>,
    tray_feeds: BTreeMap<String, Vec<ExtensionTrayFeedItem>>,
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

    /// 登出、切环境或 `401` 清态时一次性清空全部扩展角标与托盘摘要
    pub fn clear_all(&self) -> ExtensionHubSnapshot {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.badges.clear();
        guard.tray_feeds.clear();
        guard.updated_at = unix_epoch_secs();
        ExtensionHubSnapshot {
            badges: guard.badges.clone(),
            tray_feeds: guard.tray_feeds.clone(),
            updated_at: guard.updated_at,
        }
    }
}

/// 将最新扩展状态中心快照广播至所有存活窗口，并同步刷新操作系统托盘 Tooltip
pub fn broadcast_extension_hub(app: &AppHandle, snapshot: &ExtensionHubSnapshot) {
    let _ = app.emit(EVENT_EXT_BADGES_CHANGED, snapshot);
    if let Some(tray) = app.tray_by_id(TRAY_ICON_ID) {
        let tooltip = snapshot.format_tray_tooltip("Ateng Solid Desktop");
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
            hub.snapshot().format_tray_tooltip("Ateng Solid Desktop"),
            "Ateng Solid Desktop"
        );

        let snap = hub.set_badge("notice", 3);
        assert_eq!(snap.badges.get("notice"), Some(&3));
        assert_eq!(
            snap.format_tray_tooltip("Ateng Solid Desktop"),
            "Ateng Solid Desktop · 3 项待处理"
        );

        let snap = hub.set_badge("workflow", 105);
        assert_eq!(snap.total_badge_count(), 108);
        assert_eq!(
            snap.format_tray_tooltip("Ateng Solid Desktop"),
            "Ateng Solid Desktop · 99+ 项待处理"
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
