//! 桌面主窗壳、连接配置、托管网关、多态认证、离线 PIN 锁屏与脱敏诊断包 Tauri Command 集合。
//!
//! 所有涉及 `satoken-admin` 令牌与 PIN 哈希的读写均封装在 Rust 侧 `CredentialVault` + `GatewayRuntime` 中，
//! 任意 Command 返回值均严格剥离明文令牌与 PIN 密钥，确保高敏凭据零入 WebView。
//!
//! @author Ateng
//! @since 2026-12-30

use std::fmt::Write as _;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use reqwest::Method;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_store::StoreExt;

use super::brand::{
    APP_DISPLAY_NAME, APP_SHORT_NAME, CAPTURE_OVERLAY_LABEL, EVENT_CLIPBOARD_CHANGED,
    EVENT_DRAWER_OPEN, EVENT_NAVIGATE, EVENT_SESSION_EXPIRED, EVENT_STATE_CHANGED,
    MAIN_WINDOW_LABEL, PREFERENCES_STORE_FILE, SPOTLIGHT_WINDOW_LABEL, TRAY_POPOVER_WINDOW_LABEL,
};
use super::capture::{
    save_captured_png, CaptureError, CaptureSessionMeta, CaptureSessionState, XcapCaptureBackend,
};
use super::clipboard_guard::SensitiveClipboardExemption;
use super::clipboard_history::{
    clear_clipboard_history, decode_png_to_rgba, delete_clipboard_item, load_item_for_restore,
    query_clipboard_items, read_clipboard_image_data_url, set_clipboard_item_pinned,
    ClipboardItemVO, ClipboardListResponse, ClipboardQueryInput, ClipboardRestorePayload,
};
use super::device::{generate_device_id, is_valid_device_id};
use super::diagnostics::{
    export_sanitized_diagnostics_zip, DiagnosticsExportResult, DiagnosticsSummary,
};
use super::extension_hub::{
    broadcast_extension_hub, ExtensionHubSnapshot, ExtensionRuntimeHub, ExtensionTrayFeedItem,
};
use super::gateway::{
    ApiErrorKind, DesktopApiError, GatewayRequestContext, GatewayRuntime, SanitizedLoginResult,
};
use super::pin_lock::PinLockManager;
use super::profile::{
    build_default_dev_profile, validate_api_base_url, AdminProfileSnapshot, LastBoundIdentity,
    ProfileRegistryData, SaveConnectionProfileInput,
};
use super::secrets::CredentialVault;
use super::shortcuts::{
    GlobalShortcutRegistry, PersistedShortcutConfig, SaveWebBookmarkInput, ShortcutAction,
    ShortcutBindingVO, WebBookmark, WebBookmarkStore,
};
use super::state::{
    AuthStatus, CloseBehavior, LocaleMode, ShellRuntimeState, ShellSnapshot, ThemeMode,
};
use super::tray::{
    hide_auxiliary_window, toggle_spotlight_on_cursor_monitor, TauriShortcutRegistrar,
};
use super::vault::{VaultManager, VaultScope};

const KEY_THEME_MODE: &str = "themeMode";
const KEY_LOCALE_MODE: &str = "localeMode";
const KEY_CLOSE_BEHAVIOR: &str = "closeBehavior";
const KEY_IDLE_LOCK_MINUTES: &str = "idleLockMinutes";
const KEY_DEVICE_ID: &str = "deviceId";
const KEY_PROFILES: &str = "connectionProfiles";
const KEY_SHORTCUTS: &str = "globalShortcuts";
const KEY_WEB_BOOKMARKS: &str = "webBookmarks";

/// 启动阶段从非敏 Store 加载的全部偏好快照
pub struct LoadedShellPreferences {
    pub theme_mode: ThemeMode,
    pub locale_mode: LocaleMode,
    pub close_behavior: CloseBehavior,
    pub idle_lock_minutes: u32,
    pub device_id: String,
    pub profiles: ProfileRegistryData,
    pub shortcuts: PersistedShortcutConfig,
    pub web_bookmarks: Vec<WebBookmark>,
}

/// 离线 PIN 解锁响应（携带最新全局快照便于前端一步同步）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinUnlockResponse {
    pub unlocked: bool,
    pub attempts_remaining: u8,
    pub wiped_session: bool,
    pub snapshot: ShellSnapshot,
}

/// 启动阶段从非敏 Store 恢复主题、语言、关闭行为、闲置锁屏时长、持久 `X-Device-Id` 与连接配置集合
pub fn load_persisted_shell_data(app: &AppHandle) -> LoadedShellPreferences {
    let Ok(store) = app.store(PREFERENCES_STORE_FILE) else {
        let mut profiles = ProfileRegistryData::default();
        if cfg!(debug_assertions) {
            let dev_profile = build_default_dev_profile();
            profiles.active_profile_id = Some(dev_profile.id.clone());
            profiles.profiles.push(dev_profile);
        }
        return LoadedShellPreferences {
            theme_mode: ThemeMode::System,
            locale_mode: LocaleMode::System,
            close_behavior: CloseBehavior::default(),
            idle_lock_minutes: 15,
            device_id: generate_device_id(),
            profiles,
            shortcuts: PersistedShortcutConfig::default(),
            web_bookmarks: Vec::new(),
        };
    };

    let theme_mode = store
        .get(KEY_THEME_MODE)
        .and_then(|value| serde_json::from_value::<ThemeMode>(value).ok())
        .unwrap_or(ThemeMode::System);

    let locale_mode = store
        .get(KEY_LOCALE_MODE)
        .and_then(|value| serde_json::from_value::<LocaleMode>(value).ok())
        .unwrap_or(LocaleMode::System);

    let close_behavior = store
        .get(KEY_CLOSE_BEHAVIOR)
        .and_then(|value| serde_json::from_value::<CloseBehavior>(value).ok())
        .unwrap_or_default();

    let idle_lock_minutes = store
        .get(KEY_IDLE_LOCK_MINUTES)
        .and_then(|value| value.as_u64())
        .and_then(|v| u32::try_from(v).ok())
        .filter(|m| matches!(m, 0 | 5 | 15 | 30))
        .unwrap_or(15);

    let mut dirty = false;

    let device_id = match store
        .get(KEY_DEVICE_ID)
        .and_then(|v| v.as_str().map(ToString::to_string))
    {
        Some(existing) if is_valid_device_id(&existing) => existing,
        _ => {
            let generated = generate_device_id();
            store.set(KEY_DEVICE_ID, json!(&generated));
            dirty = true;
            generated
        }
    };

    let mut profiles = store
        .get(KEY_PROFILES)
        .and_then(|v| serde_json::from_value::<ProfileRegistryData>(v).ok())
        .unwrap_or_default();

    if profiles.profiles.is_empty() && cfg!(debug_assertions) {
        let dev_profile = build_default_dev_profile();
        profiles.active_profile_id = Some(dev_profile.id.clone());
        profiles.profiles.push(dev_profile);
        store.set(KEY_PROFILES, json!(&profiles));
        dirty = true;
    }

    let shortcuts = store
        .get(KEY_SHORTCUTS)
        .and_then(|v| serde_json::from_value::<PersistedShortcutConfig>(v).ok())
        .unwrap_or_default();

    let web_bookmarks = store
        .get(KEY_WEB_BOOKMARKS)
        .and_then(|v| serde_json::from_value::<Vec<WebBookmark>>(v).ok())
        .unwrap_or_default();

    if dirty {
        let _ = store.save();
    }

    LoadedShellPreferences {
        theme_mode,
        locale_mode,
        close_behavior,
        idle_lock_minutes,
        device_id,
        profiles,
        shortcuts,
        web_bookmarks,
    }
}

