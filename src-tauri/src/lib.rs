//! Ateng Solid Desktop 原生内核库入口。
//! 按 Tauri v2 严格时序注册单实例防重入、窗口状态持久化（排除辅助浮窗）、深度链接、
//! 非敏感本地存储、系统日志、安全外链打开与单一状态真源（`ShellRuntimeState`）。
//!
//! @author Ateng
//! @since 2026-12-30

pub mod core;
pub mod modules;

use tauri::{Emitter, Manager};
use tauri_plugin_deep_link::DeepLinkExt;

use crate::core::brand::{AUXILIARY_WINDOW_DENYLIST, EVENT_DEEP_LINK};
use crate::core::commands::{
    focus_main_window, load_persisted_preferences, shell_get_snapshot, shell_set_locale,
    shell_set_theme, shell_show_main_window,
};
use crate::core::state::{extract_deep_link_from_args, ShellRuntimeState};

/// 启动 Tauri v2 桌面主壳。
pub fn run() {
    tauri::Builder::default()
        // 1. 单实例插件必须排在第一位，确保二次唤起与深度链接参数先于其余插件接管
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let _ = focus_main_window(app);
            if let Some(deep_link) = extract_deep_link_from_args(&argv) {
                let _ = app.emit(EVENT_DEEP_LINK, deep_link);
            }
        }))
        // 2. 仅持久化主工作台窗口几何状态，显式排除三类辅助浮窗防闪位
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_denylist(AUXILIARY_WINDOW_DENYLIST)
                .build(),
        )
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_log::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            let app_handle = app.handle();
            let (theme_mode, locale_mode) = load_persisted_preferences(app_handle);
            let app_version = app.package_info().version.to_string();
            log::info!("Ateng Solid Desktop 原生壳初始化完成 (v{app_version})");
            app.manage(ShellRuntimeState::new(app_version, theme_mode, locale_mode));

            // macOS 保持 Overlay 原生红黄绿交通灯；Windows / Linux 显窗前移除系统标题栏启用 42px 自绘标题栏
            #[cfg(not(target_os = "macos"))]
            if let Some(main_window) = app.get_webview_window(crate::core::brand::MAIN_WINDOW_LABEL)
            {
                let _ = main_window.set_decorations(false);
            }

            // 监听运行期深度链接唤起（macOS / Linux / Windows 统一转发至前端事件总线）
            let deep_link_handle = app_handle.clone();
            app.deep_link().on_open_url(move |event| {
                let _ = focus_main_window(&deep_link_handle);
                for url in event.urls() {
                    let _ = deep_link_handle.emit(EVENT_DEEP_LINK, url.to_string());
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            shell_get_snapshot,
            shell_set_theme,
            shell_set_locale,
            shell_show_main_window,
        ])
        .run(tauri::generate_context!())
        .expect("启动 Ateng Solid Desktop 原生壳失败");
}
