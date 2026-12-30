//! Rust 桌面壳单一状态真源（外观主题、界面语言与运行期元信息）。
//! 所有前端窗口均作为本状态的只读镜像，经 `solid://state-changed` 事件保持实时同步。
//!
//! @author Ateng
//! @since 2026-12-30

use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::brand::URL_SCHEME;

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

/// 暴露给前端渲染层的全局状态快照
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShellSnapshot {
    pub theme_mode: ThemeMode,
    pub locale_mode: LocaleMode,
    pub platform: String,
    pub app_version: String,
    pub url_scheme: String,
}

#[derive(Debug, Default, Clone, Copy)]
struct ShellPreferences {
    theme_mode: ThemeMode,
    locale_mode: LocaleMode,
}

/// 托管于 `tauri::Manager::manage` 的进程级桌面壳状态真源
pub struct ShellRuntimeState {
    preferences: Mutex<ShellPreferences>,
    app_version: String,
}

impl ShellRuntimeState {
    /// 构建初始桌面壳状态真源
    pub fn new(
        app_version: impl Into<String>,
        theme_mode: ThemeMode,
        locale_mode: LocaleMode,
    ) -> Self {
        Self {
            preferences: Mutex::new(ShellPreferences {
                theme_mode,
                locale_mode,
            }),
            app_version: app_version.into(),
        }
    }

    /// 读取当前不可变快照
    pub fn snapshot(&self) -> ShellSnapshot {
        let prefs = self
            .preferences
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        ShellSnapshot {
            theme_mode: prefs.theme_mode,
            locale_mode: prefs.locale_mode,
            platform: current_host_platform().to_string(),
            app_version: self.app_version.clone(),
            url_scheme: URL_SCHEME.to_string(),
        }
    }

    /// 原子更新外观主题模式并返回最新快照
    pub fn set_theme_mode(&self, theme_mode: ThemeMode) -> ShellSnapshot {
        {
            let mut prefs = self
                .preferences
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            prefs.theme_mode = theme_mode;
        }
        self.snapshot()
    }

    /// 原子更新界面语言模式并返回最新快照
    pub fn set_locale_mode(&self, locale_mode: LocaleMode) -> ShellSnapshot {
        {
            let mut prefs = self
                .preferences
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            prefs.locale_mode = locale_mode;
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
        let state = ShellRuntimeState::new("0.1.0", ThemeMode::System, LocaleMode::System);
        let initial = state.snapshot();
        assert_eq!(initial.theme_mode, ThemeMode::System);
        assert_eq!(initial.locale_mode, LocaleMode::System);
        assert_eq!(initial.url_scheme, URL_SCHEME);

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
