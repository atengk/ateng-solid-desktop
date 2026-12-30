//! Rust 桌面壳单一状态真源（外观、双语、关闭行为、PIN 锁屏、设备指纹、连接配置与在线/离线认证态）。
//! 所有前端窗口均作为本状态的只读镜像，经 `solid://state-changed` 事件保持实时同步。
//!
//! @author Ateng
//! @since 2026-12-30

use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::brand::URL_SCHEME;
use super::profile::{AdminProfileSnapshot, ConnectionProfile, ProfileRegistryData};
use super::secrets::KeyringMode;

/// 外观主题三态模式（跟随系统 / 浅色 / 深色）
#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ThemeMode {
    #[default]
    System,
    Light,
    Dark,
}

/// 界面双语三态模式（跟随系统 / 简体中文 / 英文）
#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum LocaleMode {
    #[default]
    #[serde(rename = "system")]
    System,
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "en-US")]
    EnUs,
}

/// 主窗口点击关闭按钮的默认行为（Windows/macOS 默认最小化至托盘，Linux 默认直接退出防无图标孤儿进程）
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CloseBehavior {
    MinimizeToTray,
    Quit,
}

impl Default for CloseBehavior {
    fn default() -> Self {
        if cfg!(target_os = "linux") {
            Self::Quit
        } else {
            Self::MinimizeToTray
        }
    }
}

/// 桌面工作台认证生命周期状态
#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AuthStatus {
    /// 尚未配置任何后端连接环境（生产首启引导态）
    Unconfigured,
    /// 已选定连接环境但未登录或会话已失效
    #[default]
    Unauthenticated,
    /// 已完成在线鉴权并打开对应 `Scoped Local Vault`
    Authenticated,
    /// 冷启动网络不可达但本机持有会话令牌与非敏身份快照，进入离线受控工作态
    Offline,
}

/// 暴露给前端渲染层的全局状态快照（严格不含任何明文令牌或私钥）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShellSnapshot {
    pub theme_mode: ThemeMode,
    pub locale_mode: LocaleMode,
    pub close_behavior: CloseBehavior,
    pub platform: String,
    pub arch: String,
    pub app_version: String,
    pub url_scheme: String,
    pub device_id: String,
    pub keyring_mode: KeyringMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keyring_degraded_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_profile_id: Option<String>,
    pub auth_status: AuthStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_user: Option<AdminProfileSnapshot>,
    pub pin_enabled: bool,
    pub pin_locked: bool,
    pub idle_lock_minutes: u32,
    pub clipboard_paused: bool,
    pub is_debug_build: bool,
}

/// 启动初始化桌面壳状态真源的组合参数
pub struct ShellRuntimeInit {
    pub app_version: String,
    pub theme_mode: ThemeMode,
    pub locale_mode: LocaleMode,
    pub close_behavior: CloseBehavior,
    pub idle_lock_minutes: u32,
    pub device_id: String,
    pub profiles: ProfileRegistryData,
    pub keyring_mode: KeyringMode,
    pub keyring_degraded_reason: Option<String>,
}

#[derive(Debug, Clone)]
struct ShellInnerState {
    theme_mode: ThemeMode,
    locale_mode: LocaleMode,
    close_behavior: CloseBehavior,
    idle_lock_minutes: u32,
    device_id: String,
    profiles: ProfileRegistryData,
    auth_status: AuthStatus,
    current_user: Option<AdminProfileSnapshot>,
    pin_enabled: bool,
    pin_locked: bool,
    clipboard_paused: bool,
}

/// 托管于 `tauri::Manager::manage` 的进程级桌面壳状态真源
pub struct ShellRuntimeState {
    inner: Mutex<ShellInnerState>,
    app_version: String,
    keyring_mode: KeyringMode,
    keyring_degraded_reason: Option<String>,
}

impl ShellRuntimeState {
    /// 构建初始桌面壳状态真源
    pub fn new(init: ShellRuntimeInit) -> Self {
        let initial_auth = if init.profiles.active_profile().is_some() {
            AuthStatus::Unauthenticated
        } else {
            AuthStatus::Unconfigured
        };
        Self {
            inner: Mutex::new(ShellInnerState {
                theme_mode: init.theme_mode,
                locale_mode: init.locale_mode,
                close_behavior: init.close_behavior,
                idle_lock_minutes: init.idle_lock_minutes,
                device_id: init.device_id,
                profiles: init.profiles,
                auth_status: initial_auth,
                current_user: None,
                pin_enabled: false,
                pin_locked: false,
                clipboard_paused: false,
            }),
            app_version: init.app_version,
            keyring_mode: init.keyring_mode,
            keyring_degraded_reason: init.keyring_degraded_reason,
        }
    }

