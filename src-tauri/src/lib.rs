//! Ateng Solid Desktop 原生内核库入口。
//! 按 Tauri v2 严格时序注册单实例防重入、窗口状态持久化（排除辅助浮窗）、深度链接、
//! 非敏感本地存储、系统日志、安全外链打开、开机自启、剪贴板/文件弹窗与 Rust 全托管网关 + 隔离库 + 密钥环 + PIN 锁屏。
//!
//! @author Ateng
//! @since 2026-12-30

pub mod core;
pub mod modules;

use std::sync::Arc;

use tauri::{Emitter, Manager};
use tauri_plugin_autostart::MacosLauncher;
use tauri_plugin_deep_link::DeepLinkExt;

use crate::core::brand::{APP_IDENTIFIER, AUXILIARY_WINDOW_DENYLIST, EVENT_DEEP_LINK};
use crate::core::capture::CaptureSessionState;
use crate::core::clipboard_guard::SensitiveClipboardExemption;
use crate::core::clipboard_history::spawn_clipboard_watcher;
use crate::core::commands::{
    app_quit, auth_bootstrap_session, auth_hydrate_info, auth_login, auth_logout,
    auth_save_recovery_codes_txt, auth_update_password, bookmarks_delete, bookmarks_list,
    bookmarks_save, capture_cancel, capture_copy_png, capture_get_frame_bytes, capture_get_session,
    capture_open_screen_recording_settings, capture_save_png, capture_start, clipboard_clear_all,
    clipboard_delete_item, clipboard_list, clipboard_read_image_data_url, clipboard_set_paused,
    clipboard_toggle_pin, clipboard_write_item, clipboard_write_sensitive, device_reset_id,
    diagnostics_export_zip, ext_hub_get_snapshot, ext_hub_set_badge, ext_hub_set_tray_feed,
    focus_main_window, gateway_request, load_persisted_shell_data, pin_configure, pin_disable,
    pin_forgot_reset, pin_lock_now, pin_unlock, profile_delete, profile_list, profile_probe,
    profile_save, profile_switch, shell_get_snapshot, shell_set_close_behavior,
    shell_set_idle_lock_minutes, shell_set_locale, shell_set_theme, shell_show_main_window,
    shortcuts_list, shortcuts_rebind, shortcuts_reset_defaults, window_focus_main,
    window_hide_spotlight, window_hide_tray_popover, window_open_drawer, window_toggle_spotlight,
};
use crate::core::extension_hub::ExtensionRuntimeHub;
use crate::core::gateway::GatewayRuntime;
use crate::core::pin_lock::PinLockManager;
use crate::core::secrets::CredentialVault;
use crate::core::shortcuts::{GlobalShortcutRegistry, WebBookmarkStore};
use crate::core::state::{extract_deep_link_from_args, ShellRuntimeInit, ShellRuntimeState};
use crate::core::tray::{
    attach_window_lifecycle_hooks, dispatch_deep_link, is_linux_wayland_session,
    register_startup_shortcuts, setup_system_tray,
};
use crate::core::vault::VaultManager;

