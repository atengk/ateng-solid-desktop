//! 系统托盘（`TrayIconBuilder`）、预热浮窗（`spotlight` / `tray-popover`）定位管理与全局热键运行时桥接。
//!
//! 交互不变量：
//! - Windows / macOS 左键点击托盘经 `tauri-plugin-positioner` 贴靠托盘锚点弹出预热 `tray-popover`；
//!   Windows 额外支持双击托盘直唤主窗；macOS 使用模板图标 `.icon_templated(...)` 适配浅深色菜单栏；
//!   右键弹出原生菜单（打开主窗口、设置、退出）；
//! - `spotlight` 与 `tray-popover` 预热常驻（`visible: false`、排除出 `window-state`），失焦与关闭请求仅 `hide()`；
//! - `spotlight` 唤出时按当前鼠标所在显示器物理边界动态居中；
//! - 全局热键逐条非阻断注册，Linux Wayland 自动标注 `unsupported` 不崩窗。
//!
//! @author Ateng
//! @since 2026-12-30

use tauri::menu::MenuBuilder;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_positioner::{Position, WindowExt as _};

use super::brand::{
    APP_DISPLAY_NAME, EVENT_NAVIGATE, MAIN_WINDOW_LABEL, SPOTLIGHT_WINDOW_LABEL, TRAY_ICON_ID,
    TRAY_POPOVER_WINDOW_LABEL,
};
use super::commands::{capture_start, focus_main_window};
use super::shortcuts::{
    parse_deep_link_route, DeepLinkTarget, GlobalShortcutRegistry, ShortcutAction,
    ShortcutRegistrar,
};
use super::state::{CloseBehavior, ShellRuntimeState};

const MENU_ID_OPEN_MAIN: &str = "tray_open_main";
const MENU_ID_SETTINGS: &str = "tray_settings";
const MENU_ID_QUIT: &str = "tray_quit";

/// 判断当前是否运行于 Linux Wayland 会话（不支持传统全局热键拦截）
pub fn is_linux_wayland_session() -> bool {
    cfg!(target_os = "linux")
        && (std::env::var("XDG_SESSION_TYPE")
            .map(|v| v.eq_ignore_ascii_case("wayland"))
            .unwrap_or(false)
            || std::env::var_os("WAYLAND_DISPLAY").is_some())
}

/// 绑定主窗口关闭策略与预热浮窗（`spotlight` / `tray-popover`）失焦自动隐藏事件
pub fn attach_window_lifecycle_hooks(app: &AppHandle) {
    if let Some(main_win) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let app_handle = app.clone();
        let win_clone = main_win.clone();
        main_win.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let state = app_handle.state::<ShellRuntimeState>();
                if state.close_behavior() == CloseBehavior::MinimizeToTray {
                    api.prevent_close();
                    let _ = win_clone.hide();
                } else {
                    // 存在预热隐藏副窗（spotlight/tray-popover），直接退出进程避免孤儿驻留
                    app_handle.exit(0);
                }
            }
        });
    }

    for label in [SPOTLIGHT_WINDOW_LABEL, TRAY_POPOVER_WINDOW_LABEL] {
        if let Some(aux_win) = app.get_webview_window(label) {
            let win_clone = aux_win.clone();
            aux_win.on_window_event(move |event| match event {
                WindowEvent::Focused(false) => {
                    let _ = win_clone.hide();
                }
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = win_clone.hide();
                }
                _ => {}
            });
        }
    }
}

/// 初始化系统托盘图标、模板色适配、右键原生菜单与左键贴靠弹层联动
pub fn setup_system_tray(app: &AppHandle) -> Result<(), String> {
    let menu = MenuBuilder::new(app)
        .text(MENU_ID_OPEN_MAIN, "打开主窗口")
        .text(MENU_ID_SETTINGS, "系统设置")
        .separator()
        .text(MENU_ID_QUIT, format!("退出 {APP_DISPLAY_NAME}"))
        .build()
        .map_err(|err| format!("构建托盘原生菜单失败: {err}"))?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ICON_ID)
        .tooltip(APP_DISPLAY_NAME)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| match event.id().as_ref() {
            MENU_ID_OPEN_MAIN => {
                let _ = focus_main_window(app_handle);
            }
            MENU_ID_SETTINGS => {
                let _ = focus_main_window(app_handle);
                let _ = app_handle.emit(EVENT_NAVIGATE, "/main/settings");
            }
            MENU_ID_QUIT => {
                app_handle.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            let app_handle = tray.app_handle();
            tauri_plugin_positioner::on_tray_event(app_handle, &event);
            match event {
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } => {
                    let _ = toggle_tray_popover(app_handle);
                }
                TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                } => {
                    let _ = hide_auxiliary_window(app_handle, TRAY_POPOVER_WINDOW_LABEL);
                    let _ = focus_main_window(app_handle);
                }
                _ => {}
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon_templated(icon);
    }

    builder
        .build(app)
        .map_err(|err| format!("初始化系统托盘图标失败: {err}"))?;

    Ok(())
}

/// 切换预热托盘弹层显隐并经 `tauri-plugin-positioner` 贴靠系统托盘锚点
pub fn toggle_tray_popover(app: &AppHandle) -> Result<(), String> {
    let Some(popover) = app.get_webview_window(TRAY_POPOVER_WINDOW_LABEL) else {
        return Err("未找到预热托盘弹层窗口".to_string());
    };

    if popover.is_visible().unwrap_or(false) {
        let _ = popover.hide();
        return Ok(());
    }

    if popover
        .move_window_constrained(Position::TrayCenter)
        .is_err()
        && popover
            .move_window_constrained(Position::TrayBottomCenter)
            .is_err()
    {
        let _ = popover.move_window(Position::TopRight);
    }

    popover
        .show()
        .map_err(|err| format!("显示托盘弹层失败: {err}"))?;
    let _ = popover.set_focus();
    Ok(())
}