    /// 读取当前不可变快照
    pub fn snapshot(&self) -> ShellSnapshot {
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        ShellSnapshot {
            theme_mode: guard.theme_mode,
            locale_mode: guard.locale_mode,
            close_behavior: guard.close_behavior,
            platform: current_host_platform().to_string(),
            arch: std::env::consts::ARCH.to_string(),
            app_version: self.app_version.clone(),
            url_scheme: URL_SCHEME.to_string(),
            device_id: guard.device_id.clone(),
            keyring_mode: self.keyring_mode,
            keyring_degraded_reason: self.keyring_degraded_reason.clone(),
            active_profile_id: guard.profiles.active_profile_id.clone(),
            auth_status: guard.auth_status,
            current_user: guard.current_user.clone(),
            pin_enabled: guard.pin_enabled,
            pin_locked: guard.pin_locked,
            idle_lock_minutes: guard.idle_lock_minutes,
            clipboard_paused: guard.clipboard_paused,
            is_debug_build: cfg!(debug_assertions),
        }
    }

    /// 获取当前版本号
    pub fn app_version(&self) -> &str {
        &self.app_version
    }

    /// 读取当前终端持久指纹
    pub fn device_id(&self) -> String {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .device_id
            .clone()
    }

    /// 读取当前主窗口关闭按钮行为策略
    pub fn close_behavior(&self) -> CloseBehavior {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .close_behavior
    }

    /// 读取当前是否处于 PIN 锁屏遮蔽态（供剪贴板监控与全局热键判定）
    pub fn is_pin_locked(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .pin_locked
    }

    /// 读取当前剪贴板历史是否处于手动隐私暂停态
    pub fn is_clipboard_paused(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clipboard_paused
    }

    /// 判断后台低功耗剪贴板监控线程此刻是否允许采集入库（须已登录/离线受控、未锁屏且未开启隐私暂停）
    pub fn should_capture_clipboard(&self) -> bool {
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        matches!(
            guard.auth_status,
            AuthStatus::Authenticated | AuthStatus::Offline
        ) && !guard.pin_locked
            && !guard.clipboard_paused
    }

    /// 原子切换剪贴板隐私暂停状态并返回最新快照
    pub fn set_clipboard_paused(&self, paused: bool) -> ShellSnapshot {
        {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.clipboard_paused = paused;
        }
        self.snapshot()
    }

    /// 获取当前请求 `Accept-Language` 值
    pub fn accept_language(&self) -> &'static str {
        let mode = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .locale_mode;
        match mode {
            LocaleMode::EnUs => "en-US",
            LocaleMode::System | LocaleMode::ZhCn => "zh-CN",
        }
    }

    /// 原子更新外观主题模式并返回最新快照
    pub fn set_theme_mode(&self, theme_mode: ThemeMode) -> ShellSnapshot {
        {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.theme_mode = theme_mode;
        }
        self.snapshot()
    }

    /// 原子更新界面语言模式并返回最新快照
    pub fn set_locale_mode(&self, locale_mode: LocaleMode) -> ShellSnapshot {
        {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.locale_mode = locale_mode;
        }
        self.snapshot()
    }

    /// 原子更新主窗关闭行为并返回最新快照
    pub fn set_close_behavior(&self, close_behavior: CloseBehavior) -> ShellSnapshot {
        {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.close_behavior = close_behavior;
        }
        self.snapshot()
    }

    /// 原子更新闲置自动锁屏阈值（分钟，0 表示关闭）并返回最新快照
    pub fn set_idle_lock_minutes(&self, minutes: u32) -> ShellSnapshot {
        {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.idle_lock_minutes = minutes;
        }
        self.snapshot()
    }

    /// 原子更新 PIN 启用态与锁屏态并返回最新快照
    pub fn set_pin_state(&self, pin_enabled: bool, pin_locked: bool) -> ShellSnapshot {
        {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.pin_enabled = pin_enabled;
            guard.pin_locked = pin_enabled && pin_locked;
        }
        self.snapshot()
    }

    /// 更新终端指纹并返回最新快照
    pub fn set_device_id(&self, device_id: String) -> ShellSnapshot {
        {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.device_id = device_id;
        }
        self.snapshot()
    }

    /// 读取全部连接配置集合快照
    pub fn profiles_snapshot(&self) -> ProfileRegistryData {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .profiles
            .clone()
    }

    /// 读取当前激活连接配置快照
    pub fn active_profile(&self) -> Option<ConnectionProfile> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .profiles
            .active_profile()
            .cloned()
    }

    /// 读取当前登录身份快照
    pub fn current_user(&self) -> Option<AdminProfileSnapshot> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .current_user
            .clone()
    }

    /// 在锁保护下原子修改连接配置集合
    pub fn mutate_profiles<F, R>(&self, f: F) -> R
    where
        F: FnOnce(&mut ProfileRegistryData) -> R,
    {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let result = f(&mut guard.profiles);
        if guard.profiles.active_profile().is_none() {
            guard.auth_status = AuthStatus::Unconfigured;
            guard.current_user = None;
            guard.pin_enabled = false;
            guard.pin_locked = false;
        } else if guard.auth_status == AuthStatus::Unconfigured {
            guard.auth_status = AuthStatus::Unauthenticated;
        }
        result
    }

    /// 原子更新认证生命周期态与当前用户身份快照（登出/失活时同步复位锁屏态）
    pub fn set_auth_state(
        &self,
        auth_status: AuthStatus,
        current_user: Option<AdminProfileSnapshot>,
        pin_enabled: bool,
    ) -> ShellSnapshot {
        {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.auth_status = auth_status;
            guard.current_user = current_user;
            guard.pin_enabled = pin_enabled;
            if !pin_enabled
                || matches!(
                    auth_status,
                    AuthStatus::Unconfigured | AuthStatus::Unauthenticated
                )
            {
                guard.pin_locked = false;
            }
        }
        self.snapshot()
    }
}