pub(crate) fn persist_store_value(app: &AppHandle, key: &str, value: Value) -> Result<(), String> {
    let store = app
        .store(PREFERENCES_STORE_FILE)
        .map_err(|err| format!("无法打开偏好存储文件: {err}"))?;
    store.set(key, value);
    store
        .save()
        .map_err(|err| format!("持久化本地偏好失败: {err}"))
}

pub(crate) fn persist_profiles(
    app: &AppHandle,
    profiles: &ProfileRegistryData,
) -> Result<(), String> {
    persist_store_value(app, KEY_PROFILES, json!(profiles))
}

fn persist_device_id(app: &AppHandle, device_id: &str) -> Result<(), String> {
    persist_store_value(app, KEY_DEVICE_ID, json!(device_id))
}

fn unix_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub(crate) fn build_gateway_context(
    shell_state: &ShellRuntimeState,
    attach_auth: bool,
    tenant_header: Option<String>,
) -> Result<GatewayRequestContext, DesktopApiError> {
    let Some(profile) = shell_state.active_profile() else {
        return Err(DesktopApiError::invalid_request(
            "尚未配置并激活任何服务端连接环境",
        ));
    };

    let current_user = shell_state.current_user();
    let bound_identity = profile.last_bound_identity.clone();
    let tenant_id = if attach_auth {
        current_user
            .as_ref()
            .map(|u| u.tenant_id.clone())
            .or_else(|| bound_identity.as_ref().map(|b| b.owner_tenant_id.clone()))
            .or(tenant_header)
    } else {
        tenant_header
    };
    let user_id = if attach_auth {
        current_user
            .as_ref()
            .map(|u| u.user_id.clone())
            .or_else(|| bound_identity.as_ref().map(|b| b.user_id.clone()))
    } else {
        None
    };

    Ok(GatewayRequestContext {
        profile_id: profile.id,
        api_base_url: profile.api_base_url,
        device_id: shell_state.device_id(),
        app_version: shell_state.app_version().to_string(),
        accept_language: shell_state.accept_language().to_string(),
        tenant_id,
        user_id,
        attach_auth,
    })
}

fn clear_extension_hub_if_managed(app: &AppHandle) {
    if let Some(hub) = app.try_state::<ExtensionRuntimeHub>() {
        let cleared = hub.clear_all();
        broadcast_extension_hub(app, &cleared);
    }
}

pub(crate) fn handle_session_expired(
    app: &AppHandle,
    shell_state: &ShellRuntimeState,
    vault_manager: &VaultManager,
    expired_profile_id: &str,
) {
    vault_manager.close_active();
    clear_extension_hub_if_managed(app);

    let updated_profiles = shell_state.mutate_profiles(|reg| {
        if let Some(profile) = reg.find_mut(expired_profile_id) {
            profile.last_login_summary = None;
        }
        reg.clone()
    });
    let _ = persist_profiles(app, &updated_profiles);

    let is_active = updated_profiles.active_profile_id.as_deref() == Some(expired_profile_id);
    if is_active {
        let snapshot = shell_state.set_auth_state(AuthStatus::Unauthenticated, None, false);
        let _ = app.emit(
            EVENT_SESSION_EXPIRED,
            json!({ "profileId": expired_profile_id }),
        );
        let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    }
}

fn active_identity_tuple(state: &ShellRuntimeState) -> Result<(String, String, String), String> {
    let Some(profile) = state.active_profile() else {
        return Err("尚未激活任何服务端连接环境".to_string());
    };
    let Some(user) = state.current_user() else {
        return Err("当前未处于已登录状态".to_string());
    };
    Ok((profile.id, user.tenant_id, user.user_id))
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
    persist_store_value(&app, KEY_THEME_MODE, json!(theme_mode))?;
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
    persist_store_value(&app, KEY_LOCALE_MODE, json!(locale_mode))?;
    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    Ok(snapshot)
}

/// 更新主窗口点击关闭按钮的默认行为并跨窗广播同步
#[tauri::command]
pub fn shell_set_close_behavior(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    close_behavior: CloseBehavior,
) -> Result<ShellSnapshot, String> {
    let snapshot = state.set_close_behavior(close_behavior);
    persist_store_value(&app, KEY_CLOSE_BEHAVIOR, json!(close_behavior))?;
    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    Ok(snapshot)
}