/// 在当前鼠标所在显示器水平居中偏上唤出或隐藏预热 `Spotlight` 全局命令面板
pub fn toggle_spotlight_on_cursor_monitor(app: &AppHandle) -> Result<(), String> {
    let Some(spotlight) = app.get_webview_window(SPOTLIGHT_WINDOW_LABEL) else {
        return Err("未找到预热 Spotlight 窗口".to_string());
    };

    if spotlight.is_visible().unwrap_or(false) {
        let _ = spotlight.hide();
        return Ok(());
    }

    position_window_on_cursor_monitor(app, &spotlight);
    spotlight
        .show()
        .map_err(|err| format!("显示 Spotlight 浮窗失败: {err}"))?;
    let _ = spotlight.set_focus();
    Ok(())
}

fn position_window_on_cursor_monitor(app: &AppHandle, window: &tauri::WebviewWindow) {
    let cursor = app.cursor_position().ok();
    let monitors = app.available_monitors().unwrap_or_default();
    let target_monitor = cursor
        .and_then(|pos| {
            monitors.iter().find(|m| {
                let mp = m.position();
                let ms = m.size();
                pos.x >= f64::from(mp.x)
                    && pos.x < f64::from(mp.x) + f64::from(ms.width)
                    && pos.y >= f64::from(mp.y)
                    && pos.y < f64::from(mp.y) + f64::from(ms.height)
            })
        })
        .or_else(|| monitors.first());

    if let (Some(monitor), Ok(win_size)) = (target_monitor, window.outer_size()) {
        let mp = monitor.position();
        let ms = monitor.size();
        let x = mp.x + ((ms.width as i32 - win_size.width as i32) / 2);
        let y = mp.y + ((ms.height as i32 - win_size.height as i32) / 3).max(40);
        let _ = window.set_position(PhysicalPosition::new(x, y));
    } else {
        let _ = window.center();
    }
}

/// 隐藏指定预热辅助浮窗（绝不销毁以保持瞬时唤出）
pub fn hide_auxiliary_window(app: &AppHandle, label: &str) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(label) {
        win.hide()
            .map_err(|err| format!("隐藏辅助窗口 `{label}` 失败: {err}"))?;
    }
    Ok(())
}

/// 执行单实例深度链接安全路由分发
pub fn dispatch_deep_link(app: &AppHandle, raw_uri: &str) {
    match parse_deep_link_route(raw_uri) {
        Ok(DeepLinkTarget::NavigateMain { route }) => {
            let _ = focus_main_window(app);
            let _ = app.emit(EVENT_NAVIGATE, route);
        }
        Ok(DeepLinkTarget::OpenSpotlight) => {
            let _ = toggle_spotlight_on_cursor_monitor(app);
        }
        Ok(DeepLinkTarget::StartCapture) => {
            trigger_capture_async(app);
        }
        Ok(DeepLinkTarget::AuthReserved { path }) => {
            let _ = focus_main_window(app);
            log::info!("收到预留认证深链槽位请求（Spec 13C 仅记录并聚焦主窗）: {path}");
        }
        Err(err) => {
            log::warn!("已忽略非法深度链接 `{raw_uri}`: {err}");
        }
    }
}

fn trigger_capture_async(app: &AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let capture_state = handle.state::<super::capture::CaptureSessionState>();
        if let Err(err) = capture_start(handle.clone(), capture_state).await {
            log::warn!("热键/深链触发全局截屏未完成: {}", err.message);
        }
    });
}

/// 基于 `tauri-plugin-global-shortcut` 的生产热键注册适配器
pub struct TauriShortcutRegistrar<'a> {
    app: &'a AppHandle,
}

impl<'a> TauriShortcutRegistrar<'a> {
    pub fn new(app: &'a AppHandle) -> Self {
        Self { app }
    }
}

impl ShortcutRegistrar for TauriShortcutRegistrar<'_> {
    fn is_wayland_unsupported(&self) -> bool {
        is_linux_wayland_session()
    }

    fn register(&self, action: ShortcutAction, accelerator: &str) -> Result<(), String> {
        self.app
            .global_shortcut()
            .on_shortcut(accelerator, move |app_handle, _shortcut, event| {
                if event.state != ShortcutState::Pressed {
                    return;
                }
                match action {
                    ShortcutAction::Spotlight => {
                        let _ = toggle_spotlight_on_cursor_monitor(app_handle);
                    }
                    ShortcutAction::Capture => {
                        trigger_capture_async(app_handle);
                    }
                    ShortcutAction::Clipboard => {
                        let _ = focus_main_window(app_handle);
                        let _ = app_handle.emit(EVENT_NAVIGATE, "/main/clipboard");
                    }
                }
            })
            .map_err(|err| err.to_string())
    }

    fn unregister(&self, accelerator: &str) {
        if self.is_wayland_unsupported() {
            return;
        }
        let _ = self.app.global_shortcut().unregister(accelerator);
    }
}

/// 启动期非阻断注册全部 3 组全局热键
pub fn register_startup_shortcuts(app: &AppHandle) {
    let registry = app.state::<GlobalShortcutRegistry>();
    let registrar = TauriShortcutRegistrar::new(app);
    let results = registry.register_all_non_blocking(&registrar);
    for item in results {
        log::info!(
            "全局热键 {:?} ({}) 状态: {:?}",
            item.action,
            item.accelerator,
            item.status
        );
    }
}
