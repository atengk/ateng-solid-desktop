//! 桌面主窗壳最小内核 IPC 命令集。
//! 提供状态真源查询、外观/语言持久化与跨窗口广播，以及防冷启动白闪的首帧显窗指令。
//!
//! @author Ateng
//! @since 2026-12-30

use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_store::StoreExt;

use super::brand::{EVENT_STATE_CHANGED, MAIN_WINDOW_LABEL, PREFERENCES_STORE_FILE};
use super::state::{LocaleMode, ShellRuntimeState, ShellSnapshot, ThemeMode};

const KEY_THEME_MODE: &str = "themeMode";
const KEY_LOCALE_MODE: &str = "localeMode";

/// 启动阶段从本地非敏感 Store 恢复外观与语言偏好
pub fn load_persisted_preferences(app: &AppHandle) -> (ThemeMode, LocaleMode) {
    let Ok(store) = app.store(PREFERENCES_STORE_FILE) else {
        return (ThemeMode::System, LocaleMode::System);
    };

    let theme_mode = store
        .get(KEY_THEME_MODE)
        .and_then(|value| serde_json::from_value::<ThemeMode>(value).ok())
        .unwrap_or(ThemeMode::System);

    let locale_mode = store
        .get(KEY_LOCALE_MODE)
        .and_then(|value| serde_json::from_value::<LocaleMode>(value).ok())
        .unwrap_or(LocaleMode::System);

    (theme_mode, locale_mode)
}

/// 读取当前桌面壳状态真源快照
#[tauri::command]
pub fn shell_get_snapshot(state: State<'_, ShellRuntimeState>) -> ShellSnapshot {
    state.snapshot()
}

/// 切换外观主题、写入非敏感 Store 并广播 `solid://state-changed` 至全部存活窗口
#[tauri::command]
pub fn shell_set_theme(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    theme_mode: ThemeMode,
) -> Result<ShellSnapshot, String> {
    let snapshot = state.set_theme_mode(theme_mode);

    let store = app
        .store(PREFERENCES_STORE_FILE)
        .map_err(|err| format!("无法打开偏好存储文件: {err}"))?;
    store.set(KEY_THEME_MODE, json!(theme_mode));
    store
        .save()
        .map_err(|err| format!("持久化外观主题偏好失败: {err}"))?;

    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    Ok(snapshot)
}

/// 切换界面语言、写入非敏感 Store 并广播 `solid://state-changed` 至全部存活窗口
#[tauri::command]
pub fn shell_set_locale(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    locale_mode: LocaleMode,
) -> Result<ShellSnapshot, String> {
    let snapshot = state.set_locale_mode(locale_mode);

    let store = app
        .store(PREFERENCES_STORE_FILE)
        .map_err(|err| format!("无法打开偏好存储文件: {err}"))?;
    store.set(KEY_LOCALE_MODE, json!(locale_mode));
    store
        .save()
        .map_err(|err| format!("持久化界面语言偏好失败: {err}"))?;

    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    Ok(snapshot)
}

/// 首帧水合完成后显现主工作台窗口（配合 `visible: false` 消除白闪）
#[tauri::command]
pub fn shell_show_main_window(app: AppHandle) -> Result<(), String> {
    focus_main_window(&app)
}

/// 取消最小化、显示并前置聚焦主工作台窗口
pub fn focus_main_window(app: &AppHandle) -> Result<(), String> {
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return Err(format!("未找到主窗口 `{MAIN_WINDOW_LABEL}`"));
    };

    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    window
        .show()
        .map_err(|err| format!("显示主窗口失败: {err}"))?;
    let _ = window.set_focus();
    Ok(())
}