/// 更新闲置自动锁屏阈值（允许 0=关闭 / 5 / 15 / 30 分钟）并跨窗广播同步
#[tauri::command]
pub fn shell_set_idle_lock_minutes(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    minutes: u32,
) -> Result<ShellSnapshot, String> {
    if !matches!(minutes, 0 | 5 | 15 | 30) {
        return Err("闲置自动锁屏时长仅支持 0（关闭）、5、15 或 30 分钟".to_string());
    }
    let snapshot = state.set_idle_lock_minutes(minutes);
    persist_store_value(&app, KEY_IDLE_LOCK_MINUTES, json!(minutes))?;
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

/// 列出全部已保存的多环境连接配置
#[tauri::command]
pub fn profile_list(state: State<'_, ShellRuntimeState>) -> ProfileRegistryData {
    state.profiles_snapshot()
}

/// 新增或更新多环境连接配置
#[tauri::command]
pub fn profile_save(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    input: SaveConnectionProfileInput,
) -> Result<ProfileRegistryData, String> {
    let updated = state.mutate_profiles(|reg| {
        reg.upsert(input, cfg!(debug_assertions))?;
        Ok::<ProfileRegistryData, String>(reg.clone())
    })?;
    persist_profiles(&app, &updated)?;
    let snapshot = state.snapshot();
    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    Ok(updated)
}

/// 删除指定连接配置并清理其 Keyring 会话槽位
#[tauri::command]
pub fn profile_delete(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    credentials: State<'_, Arc<CredentialVault>>,
    vault_manager: State<'_, VaultManager>,
    profile_id: String,
) -> Result<ProfileRegistryData, String> {
    let was_active = state.active_profile().is_some_and(|p| p.id == profile_id);

    let updated = state.mutate_profiles(|reg| {
        reg.remove(&profile_id);
        reg.clone()
    });
    let _ = credentials.clear_session_token(&profile_id);
    if was_active {
        vault_manager.close_active();
        clear_extension_hub_if_managed(&app);
        let next_status = if updated.active_profile().is_some() {
            AuthStatus::Unauthenticated
        } else {
            AuthStatus::Unconfigured
        };
        let snapshot = state.set_auth_state(next_status, None, false);
        let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    }
    persist_profiles(&app, &updated)?;
    Ok(updated)
}

/// 探活指定后端基址的 `GET /admin/auth/login-config` 能力配置
#[tauri::command]
pub async fn profile_probe(
    state: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    api_base_url: String,
    allow_insecure_http: bool,
) -> Result<Value, DesktopApiError> {
    let normalized =
        validate_api_base_url(&api_base_url, allow_insecure_http, cfg!(debug_assertions))
            .map_err(DesktopApiError::invalid_request)?;
    let device_id = state.device_id();
    let app_version = state.app_version().to_string();
    let accept_language = state.accept_language().to_string();

    gateway
        .probe_login_config(&normalized, &device_id, &app_version, &accept_language)
        .await
}

/// 一键切换当前激活服务端环境，并在存在对应 Keyring 会话时自动恢复该环境会话与物理隔离库
#[tauri::command]
pub async fn profile_switch(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    credentials: State<'_, Arc<CredentialVault>>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault_manager: State<'_, VaultManager>,
    profile_id: String,
) -> Result<ShellSnapshot, String> {
    vault_manager.close_active();
    clear_extension_hub_if_managed(&app);
    let updated = state.mutate_profiles(|reg| {
        reg.set_active(&profile_id)?;
        Ok::<ProfileRegistryData, String>(reg.clone())
    })?;
    persist_profiles(&app, &updated)?;
    state.set_auth_state(AuthStatus::Unauthenticated, None, false);
    bootstrap_active_session(&app, &state, &credentials, &gateway, &vault_manager).await
}

/// 受控站内相对路径 HTTP 代理（仅放行 `/admin/**` 与 `/public/**`，自动注入全部桌面安全头）
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn gateway_request(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault_manager: State<'_, VaultManager>,
    method: String,
    path: String,
    body: Option<Value>,
    anonymous: Option<bool>,
    tenant_header: Option<String>,
) -> Result<Value, DesktopApiError> {
    let parsed_method = match method.trim().to_ascii_uppercase().as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "DELETE" => Method::DELETE,
        "PATCH" => Method::PATCH,
        other => {
            return Err(DesktopApiError::invalid_request(format!(
                "不支持的 HTTP 方法: {other}"
            )));
        }
    };

    let attach_auth = !anonymous.unwrap_or(false);
    let ctx = build_gateway_context(&state, attach_auth, tenant_header)?;
    let (result, triggered_401) = gateway.execute_json(parsed_method, &path, body, &ctx).await;

    if triggered_401 {
        handle_session_expired(&app, &state, &vault_manager, &ctx.profile_id);
    }

    result
}

/// 执行多态登录并在 Rust 侧直接截留 `satoken-admin` 写入 Keyring（前端绝不接触原始令牌）
#[tauri::command]
pub async fn auth_login(
    state: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    payload: Value,
    tenant_header: Option<String>,
) -> Result<SanitizedLoginResult, DesktopApiError> {
    let ctx = build_gateway_context(&state, false, tenant_header)?;
    gateway.login_and_capture_token(payload, &ctx).await
}

/// 拉取 `GET /admin/auth/info` 水合身份快照、持久化缓存并打开 `(profileId, tenantId, userId)` 物理隔离库
#[tauri::command]
pub async fn auth_hydrate_info(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    credentials: State<'_, Arc<CredentialVault>>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault_manager: State<'_, VaultManager>,
) -> Result<AdminProfileSnapshot, DesktopApiError> {
    let ctx = build_gateway_context(&state, true, None)?;
    let (result, triggered_401) = gateway
        .execute_json(Method::GET, "/admin/auth/info", None, &ctx)
        .await;
    if triggered_401 {
        handle_session_expired(&app, &state, &vault_manager, &ctx.profile_id);
    }
    let raw_data = result?;

    let mut profile_info: AdminProfileSnapshot =
        serde_json::from_value(raw_data).map_err(|err| DesktopApiError {
            kind: ApiErrorKind::Http,
            code: None,
            msg: format!("解析用户信息快照失败: {err}"),
            trace_id: None,
            http_status: Some(200),
            details: None,
        })?;
    profile_info.cached_at = unix_epoch_secs();

    let scope = VaultScope {
        profile_id: ctx.profile_id.clone(),
        owner_tenant_id: profile_info.tenant_id.clone(),
        user_id: profile_info.user_id.clone(),
    };
    vault_manager
        .activate(scope)
        .map_err(|err| DesktopApiError::business(500, err, None))?;

    let updated_profiles = state.mutate_profiles(|reg| {
        if let Some(p) = reg.find_mut(&ctx.profile_id) {
            p.last_login_summary = Some(profile_info.clone());
            p.last_bound_identity = Some(LastBoundIdentity {
                owner_tenant_id: profile_info.tenant_id.clone(),
                user_id: profile_info.user_id.clone(),
                recorded_at: profile_info.cached_at,
            });
        }
        reg.clone()
    });
    let _ = persist_profiles(&app, &updated_profiles);

    let pin_enabled = credentials.has_pin_hash(
        &ctx.profile_id,
        &profile_info.tenant_id,
        &profile_info.user_id,
    );
    let snapshot = state.set_auth_state(
        AuthStatus::Authenticated,
        Some(profile_info.clone()),
        pin_enabled,
    );
    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    Ok(profile_info)
}

