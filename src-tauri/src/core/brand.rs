//! Rust 侧单源品牌与工程标识常量。
//! 与前端 `src/core/config/brand.ts` 及 `tauri.conf.json` 四域标识保持完全对称。
//!
//! @author Ateng
//! @since 2026-12-30

/// 应用简短品牌名（用于辅助窗口与打印任务默认标题）
pub const APP_SHORT_NAME: &str = "Ateng Solid";

/// 应用完整展示名称（用于系统托盘、权限提示与导出文件头）
pub const APP_DISPLAY_NAME: &str = "Ateng Solid Desktop";

/// 本地非敏感存储与导出文件前缀（与前端 `BRAND_CONFIG.storagePrefix` 保持对称）
pub const APP_STORAGE_PREFIX: &str = "solid-desktop";

/// Rust HTTP 网关 User-Agent 产品名（版本号自动绑定 `Cargo.toml` 包版本）
pub const APP_USER_AGENT_PRODUCT: &str = "AtengSolidDesktop";

/// Tauri Reverse-DNS 唯一应用标识（同时作为 OS Keyring Service 绑定名）
pub const APP_IDENTIFIER: &str = "io.github.atengk.solid.desktop";

/// 本地非敏感偏好存储文件名（落于应用数据目录，严禁写入令牌或敏感凭据）
pub const PREFERENCES_STORE_FILE: &str = "solid-desktop-preferences.json";

/// 自定义深度链接协议头（不含 `://`）
pub const URL_SCHEME: &str = "solid-desktop";

/// 主工作台窗口标签
pub const MAIN_WINDOW_LABEL: &str = "main";

/// 预热全局命令面板浮窗标签
pub const SPOTLIGHT_WINDOW_LABEL: &str = "spotlight";

/// 预热系统托盘贴靠弹层标签
pub const TRAY_POPOVER_WINDOW_LABEL: &str = "tray-popover";

/// 全局截屏选区标注覆盖窗标签（按需创建、用毕销毁）
pub const CAPTURE_OVERLAY_LABEL: &str = "capture-overlay";

/// 系统托盘图标唯一标识
pub const TRAY_ICON_ID: &str = "solid-desktop-tray";

/// 辅助浮窗白名单：显式排除 `tauri-plugin-window-state` 几何持久化，防副窗闪位
pub const AUXILIARY_WINDOW_DENYLIST: &[&str] = &["spotlight", "tray-popover", "capture-overlay"];

/// Rust 状态真源变更广播事件名
pub const EVENT_STATE_CHANGED: &str = "solid://state-changed";

/// 系统深度链接唤起转发事件名
pub const EVENT_DEEP_LINK: &str = "solid://deep-link";

/// 401 单飞会话失效全局广播事件名
pub const EVENT_SESSION_EXPIRED: &str = "solid://session-expired";

/// 本地剪贴板历史新增或变更广播事件名（仅本机内部分发，零上云）
pub const EVENT_CLIPBOARD_CHANGED: &str = "solid://clipboard-changed";

/// 跨窗口/托盘/热键主窗路由跳转广播事件名
pub const EVENT_NAVIGATE: &str = "solid://navigate";

/// 跨窗口扩展角标计数与托盘轻量摘要广播事件名（Rust `ExtensionRuntimeHub` 单一真源）
pub const EVENT_EXT_BADGES_CHANGED: &str = "solid://ext-badges-changed";

/// 唤起主工作台右侧统一「传输与任务抽屉」并聚焦目标页签广播事件名
pub const EVENT_DRAWER_OPEN: &str = "solid://drawer-open";

/// `ext-desktop` 终端信任拦截状态（`129009` 吊销 / `129010` 已完成远程擦除 / `129011` 已擦除）广播事件名
pub const EVENT_EXT_DESKTOP_SECURITY_NOTICE: &str = "solid://ext-desktop-security-notice";

/// `ext-desktop` 更新策略快照变更广播事件名（冷启动 `/policy` 与在线心跳共享）
pub const EVENT_EXT_DESKTOP_UPDATE_POLICY: &str = "solid://ext-desktop-update-policy";

/// `ext-desktop` 签名自更新下载与安装进度广播事件名
pub const EVENT_EXT_DESKTOP_UPDATE_PROGRESS: &str = "solid://ext-desktop-update-progress";

/// `ext-notice` 实时通知送达、游标补拉或连接态变更广播事件名
pub const EVENT_EXT_NOTICE_UPDATED: &str = "solid://ext-notice-updated";

/// `ext-notice` 实时通道状态变更（`connecting`/`connected`/`polling_fallback`/`disconnected`）广播事件名
pub const EVENT_EXT_NOTICE_STREAM_STATE: &str = "solid://ext-notice-stream-state";

/// `ext-workspace` 本地隔离库双向同步完成或冲突状态变更广播事件名
pub const EVENT_EXT_WORKSPACE_SYNCED: &str = "solid://ext-workspace-synced";

/// `ext-workspace` Rust 60s 待办到期提醒广播事件名（供前端同步展示或无原生通知插件时兜底轻提示）
pub const EVENT_EXT_WORKSPACE_DUE_REMINDER: &str = "solid://ext-workspace-due-reminder";

/// `ext-file` 本地上传队列任务进度与状态变更广播事件名
pub const EVENT_EXT_FILE_UPLOAD_UPDATED: &str = "solid://ext-file-upload-updated";

/// `ext-file` 截屏标注一键快传并复制外链完成广播事件名（用于主窗轻提示带快捷跳转）
pub const EVENT_EXT_FILE_CAPTURE_SHARED: &str = "solid://ext-file-capture-shared";