/// 将当前编译目标平台标准化为前端桥接层约定的平台标识
pub fn current_host_platform() -> &'static str {
    match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "macos",
        "linux" => "linux",
        _ => "unknown",
    }
}

/// 从命令行参数中提取符合当前应用 `URL_SCHEME` 的深度链接 URI
pub fn extract_deep_link_from_args(args: &[String]) -> Option<String> {
    let expected_prefix = format!("{URL_SCHEME}://");
    let prefix_bytes = expected_prefix.as_bytes();
    args.iter()
        .find(|arg| {
            let bytes = arg.as_bytes();
            bytes.len() > prefix_bytes.len()
                && bytes[..prefix_bytes.len()].eq_ignore_ascii_case(prefix_bytes)
        })
        .cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_and_locale_serialize_to_contract_values() {
        assert_eq!(
            serde_json::to_string(&ThemeMode::System).expect("serialize system"),
            "\"system\""
        );
        assert_eq!(
            serde_json::to_string(&ThemeMode::Dark).expect("serialize dark"),
            "\"dark\""
        );
        assert_eq!(
            serde_json::to_string(&LocaleMode::ZhCn).expect("serialize zh-CN"),
            "\"zh-CN\""
        );
        assert_eq!(
            serde_json::to_string(&LocaleMode::EnUs).expect("serialize en-US"),
            "\"en-US\""
        );
    }

    #[test]
    fn shell_runtime_state_updates_snapshot_and_pin_state_atomically() {
        let state = ShellRuntimeState::new(ShellRuntimeInit {
            app_version: "0.1.0".into(),
            theme_mode: ThemeMode::System,
            locale_mode: LocaleMode::System,
            close_behavior: CloseBehavior::default(),
            idle_lock_minutes: 15,
            device_id: "dt-lnx-0123456789abcdef0123456789abcdef".into(),
            profiles: ProfileRegistryData::default(),
            keyring_mode: KeyringMode::OsNative,
            keyring_degraded_reason: None,
        });
        let initial = state.snapshot();
        assert_eq!(initial.theme_mode, ThemeMode::System);
        assert_eq!(initial.locale_mode, LocaleMode::System);
        assert_eq!(initial.url_scheme, URL_SCHEME);
        assert_eq!(initial.auth_status, AuthStatus::Unconfigured);
        assert!(!initial.pin_enabled);
        assert!(!initial.pin_locked);

        let locked = state.set_pin_state(true, true);
        assert!(locked.pin_enabled);
        assert!(locked.pin_locked);
        assert!(state.is_pin_locked());

        let disabled = state.set_pin_state(false, true);
        assert!(!disabled.pin_enabled);
        assert!(!disabled.pin_locked);
    }

    #[test]
    fn extract_deep_link_matches_case_insensitive_scheme() {
        let args = vec![
            "ateng-solid-desktop.exe".to_string(),
            "--flag".to_string(),
            "SOLID-DESKTOP://notice/42".to_string(),
        ];
        assert_eq!(
            extract_deep_link_from_args(&args),
            Some("SOLID-DESKTOP://notice/42".to_string())
        );

        let non_matching = vec![
            "https://example.com".to_string(),
            "桌面中文路径/测试文件/文档.txt".to_string(),
        ];
        assert_eq!(extract_deep_link_from_args(&non_matching), None);
    }
}