/// 启动 Tauri v2 桌面主壳。
pub fn run() {
    let builder = tauri::Builder::default()
        // 1. 单实例插件必须排在第一位，确保二次唤起与深度链接参数先于其余插件接管
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let _ = focus_main_window(app);
            if let Some(deep_link) = extract_deep_link_from_args(&argv) {
                dispatch_deep_link(app, &deep_link);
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
        .plugin(tauri_plugin_positioner::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_clipboard_manager::init());

    // Linux Wayland 会话不加载 X11 全局热键后端，避免无 XWayland 时启动阻断
    let builder = if is_linux_wayland_session() {
        builder
    } else {
        builder.plugin(tauri_plugin_global_shortcut::Builder::new().build())
    };

    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_plugin_macos_permissions::init());

    // 可选桌面扩展插件注册围栏（Spec 13D 各切片严格落入对应 EXT:<ID> 围栏）
    // === EXT:DESKTOP:START ===
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    // === EXT:DESKTOP:END ===
    // === EXT:WORKSPACE:START ===
    // === EXT:WORKSPACE:END ===
    // === EXT:NOTICE:START ===
    let builder = builder.plugin(tauri_plugin_notification::init());
    // === EXT:NOTICE:END ===
    // === EXT:WORKFLOW:START ===
    // === EXT:WORKFLOW:END ===
    // === EXT:FILE:START ===
    // === EXT:FILE:END ===
    // === EXT:DOCUMENT:START ===
    // === EXT:DOCUMENT:END ===
    // === EXT:TASK_CENTER:START ===
    // === EXT:TASK_CENTER:END ===

    builder
        .setup(|app| {
            let app_handle = app.handle();
            let loaded = load_persisted_shell_data(app_handle);
            let app_version = app.package_info().version.to_string();

            let credentials = Arc::new(CredentialVault::initialize(APP_IDENTIFIER));
            let gateway = Arc::new(GatewayRuntime::new(Arc::clone(&credentials)));
            let app_data_dir = app
                .path()
                .app_data_dir()
                .map_err(|err| format!("无法解析应用数据目录: {err}"))?;
            let vault_manager = VaultManager::new(app_data_dir);

            let shell_state = ShellRuntimeState::new(ShellRuntimeInit {
                app_version: app_version.clone(),
                theme_mode: loaded.theme_mode,
                locale_mode: loaded.locale_mode,
                close_behavior: loaded.close_behavior,
                idle_lock_minutes: loaded.idle_lock_minutes,
                device_id: loaded.device_id,
                profiles: loaded.profiles,
                keyring_mode: credentials.mode(),
                keyring_degraded_reason: credentials.degraded_reason(),
            });

            log::info!(
                "{} 原生壳初始化完成 (v{app_version}, keyring={:?})",
                crate::core::brand::APP_DISPLAY_NAME,
                credentials.mode()
            );

            let shortcut_registry = GlobalShortcutRegistry::from_persisted(&loaded.shortcuts);
            let bookmark_store = WebBookmarkStore::from_persisted(loaded.web_bookmarks);

            app.manage(shell_state);
            app.manage(credentials);
            app.manage(gateway);
            app.manage(vault_manager);
            app.manage(ExtensionRuntimeHub::new());
            app.manage(PinLockManager::default());
            app.manage(SensitiveClipboardExemption::default());
            app.manage(CaptureSessionState::default());
            app.manage(shortcut_registry);
            app.manage(bookmark_store);

            // 可选桌面扩展初始化钩子与隔离库命名空间迁移围栏
            // === EXT:DESKTOP:START ===
            crate::modules::ext_desktop::setup_ext_desktop(app_handle);
            // === EXT:DESKTOP:END ===
            // === EXT:WORKSPACE:START ===
            crate::modules::ext_workspace::setup_ext_workspace(app_handle);
            // === EXT:WORKSPACE:END ===
            // === EXT:NOTICE:START ===
            crate::modules::ext_notice::setup_ext_notice(app_handle);
            // === EXT:NOTICE:END ===
            // === EXT:WORKFLOW:START ===
            // === EXT:WORKFLOW:END ===
            // === EXT:FILE:START ===
            crate::modules::ext_file::setup_ext_file(app_handle);
            // === EXT:FILE:END ===
            // === EXT:DOCUMENT:START ===
            // === EXT:DOCUMENT:END ===
            // === EXT:TASK_CENTER:START ===
            // === EXT:TASK_CENTER:END ===

            // 绑定主窗关闭最小化托盘与预热浮窗（Spotlight / TrayPopover）失焦自动隐藏
            attach_window_lifecycle_hooks(app_handle);

            // 初始化系统托盘与原生右键菜单（非阻断，无桌面托盘环境记录告警即可）
            if let Err(err) = setup_system_tray(app_handle) {
                log::warn!("系统托盘初始化跳过（可能为无托盘桌面环境）: {err}");
            }

            // 启动期逐条非阻断注册 3 组默认全局热键
            register_startup_shortcuts(app_handle);

            // 启动纯本地零上云低功耗后台剪贴板监控线程
            spawn_clipboard_watcher(app_handle.clone());

            // macOS 保持 Overlay 原生红黄绿交通灯；Windows / Linux 显窗前移除系统标题栏启用 42px 自绘标题栏
            #[cfg(not(target_os = "macos"))]
            if let Some(main_window) = app.get_webview_window(crate::core::brand::MAIN_WINDOW_LABEL)
            {
                let _ = main_window.set_decorations(false);
            }

            // 监听运行期深度链接唤起（macOS / Linux / Windows 统一校验分发并转发至前端事件总线）
            let deep_link_handle = app_handle.clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    let uri = url.to_string();
                    dispatch_deep_link(&deep_link_handle, &uri);
                    let _ = deep_link_handle.emit(EVENT_DEEP_LINK, uri);
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            shell_get_snapshot,
            shell_set_theme,
            shell_set_locale,
            shell_set_close_behavior,
            shell_set_idle_lock_minutes,
            shell_show_main_window,
            profile_list,
            profile_save,
            profile_delete,
            profile_probe,
            profile_switch,
            gateway_request,
            auth_login,
            auth_hydrate_info,
            auth_bootstrap_session,
            auth_update_password,
            auth_logout,
            pin_configure,
            pin_disable,
            pin_lock_now,
            pin_unlock,
            pin_forgot_reset,
            diagnostics_export_zip,
            device_reset_id,
            clipboard_write_sensitive,
            clipboard_list,
            clipboard_toggle_pin,
            clipboard_delete_item,
            clipboard_clear_all,
            clipboard_set_paused,
            clipboard_write_item,
            clipboard_read_image_data_url,
            capture_start,
            capture_get_session,
            capture_get_frame_bytes,
            capture_copy_png,
            capture_save_png,
            capture_cancel,
            capture_open_screen_recording_settings,
            window_focus_main,
            window_toggle_spotlight,
            window_hide_spotlight,
            window_hide_tray_popover,
            window_open_drawer,
            ext_hub_get_snapshot,
            ext_hub_set_badge,
            ext_hub_set_tray_feed,
            shortcuts_list,
            shortcuts_rebind,
            shortcuts_reset_defaults,
            bookmarks_list,
            bookmarks_save,
            bookmarks_delete,
            app_quit,
            auth_save_recovery_codes_txt,
            // === EXT:DESKTOP:START ===
            crate::modules::ext_desktop::ext_desktop_get_snapshot,
            crate::modules::ext_desktop::ext_desktop_clear_security_notice,
            crate::modules::ext_desktop::ext_desktop_set_channel,
            crate::modules::ext_desktop::ext_desktop_check_update_policy,
            crate::modules::ext_desktop::ext_desktop_heartbeat,
            crate::modules::ext_desktop::ext_desktop_flush_pending_wipe_acks,
            crate::modules::ext_desktop::ext_desktop_install_update,
            crate::modules::ext_desktop::ext_desktop_relaunch_app,
            // === EXT:DESKTOP:END ===
            // === EXT:WORKSPACE:START ===
            crate::modules::ext_workspace::ext_workspace_get_state,
            crate::modules::ext_workspace::ext_workspace_set_tz_offset,
            crate::modules::ext_workspace::ext_workspace_list_notes,
            crate::modules::ext_workspace::ext_workspace_save_note,
            crate::modules::ext_workspace::ext_workspace_delete_note,
            crate::modules::ext_workspace::ext_workspace_list_todos,
            crate::modules::ext_workspace::ext_workspace_save_todo,
            crate::modules::ext_workspace::ext_workspace_reorder_todos,
            crate::modules::ext_workspace::ext_workspace_delete_todo,
            crate::modules::ext_workspace::ext_workspace_list_snippets,
            crate::modules::ext_workspace::ext_workspace_save_snippet,
            crate::modules::ext_workspace::ext_workspace_use_snippet,
            crate::modules::ext_workspace::ext_workspace_delete_snippet,
            crate::modules::ext_workspace::ext_workspace_search_local,
            crate::modules::ext_workspace::ext_workspace_sync_now,
            // === EXT:WORKSPACE:END ===
            // === EXT:NOTICE:START ===
            crate::modules::ext_notice::ext_notice_get_snapshot,
            crate::modules::ext_notice::ext_notice_start_stream,
            crate::modules::ext_notice::ext_notice_stop_stream,
            crate::modules::ext_notice::ext_notice_sync_now,
            crate::modules::ext_notice::ext_notice_update_cached_preferences,
            // === EXT:NOTICE:END ===
            // === EXT:WORKFLOW:START ===
            crate::modules::ext_workflow::ext_workflow_open_attachment,
            crate::modules::ext_workflow::ext_workflow_sync_hub,
            // === EXT:WORKFLOW:END ===
            // === EXT:FILE:START ===
            crate::modules::ext_file::ext_file_list_upload_tasks,
            crate::modules::ext_file::ext_file_enqueue_uploads,
            crate::modules::ext_file::ext_file_pause_upload,
            crate::modules::ext_file::ext_file_resume_upload,
            crate::modules::ext_file::ext_file_rebuild_upload,
            crate::modules::ext_file::ext_file_cancel_upload,
            crate::modules::ext_file::ext_file_remove_upload_task,
            crate::modules::ext_file::ext_file_capture_quick_share,
            crate::modules::ext_file::ext_file_download_personal,
            // === EXT:FILE:END ===
            // === EXT:DOCUMENT:START ===
            crate::modules::ext_document::ext_document_list_printers,
            crate::modules::ext_document::ext_document_fetch_preview_pdf,
            crate::modules::ext_document::ext_document_native_print,
            crate::modules::ext_document::ext_document_open_in_reader,
            crate::modules::ext_document::ext_document_upload_local_pdf,
            // === EXT:DOCUMENT:END ===
            // === EXT:TASK_CENTER:START ===
            crate::modules::ext_task_center::ext_task_center_download_and_reveal,
            crate::modules::ext_task_center::ext_task_center_sync_badge,
            // === EXT:TASK_CENTER:END ===
        ])
        .run(tauri::generate_context!())
        .unwrap_or_else(|err| {
            panic!(
                "启动 {} 原生壳失败: {err}",
                crate::core::brand::APP_DISPLAY_NAME
            )
        });
}