/// 启动引导或断网重试：自动在线校验会话，网络不可达且持有本地令牌与快照时切入离线受控工作态
#[tauri::command]
pub async fn auth_bootstrap_session(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    credentials: State<'_, Arc<CredentialVault>>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault_manager: State<'_, VaultManager>,
) -> Result<ShellSnapshot, String> {
    bootstrap_active_session(&app, &state, &credentials, &gateway, &vault_manager).await
}

async fn bootstrap_active_session(
    app: &AppHandle,
    state: &ShellRuntimeState,
    credentials: &CredentialVault,
    gateway: &GatewayRuntime,
    vault_manager: &VaultManager,
) -> Result<ShellSnapshot, String> {
    let Some(active) = state.active_profile() else {
        vault_manager.close_active();
        let snapshot = state.set_auth_state(AuthStatus::Unconfigured, None, false);
        let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
        return Ok(snapshot);
    };

    if !credentials.has_session_token(&active.id) {
        vault_manager.close_active();
        let snapshot = state.set_auth_state(AuthStatus::Unauthenticated, None, false);
        let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
        return Ok(snapshot);
    }

    let ctx = GatewayRequestContext {
        profile_id: active.id.clone(),
        api_base_url: active.api_base_url.clone(),
        device_id: state.device_id(),
        app_version: state.app_version().to_string(),
        accept_language: state.accept_language().to_string(),
        tenant_id: active
            .last_login_summary
            .as_ref()
            .map(|s| s.tenant_id.clone())
            .or_else(|| {
                active
                    .last_bound_identity
                    .as_ref()
                    .map(|b| b.owner_tenant_id.clone())
            }),
        user_id: active
            .last_login_summary
            .as_ref()
            .map(|s| s.user_id.clone())
            .or_else(|| {
                active
                    .last_bound_identity
                    .as_ref()
                    .map(|b| b.user_id.clone())
            }),
        attach_auth: true,
    };

    let (res, triggered_401) = gateway
        .execute_json(Method::GET, "/admin/auth/info", None, &ctx)
        .await;

    match res {
        Ok(raw_data) => {
            if let Ok(mut info) = serde_json::from_value::<AdminProfileSnapshot>(raw_data) {
                info.cached_at = unix_epoch_secs();
                let scope = VaultScope {
                    profile_id: active.id.clone(),
                    owner_tenant_id: info.tenant_id.clone(),
                    user_id: info.user_id.clone(),
                };
                vault_manager.activate(scope)?;
                let updated_profiles = state.mutate_profiles(|reg| {
                    if let Some(p) = reg.find_mut(&active.id) {
                        p.last_login_summary = Some(info.clone());
                        p.last_bound_identity = Some(LastBoundIdentity {
                            owner_tenant_id: info.tenant_id.clone(),
                            user_id: info.user_id.clone(),
                            recorded_at: info.cached_at,
                        });
                    }
                    reg.clone()
                });
                let _ = persist_profiles(app, &updated_profiles);
                let pin_enabled =
                    credentials.has_pin_hash(&active.id, &info.tenant_id, &info.user_id);
                let snapshot =
                    state.set_auth_state(AuthStatus::Authenticated, Some(info), pin_enabled);
                let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
                return Ok(snapshot);
            }
            let snapshot = state.set_auth_state(AuthStatus::Unauthenticated, None, false);
            let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
            Ok(snapshot)
        }
        Err(err) if err.kind == ApiErrorKind::Network => {
            if let Some(cached) = active.last_login_summary.clone() {
                let scope = VaultScope {
                    profile_id: active.id.clone(),
                    owner_tenant_id: cached.tenant_id.clone(),
                    user_id: cached.user_id.clone(),
                };
                vault_manager.activate(scope)?;
                let pin_enabled =
                    credentials.has_pin_hash(&active.id, &cached.tenant_id, &cached.user_id);
                let snapshot = state.set_auth_state(AuthStatus::Offline, Some(cached), pin_enabled);
                let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
                return Ok(snapshot);
            }
            vault_manager.close_active();
            let snapshot = state.set_auth_state(AuthStatus::Unauthenticated, None, false);
            let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
            Ok(snapshot)
        }
        Err(err) if err.kind == ApiErrorKind::Unauthorized => {
            if triggered_401 {
                handle_session_expired(app, state, vault_manager, &active.id);
            } else {
                vault_manager.close_active();
                let _ = credentials.clear_session_token(&active.id);
                let snapshot = state.set_auth_state(AuthStatus::Unauthenticated, None, false);
                let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
            }
            Ok(state.snapshot())
        }
        Err(_) => {
            vault_manager.close_active();
            let snapshot = state.set_auth_state(AuthStatus::Unauthenticated, None, false);
            let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
            Ok(snapshot)
        }
    }
}

/// 自助修改当前账号登录密码（`PUT /admin/auth/password`）；成功后立即清理本机令牌并退回登录页
#[tauri::command]
pub async fn auth_update_password(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    credentials: State<'_, Arc<CredentialVault>>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault_manager: State<'_, VaultManager>,
    old_password: String,
    new_password: String,
) -> Result<ShellSnapshot, DesktopApiError> {
    let ctx = build_gateway_context(&state, true, None)?;
    let (res, triggered_401) = gateway
        .execute_json(
            Method::PUT,
            "/admin/auth/password",
            Some(json!({
                "oldPassword": old_password,
                "newPassword": new_password,
            })),
            &ctx,
        )
        .await;

    if triggered_401 {
        handle_session_expired(&app, &state, &vault_manager, &ctx.profile_id);
    }
    res?;

    // 后端改密后强制全端会话失效，本机同步清理令牌、关闭隔离库并退回登录页
    let _ = credentials.clear_session_token(&ctx.profile_id);
    let updated_profiles = state.mutate_profiles(|reg| {
        if let Some(p) = reg.find_mut(&ctx.profile_id) {
            p.last_login_summary = None;
        }
        reg.clone()
    });
    let _ = persist_profiles(&app, &updated_profiles);
    vault_manager.close_active();
    clear_extension_hub_if_managed(&app);
    let snapshot = state.set_auth_state(AuthStatus::Unauthenticated, None, false);
    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    Ok(snapshot)
}

