//! Rust 桌面壳单一状态真源（外观、双语、设备指纹、连接配置、凭据运行模式与在线/离线认证态）。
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
    pub platform: String,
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
    pub is_debug_build: bool,
}

#[derive(Debug, Clone)]
struct ShellInnerState {
    theme_mode: ThemeMode,
    locale_mode: LocaleMode,
    device_id: String,
    profiles: ProfileRegistryData,
    auth_status: AuthStatus,
    current_user: Option<AdminProfileSnapshot>,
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
    pub fn new(
        app_version: impl Into<String>,
        theme_mode: ThemeMode,
        locale_mode: LocaleMode,
        device_id: String,
        profiles: ProfileRegistryData,
        keyring_mode: KeyringMode,
        keyring_degraded_reason: Option<String>,
    ) -> Self {
        let initial_auth = if profiles.active_profile().is_some() {
            AuthStatus::Unauthenticated
        } else {
            AuthStatus::Unconfigured
        };
        Self {
            inner: Mutex::new(ShellInnerState {
                theme_mode,
                locale_mode,
                device_id,
                profiles,
                auth_status: initial_auth,
                current_user: None,
            }),
            app_version: app_version.into(),
            keyring_mode,
            keyring_degraded_reason,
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
            platform: current_host_platform().to_string(),
            app_version: self.app_version.clone(),
            url_scheme: URL_SCHEME.to_string(),
            device_id: guard.device_id.clone(),
            keyring_mode: self.keyring_mode,
            keyring_degraded_reason: self.keyring_degraded_reason.clone(),
            active_profile_id: guard.profiles.active_profile_id.clone(),
            auth_status: guard.auth_status,
            current_user: guard.current_user.clone(),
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
        } else if guard.auth_status == AuthStatus::Unconfigured {
            guard.auth_status = AuthStatus::Unauthenticated;
        }
        result
    }

    /// 原子更新认证生命周期态与当前用户身份快照
    pub fn set_auth_state(
        &self,
        auth_status: AuthStatus,
        current_user: Option<AdminProfileSnapshot>,
    ) -> ShellSnapshot {
        {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.auth_status = auth_status;
            guard.current_user = current_user;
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
    fn shell_runtime_state_updates_snapshot_atomically() {
        let state = ShellRuntimeState::new(
            "0.1.0",
            ThemeMode::System,
            LocaleMode::System,
            "dt-lnx-0123456789abcdef0123456789abcdef".into(),
            ProfileRegistryData::default(),
            KeyringMode::OsNative,
            None,
        );
        let initial = state.snapshot();
        assert_eq!(initial.theme_mode, ThemeMode::System);
        assert_eq!(initial.locale_mode, LocaleMode::System);
        assert_eq!(initial.url_scheme, URL_SCHEME);
        assert_eq!(initial.auth_status, AuthStatus::Unconfigured);

        let updated_theme = state.set_theme_mode(ThemeMode::Dark);
        assert_eq!(updated_theme.theme_mode, ThemeMode::Dark);

        let updated_locale = state.set_locale_mode(LocaleMode::EnUs);
        assert_eq!(updated_locale.locale_mode, LocaleMode::EnUs);
        assert_eq!(updated_locale.theme_mode, ThemeMode::Dark);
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