/// 主动注销当前桌面长会话、清空当前 Profile 本地令牌并关闭隔离库（保留 `X-Device-Id` 与设备防伪槽）
#[tauri::command]
pub async fn auth_logout(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    credentials: State<'_, Arc<CredentialVault>>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault_manager: State<'_, VaultManager>,
) -> Result<ShellSnapshot, String> {
    if let Ok(ctx) = build_gateway_context(&state, true, None) {
        if credentials.has_session_token(&ctx.profile_id) {
            let _ = gateway
                .execute_json(Method::POST, "/admin/auth/logout", None, &ctx)
                .await;
        }
        let _ = credentials.clear_session_token(&ctx.profile_id);
        let updated_profiles = state.mutate_profiles(|reg| {
            if let Some(p) = reg.find_mut(&ctx.profile_id) {
                p.last_login_summary = None;
            }
            reg.clone()
        });
        let _ = persist_profiles(&app, &updated_profiles);
    }

    vault_manager.close_active();
    clear_extension_hub_if_managed(&app);
    let next_status = if state.active_profile().is_some() {
        AuthStatus::Unauthenticated
    } else {
        AuthStatus::Unconfigured
    };
    let snapshot = state.set_auth_state(next_status, None, false);
    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    Ok(snapshot)
}

/// 开启或修改当前登录账号的 6 位离线快捷 PIN
#[tauri::command]
pub fn pin_configure(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    credentials: State<'_, Arc<CredentialVault>>,
    pin_manager: State<'_, PinLockManager>,
    current_pin: Option<String>,
    new_pin: String,
) -> Result<ShellSnapshot, String> {
    let (profile_id, tenant_id, user_id) = active_identity_tuple(&state)?;
    pin_manager.configure_pin(
        &credentials,
        &profile_id,
        &tenant_id,
        &user_id,
        current_pin.as_deref(),
        &new_pin,
    )?;
    let snapshot = state.set_pin_state(true, false);
    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    Ok(snapshot)
}

/// 核验当前 6 位 PIN 后关闭本机快捷 PIN 锁屏
#[tauri::command]
pub fn pin_disable(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    credentials: State<'_, Arc<CredentialVault>>,
    pin_manager: State<'_, PinLockManager>,
    current_pin: String,
) -> Result<ShellSnapshot, String> {
    let (profile_id, tenant_id, user_id) = active_identity_tuple(&state)?;
    pin_manager.disable_pin(
        &credentials,
        &profile_id,
        &tenant_id,
        &user_id,
        &current_pin,
    )?;
    let snapshot = state.set_pin_state(false, false);
    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    Ok(snapshot)
}

/// 立即进入本机 PIN 锁屏遮蔽态并广播全窗口同步暂停敏感采集
#[tauri::command]
pub fn pin_lock_now(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    credentials: State<'_, Arc<CredentialVault>>,
) -> Result<ShellSnapshot, String> {
    let (profile_id, tenant_id, user_id) = active_identity_tuple(&state)?;
    if !credentials.has_pin_hash(&profile_id, &tenant_id, &user_id) {
        return Err("请先在「设置 - 安全与锁屏」启用 6 位本机快捷 PIN".to_string());
    }
    let snapshot = state.set_pin_state(true, true);
    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    Ok(snapshot)
}

/// 离线验证 6 位 PIN 解锁；连错 5 次清空本机令牌与 PIN 退回登录页并保留离线隔离库
#[tauri::command]
pub fn pin_unlock(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    credentials: State<'_, Arc<CredentialVault>>,
    pin_manager: State<'_, PinLockManager>,
    vault_manager: State<'_, VaultManager>,
    pin: String,
) -> Result<PinUnlockResponse, String> {
    let (profile_id, tenant_id, user_id) = active_identity_tuple(&state)?;
    let outcome =
        pin_manager.verify_unlock(&credentials, &profile_id, &tenant_id, &user_id, &pin)?;

    let snapshot = if outcome.unlocked {
        state.set_pin_state(true, false)
    } else if outcome.wiped_session {
        vault_manager.close_active();
        clear_extension_hub_if_managed(&app);
        let updated_profiles = state.mutate_profiles(|reg| {
            if let Some(p) = reg.find_mut(&profile_id) {
                p.last_login_summary = None;
            }
            reg.clone()
        });
        let _ = persist_profiles(&app, &updated_profiles);
        state.set_auth_state(AuthStatus::Unauthenticated, None, false)
    } else {
        state.snapshot()
    };

    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    Ok(PinUnlockResponse {
        unlocked: outcome.unlocked,
        attempts_remaining: outcome.attempts_remaining,
        wiped_session: outcome.wiped_session,
        snapshot,
    })
}

/// 锁屏覆层「忘记 PIN？重新登录并重置」逃生口（清空令牌与 PIN，保留离线隔离库）
#[tauri::command]
pub fn pin_forgot_reset(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    credentials: State<'_, Arc<CredentialVault>>,
    pin_manager: State<'_, PinLockManager>,
    vault_manager: State<'_, VaultManager>,
) -> Result<ShellSnapshot, String> {
    if let Ok((profile_id, tenant_id, user_id)) = active_identity_tuple(&state) {
        pin_manager.forgot_pin_reset(&credentials, &profile_id, &tenant_id, &user_id);
        let updated_profiles = state.mutate_profiles(|reg| {
            if let Some(p) = reg.find_mut(&profile_id) {
                p.last_login_summary = None;
            }
            reg.clone()
        });
        let _ = persist_profiles(&app, &updated_profiles);
    }
    vault_manager.close_active();
    clear_extension_hub_if_managed(&app);
    let next_status = if state.active_profile().is_some() {
        AuthStatus::Unauthenticated
    } else {
        AuthStatus::Unconfigured
    };
    let snapshot = state.set_auth_state(next_status, None, false);
    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    Ok(snapshot)
}

/// 读取跨窗口扩展角标与托盘摘要当前快照
#[tauri::command]
pub fn ext_hub_get_snapshot(hub: State<'_, ExtensionRuntimeHub>) -> ExtensionHubSnapshot {
    hub.snapshot()
}

/// 更新指定扩展（或子键）角标计数并广播至全部存活窗口及系统托盘提示
#[tauri::command]
pub fn ext_hub_set_badge(
    app: AppHandle,
    hub: State<'_, ExtensionRuntimeHub>,
    extension_id: String,
    count: u32,
) -> ExtensionHubSnapshot {
    let snapshot = hub.set_badge(&extension_id, count);
    broadcast_extension_hub(&app, &snapshot);
    snapshot
}

/// 更新指定扩展的托盘轻量动态摘要列表并广播至全部存活窗口
#[tauri::command]
pub fn ext_hub_set_tray_feed(
    app: AppHandle,
    hub: State<'_, ExtensionRuntimeHub>,
    extension_id: String,
    items: Vec<ExtensionTrayFeedItem>,
) -> ExtensionHubSnapshot {
    let snapshot = hub.set_tray_feed(&extension_id, items);
    broadcast_extension_hub(&app, &snapshot);
    snapshot
}

/// 唤起并聚焦主窗，同步滑出右侧统一「传输与任务抽屉」并聚焦目标页签/条目
#[tauri::command]
pub fn window_open_drawer(
    app: AppHandle,
    tab_id: Option<String>,
    focus_id: Option<String>,
) -> Result<(), String> {
    let _ = hide_auxiliary_window(&app, TRAY_POPOVER_WINDOW_LABEL);
    let _ = hide_auxiliary_window(&app, SPOTLIGHT_WINDOW_LABEL);
    focus_main_window(&app)?;
    let _ = app.emit(
        EVENT_DRAWER_OPEN,
        json!({
            "tabId": tab_id,
            "focusId": focus_id,
        }),
    );
    Ok(())
}

/// 一键导出脱敏诊断排障包（`.zip`）
#[tauri::command]
pub fn diagnostics_export_zip(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    file_path: String,
) -> Result<DiagnosticsExportResult, String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("导出路径不能为空".to_string());
    }
    let snapshot = state.snapshot();
    let active_profile = state.active_profile();
    let summary = DiagnosticsSummary {
        app_version: snapshot.app_version,
        platform: snapshot.platform,
        arch: snapshot.arch,
        keyring_mode: format!("{:?}", snapshot.keyring_mode),
        auth_status: format!("{:?}", snapshot.auth_status),
        active_profile_name: active_profile.as_ref().map(|p| p.name.clone()),
        active_api_base_url: active_profile.as_ref().map(|p| p.api_base_url.clone()),
        allow_insecure_http: active_profile.is_some_and(|p| p.allow_insecure_http),
        device_id: snapshot.device_id,
        close_behavior: format!("{:?}", snapshot.close_behavior),
        pin_enabled: snapshot.pin_enabled,
        idle_lock_minutes: snapshot.idle_lock_minutes,
        enabled_extensions: snapshot
            .current_user
            .map(|u| u.enabled_extensions)
            .unwrap_or_default(),
        exported_at_epoch_secs: unix_epoch_secs(),
    };

    let log_dir = app.path().app_log_dir().ok();
    export_sanitized_diagnostics_zip(Path::new(trimmed), log_dir.as_deref(), &summary)
}

/// 手动重置本机持久终端指纹 `X-Device-Id`（仅作为 `129011` 等场景逃生口，常规登出保持不变）
#[tauri::command]
pub fn device_reset_id(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
) -> Result<ShellSnapshot, String> {
    let next_id = generate_device_id();
    persist_device_id(&app, &next_id)?;
    let snapshot = state.set_device_id(next_id);
    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    Ok(snapshot)
}

/// 敏感内容写入系统剪贴板并登记一次性 SHA-256 豁免（专供 MFA 恢复码复制，防止落盘剪贴板历史）
#[tauri::command]
pub fn clipboard_write_sensitive(
    app: AppHandle,
    exemption: State<'_, SensitiveClipboardExemption>,
    text: String,
) -> Result<(), String> {
    if text.is_empty() {
        return Err("待复制的敏感内容不能为空".to_string());
    }
    exemption.register_text(&text);
    if app.clipboard().write_secret(&text).is_ok() {
        return Ok(());
    }
    app.clipboard()
        .write_text(text)
        .map_err(|err| format!("写入系统剪贴板失败: {err}"))
}

/// 查询当前登录态隔离库内的本地剪贴板历史（支持中文 FTS5 trigram 与 1~2 字符短词双路由检索）
#[tauri::command]
pub fn clipboard_list(
    state: State<'_, ShellRuntimeState>,
    vault_manager: State<'_, VaultManager>,
    query: Option<ClipboardQueryInput>,
) -> Result<ClipboardListResponse, String> {
    let q = query.unwrap_or_default();
    let paused = state.is_clipboard_paused();
    if !vault_manager.has_active() {
        return Ok(ClipboardListResponse {
            items: Vec::new(),
            total_count: 0,
            paused,
        });
    }
    let (items, total_count) =
        vault_manager.with_active(|vault| query_clipboard_items(vault, &q))?;
    Ok(ClipboardListResponse {
        items,
        total_count,
        paused,
    })
}

/// 切换剪贴板历史条目置顶状态（置顶项永不被 500 条 FIFO 自动淘汰）
#[tauri::command]
pub fn clipboard_toggle_pin(
    app: AppHandle,
    vault_manager: State<'_, VaultManager>,
    id: String,
    pinned: bool,
) -> Result<ClipboardItemVO, String> {
    let updated =
        vault_manager.with_active(|vault| set_clipboard_item_pinned(vault, &id, pinned))?;
    let _ = app.emit(EVENT_CLIPBOARD_CHANGED, ());
    Ok(updated)
}

/// 删除单条剪贴板历史并物理清理无引用的本地图片缓存
#[tauri::command]
pub fn clipboard_delete_item(
    app: AppHandle,
    vault_manager: State<'_, VaultManager>,
    id: String,
) -> Result<bool, String> {
    let deleted = vault_manager.with_active(|vault| delete_clipboard_item(vault, &id))?;
    if deleted {
        let _ = app.emit(EVENT_CLIPBOARD_CHANGED, ());
    }
    Ok(deleted)
}

/// 清空当前隔离库全部剪贴板历史并同步清空 `clipboard_blobs/` 目录
#[tauri::command]
pub fn clipboard_clear_all(
    app: AppHandle,
    vault_manager: State<'_, VaultManager>,
) -> Result<usize, String> {
    let deleted = vault_manager.with_active(clear_clipboard_history)?;
    let _ = app.emit(EVENT_CLIPBOARD_CHANGED, ());
    Ok(deleted)
}

/// 一键切换本地剪贴板隐私暂停记录状态并广播至全部窗口
#[tauri::command]
pub fn clipboard_set_paused(
    app: AppHandle,
    state: State<'_, ShellRuntimeState>,
    paused: bool,
) -> Result<ShellSnapshot, String> {
    let snapshot = state.set_clipboard_paused(paused);
    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    let _ = app.emit(EVENT_CLIPBOARD_CHANGED, ());
    Ok(snapshot)
}

/// 将指定本地剪贴板历史条目（文本/代码/图片）一键回写系统剪贴板并登记一次性豁免防重入
#[tauri::command]
pub fn clipboard_write_item(
    app: AppHandle,
    vault_manager: State<'_, VaultManager>,
    exemption: State<'_, SensitiveClipboardExemption>,
    id: String,
) -> Result<(), String> {
    let payload = vault_manager.with_active(|vault| load_item_for_restore(vault, &id))?;
    match payload {
        ClipboardRestorePayload::Text { text, content_hash } => {
            exemption.register_hash(&content_hash);
            app.clipboard()
                .write_text(text)
                .map_err(|err| format!("回写文本至系统剪贴板失败: {err}"))
        }
        ClipboardRestorePayload::Image {
            rgba,
            width,
            height,
            content_hash,
        } => {
            exemption.register_hash(&content_hash);
            let image = tauri::image::Image::new_owned(rgba, width, height);
            app.clipboard()
                .write_image(&image)
                .map_err(|err| format!("回写图片至系统剪贴板失败: {err}"))
        }
    }
}

/// 读取当前隔离库中指定剪贴板图片条目的 Base64 Data URL 缩略预览
#[tauri::command]
pub fn clipboard_read_image_data_url(
    vault_manager: State<'_, VaultManager>,
    id: String,
) -> Result<String, String> {
    vault_manager.with_active(|vault| read_clipboard_image_data_url(vault, &id))
}

fn close_capture_overlay_window(app: &AppHandle) {
    if let Some(overlay) = app.get_webview_window(CAPTURE_OVERLAY_LABEL) {
        let _ = overlay.close();
    }
}

/// 触发当前鼠标所在屏单窗冻结抓帧并在目标显示器弹出无边框置顶 `capture-overlay` 覆盖窗
#[tauri::command]
pub async fn capture_start(
    app: AppHandle,
    capture_state: State<'_, CaptureSessionState>,
) -> Result<CaptureSessionMeta, CaptureError> {
    #[cfg(target_os = "macos")]
    if !tauri_plugin_macos_permissions::check_screen_recording_permission().await {
        return Err(CaptureError::macos_permission_denied());
    }

    let (cursor_x, cursor_y) = app
        .cursor_position()
        .map(|pos| (pos.x.round() as i32, pos.y.round() as i32))
        .unwrap_or((0, 0));

    close_capture_overlay_window(&app);

    let (monitor, png_bytes) = tauri::async_runtime::spawn_blocking(move || {
        use super::capture::CaptureBackend as _;
        let backend = XcapCaptureBackend;
        backend.check_permission()?;
        backend.capture_monitor_at(cursor_x, cursor_y)
    })
    .await
    .map_err(|err| CaptureError::capture_failed(format!("抓帧后台任务异常中止: {err}")))??;

    let meta = capture_state.store_captured_frame(monitor, png_bytes)?;

    let route = format!("index.html#/capture-overlay?id={}", meta.capture_id);
    let overlay =
        WebviewWindowBuilder::new(&app, CAPTURE_OVERLAY_LABEL, WebviewUrl::App(route.into()))
            .title(format!("{APP_SHORT_NAME} Capture"))
            .position(f64::from(meta.monitor.x), f64::from(meta.monitor.y))
            .inner_size(
                f64::from(meta.monitor.logical_width),
                f64::from(meta.monitor.logical_height),
            )
            .decorations(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .shadow(false)
            .focused(true)
            .visible(true)
            .build()
            .map_err(|err| {
                capture_state.release_session(Some(&meta.capture_id));
                CaptureError::capture_failed(format!("创建截屏标注覆盖窗失败: {err}"))
            })?;

    let app_for_cleanup = app.clone();
    let cleanup_id = meta.capture_id.clone();
    overlay.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let state = app_for_cleanup.state::<CaptureSessionState>();
            state.release_session(Some(&cleanup_id));
        }
    });

    Ok(meta)
}

/// 读取当前截屏会话的显示器与缩放元数据（不含图像字节）
#[tauri::command]
pub fn capture_get_session(
    capture_state: State<'_, CaptureSessionState>,
) -> Option<CaptureSessionMeta> {
    capture_state.active_meta()
}

/// 通过 Tauri v2 原生 `tauri::ipc::Response` 二进制字节流直传冻结帧 PNG（零 Base64 JSON 序列化）
#[tauri::command]
pub fn capture_get_frame_bytes(
    capture_state: State<'_, CaptureSessionState>,
    capture_id: String,
) -> Result<tauri::ipc::Response, CaptureError> {
    let bytes = capture_state.get_frame_bytes(&capture_id)?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// 将裁剪标注合成后的 PNG 写入系统剪贴板、销毁覆盖窗并立即释放冻结帧内存
#[tauri::command]
pub fn capture_copy_png(
    app: AppHandle,
    capture_state: State<'_, CaptureSessionState>,
    png_bytes: Vec<u8>,
    capture_id: Option<String>,
) -> Result<(), CaptureError> {
    let (rgba, width, height) =
        decode_png_to_rgba(&png_bytes).map_err(CaptureError::capture_failed)?;
    let image = tauri::image::Image::new_owned(rgba, width, height);
    app.clipboard()
        .write_image(&image)
        .map_err(|err| CaptureError::capture_failed(format!("写入系统剪贴板失败: {err}")))?;
    capture_state.release_session(capture_id.as_deref());
    close_capture_overlay_window(&app);
    Ok(())
}

/// 将裁剪标注合成后的 PNG 另存至用户选定路径、销毁覆盖窗并立即释放冻结帧内存
#[tauri::command]
pub fn capture_save_png(
    app: AppHandle,
    capture_state: State<'_, CaptureSessionState>,
    file_path: String,
    png_bytes: Vec<u8>,
    capture_id: Option<String>,
) -> Result<usize, CaptureError> {
    let written = save_captured_png(&file_path, &png_bytes)?;
    capture_state.release_session(capture_id.as_deref());
    close_capture_overlay_window(&app);
    Ok(written)
}

/// 取消或结束截屏：立即释放冻结帧内存并销毁 `capture-overlay` 窗口
#[tauri::command]
pub fn capture_cancel(
    app: AppHandle,
    capture_state: State<'_, CaptureSessionState>,
    capture_id: Option<String>,
) -> Result<(), String> {
    capture_state.release_session(capture_id.as_deref());
    close_capture_overlay_window(&app);
    Ok(())
}

/// macOS 一键请求录屏权限并跳转「系统设置 ➔ 隐私与安全性 ➔ 录屏与系统录音」
#[tauri::command]
pub async fn capture_open_screen_recording_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        tauri_plugin_macos_permissions::request_screen_recording_permission().await;
        let _ = std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
            .spawn();
    }
    Ok(())
}

/// 唤起并聚焦主工作台窗口，可选同时导航至站内路由（如 `/main/settings`）
#[tauri::command]
pub fn window_focus_main(app: AppHandle, route: Option<String>) -> Result<(), String> {
    let _ = hide_auxiliary_window(&app, TRAY_POPOVER_WINDOW_LABEL);
    let _ = hide_auxiliary_window(&app, SPOTLIGHT_WINDOW_LABEL);
    focus_main_window(&app)?;
    if let Some(path) = route
        .as_deref()
        .map(str::trim)
        .filter(|p| p.starts_with('/'))
    {
        let _ = app.emit(EVENT_NAVIGATE, path);
    }
    Ok(())
}

/// 在当前鼠标所在屏居中唤出或隐藏预热 `Spotlight` 浮窗
#[tauri::command]
pub fn window_toggle_spotlight(app: AppHandle) -> Result<(), String> {
    let _ = hide_auxiliary_window(&app, TRAY_POPOVER_WINDOW_LABEL);
    toggle_spotlight_on_cursor_monitor(&app)
}

/// 隐藏预热 `Spotlight` 浮窗（绝不销毁以保持瞬时唤醒）
#[tauri::command]
pub fn window_hide_spotlight(app: AppHandle) -> Result<(), String> {
    hide_auxiliary_window(&app, SPOTLIGHT_WINDOW_LABEL)
}

/// 隐藏预热系统托盘弹层
#[tauri::command]
pub fn window_hide_tray_popover(app: AppHandle) -> Result<(), String> {
    hide_auxiliary_window(&app, TRAY_POPOVER_WINDOW_LABEL)
}

/// 列出全部 3 组全局快捷键当前绑定与系统注册态（`registered | conflict | unsupported`）
#[tauri::command]
pub fn shortcuts_list(registry: State<'_, GlobalShortcutRegistry>) -> Vec<ShortcutBindingVO> {
    registry.list()
}

/// 改绑指定全局快捷键并持久化至非敏感偏好存储
#[tauri::command]
pub fn shortcuts_rebind(
    app: AppHandle,
    registry: State<'_, GlobalShortcutRegistry>,
    action: ShortcutAction,
    accelerator: String,
) -> Result<Vec<ShortcutBindingVO>, String> {
    let registrar = TauriShortcutRegistrar::new(&app);
    let updated = registry.rebind(action, &accelerator, &registrar)?;
    persist_store_value(&app, KEY_SHORTCUTS, json!(registry.to_persisted()))?;
    Ok(updated)
}

/// 一键恢复全部 3 组全局快捷键为默认组合并重新注册
#[tauri::command]
pub fn shortcuts_reset_defaults(
    app: AppHandle,
    registry: State<'_, GlobalShortcutRegistry>,
) -> Result<Vec<ShortcutBindingVO>, String> {
    let registrar = TauriShortcutRegistrar::new(&app);
    let updated = registry.reset_defaults(&registrar);
    persist_store_value(&app, KEY_SHORTCUTS, json!(registry.to_persisted()))?;
    Ok(updated)
}

/// 列出全部 Web 后台快捷书签（内置 3 项 + 员工本地自定义书签）
#[tauri::command]
pub fn bookmarks_list(store: State<'_, WebBookmarkStore>) -> Vec<WebBookmark> {
    store.list_all()
}

/// 新增或更新自定义 Web 后台快捷书签（严格校验路径无 `satoken-admin`）
#[tauri::command]
pub fn bookmarks_save(
    app: AppHandle,
    store: State<'_, WebBookmarkStore>,
    input: SaveWebBookmarkInput,
) -> Result<Vec<WebBookmark>, String> {
    let updated = store.upsert(input)?;
    persist_store_value(&app, KEY_WEB_BOOKMARKS, json!(store.custom_snapshot()))?;
    Ok(updated)
}

/// 删除指定自定义 Web 后台书签（内置默认书签受保护不可删除）
#[tauri::command]
pub fn bookmarks_delete(
    app: AppHandle,
    store: State<'_, WebBookmarkStore>,
    id: String,
) -> Result<Vec<WebBookmark>, String> {
    let updated = store.delete(&id)?;
    persist_store_value(&app, KEY_WEB_BOOKMARKS, json!(store.custom_snapshot()))?;
    Ok(updated)
}

/// 优雅退出整个桌面应用进程（供托盘弹层退出动作调用）
#[tauri::command]
pub fn app_quit(app: AppHandle) {
    app.exit(0);
}

/// 将 MFA 首绑一次性 8 组恢复码安全另存为纯文本 `.txt` 文件
#[tauri::command]
pub fn auth_save_recovery_codes_txt(file_path: String, codes: Vec<String>) -> Result<(), String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("保存路径不能为空".to_string());
    }
    let path = Path::new(trimmed);
    let is_txt = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("txt"));
    if !is_txt {
        return Err("紧急恢复码文件仅允许保存为 .txt 纯文本格式".to_string());
    }
    if codes.is_empty() {
        return Err("恢复码列表为空，无法保存".to_string());
    }

    let mut content = format!("{APP_DISPLAY_NAME} — MFA 一次性紧急恢复码\n");
    content.push_str("请妥善离线保管，每组恢复码仅可使用一次。\n");
    content.push_str("========================================\n");
    for (idx, code) in codes.iter().enumerate() {
        let _ = writeln!(content, "{:02}. {}", idx + 1, code.trim());
    }

    fs::write(path, content).map_err(|err| format!("写入恢复码文件失败: {err}"))
}
