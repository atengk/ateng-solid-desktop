//! 桌面主窗壳、连接配置、托管网关与多态认证 Tauri Command 集合。
//!
//! 所有涉及 `satoken-admin` 令牌的读写均封装在 Rust 侧 `CredentialVault` + `GatewayRuntime` 中，
//! 任意 Command 返回值均严格剥离明文令牌，确保凭据零入 WebView。
//!
//! @author Ateng
//! @since 2026-12-30

use std::fmt::Write as _;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use reqwest::Method;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_store::StoreExt;

use super::brand::{
    EVENT_SESSION_EXPIRED, EVENT_STATE_CHANGED, MAIN_WINDOW_LABEL, PREFERENCES_STORE_FILE,
};
use super::clipboard_guard::SensitiveClipboardExemption;
use super::device::{generate_device_id, is_valid_device_id};
use super::gateway::{
    ApiErrorKind, DesktopApiError, GatewayRequestContext, GatewayRuntime, SanitizedLoginResult,
};
use super::profile::{
    build_default_dev_profile, validate_api_base_url, AdminProfileSnapshot, ProfileRegistryData,
    SaveConnectionProfileInput,
};
use super::secrets::CredentialVault;
use super::state::{AuthStatus, LocaleMode, ShellRuntimeState, ShellSnapshot, ThemeMode};
use super::vault::{VaultManager, VaultScope};

const KEY_THEME_MODE: &str = "themeMode";
const KEY_LOCALE_MODE: &str = "localeMode";
const KEY_DEVICE_ID: &str = "deviceId";
const KEY_PROFILES: &str = "connectionProfiles";

/// 启动阶段从非敏 Store 恢复主题、语言、持久 `X-Device-Id` 与连接配置集合
pub fn load_persisted_shell_data(
    app: &AppHandle,
) -> (ThemeMode, LocaleMode, String, ProfileRegistryData) {
    let Ok(store) = app.store(PREFERENCES_STORE_FILE) else {
        let mut profiles = ProfileRegistryData::default();
        if cfg!(debug_assertions) {
            let dev_profile = build_default_dev_profile();
            profiles.active_profile_id = Some(dev_profile.id.clone());
            profiles.profiles.push(dev_profile);
        }
        return (
            ThemeMode::System,
            LocaleMode::System,
            generate_device_id(),
            profiles,
        );
    };

    let theme_mode = store
        .get(KEY_THEME_MODE)
        .and_then(|value| serde_json::from_value::<ThemeMode>(value).ok())
        .unwrap_or(ThemeMode::System);

    let locale_mode = store
        .get(KEY_LOCALE_MODE)
        .and_then(|value| serde_json::from_value::<LocaleMode>(value).ok())
        .unwrap_or(LocaleMode::System);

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

    if dirty {
        let _ = store.save();
    }

    (theme_mode, locale_mode, device_id, profiles)
}

fn persist_profiles(app: &AppHandle, profiles: &ProfileRegistryData) -> Result<(), String> {
    let store = app
        .store(PREFERENCES_STORE_FILE)
        .map_err(|err| format!("无法打开偏好存储文件: {err}"))?;
    store.set(KEY_PROFILES, json!(profiles));
    store
        .save()
        .map_err(|err| format!("持久化连接配置失败: {err}"))
}

fn persist_device_id(app: &AppHandle, device_id: &str) -> Result<(), String> {
    let store = app
        .store(PREFERENCES_STORE_FILE)
        .map_err(|err| format!("无法打开偏好存储文件: {err}"))?;
    store.set(KEY_DEVICE_ID, json!(device_id));
    store
        .save()
        .map_err(|err| format!("持久化终端指纹失败: {err}"))
}

fn unix_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn build_gateway_context(
    shell_state: &ShellRuntimeState,
    attach_auth: bool,
    tenant_header: Option<String>,
) -> Result<GatewayRequestContext, DesktopApiError> {
    let Some(profile) = shell_state.active_profile() else {
        return Err(DesktopApiError::invalid_request(
            "尚未配置并激活任何服务端连接环境",
        ));
    };

    // 登录态严格锁定归属租户，匿名态允许透传显式租户头
    let tenant_id = if attach_auth {
        shell_state
            .current_user()
            .map(|u| u.tenant_id)
            .or(tenant_header)
    } else {
        tenant_header
    };

    Ok(GatewayRequestContext {
        profile_id: profile.id,
        api_base_url: profile.api_base_url,
        device_id: shell_state.device_id(),
        app_version: shell_state.app_version().to_string(),
        accept_language: shell_state.accept_language().to_string(),
        tenant_id,
        attach_auth,
    })
}

fn handle_session_expired(
    app: &AppHandle,
    shell_state: &ShellRuntimeState,
    vault_manager: &VaultManager,
    expired_profile_id: &str,
) {
    vault_manager.close_active();

    let updated_profiles = shell_state.mutate_profiles(|reg| {
        if let Some(profile) = reg.find_mut(expired_profile_id) {
            profile.last_login_summary = None;
        }
        reg.clone()
    });
    let _ = persist_profiles(app, &updated_profiles);

    let is_active = updated_profiles.active_profile_id.as_deref() == Some(expired_profile_id);
    if is_active {
        let snapshot = shell_state.set_auth_state(AuthStatus::Unauthenticated, None);
        let _ = app.emit(
            EVENT_SESSION_EXPIRED,
            json!({ "profileId": expired_profile_id }),
        );
        let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    }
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
        let next_status = if updated.active_profile().is_some() {
            AuthStatus::Unauthenticated
        } else {
            AuthStatus::Unconfigured
        };
        let snapshot = state.set_auth_state(next_status, None);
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
    let updated = state.mutate_profiles(|reg| {
        reg.set_active(&profile_id)?;
        Ok::<ProfileRegistryData, String>(reg.clone())
    })?;
    persist_profiles(&app, &updated)?;
    state.set_auth_state(AuthStatus::Unauthenticated, None);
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

    // 激活当前身份三元组对应的物理隔离库
    let scope = VaultScope {
        profile_id: ctx.profile_id.clone(),
        owner_tenant_id: profile_info.tenant_id.clone(),
        user_id: profile_info.user_id.clone(),
    };
    vault_manager
        .activate(scope)
        .map_err(|err| DesktopApiError::business(500, err, None))?;

    // 将非敏感身份快照落盘到当前 Profile，供断网冷启动进入离线受控工作态
    let updated_profiles = state.mutate_profiles(|reg| {
        if let Some(p) = reg.find_mut(&ctx.profile_id) {
            p.last_login_summary = Some(profile_info.clone());
        }
        reg.clone()
    });
    let _ = persist_profiles(&app, &updated_profiles);

    let snapshot = state.set_auth_state(AuthStatus::Authenticated, Some(profile_info.clone()));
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
        let snapshot = state.set_auth_state(AuthStatus::Unconfigured, None);
        let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
        return Ok(snapshot);
    };

    if !credentials.has_session_token(&active.id) {
        vault_manager.close_active();
        let snapshot = state.set_auth_state(AuthStatus::Unauthenticated, None);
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
            .map(|s| s.tenant_id.clone()),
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
                    }
                    reg.clone()
                });
                let _ = persist_profiles(app, &updated_profiles);
                let snapshot = state.set_auth_state(AuthStatus::Authenticated, Some(info));
                let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
                return Ok(snapshot);
            }
            let snapshot = state.set_auth_state(AuthStatus::Unauthenticated, None);
            let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
            Ok(snapshot)
        }
        Err(err) if err.kind == ApiErrorKind::Network => {
            // 断网冷启动且持有本机令牌与上次非敏身份快照 -> 允许进入离线受控工作态
            if let Some(cached) = active.last_login_summary.clone() {
                let scope = VaultScope {
                    profile_id: active.id.clone(),
                    owner_tenant_id: cached.tenant_id.clone(),
                    user_id: cached.user_id.clone(),
                };
                vault_manager.activate(scope)?;
                let snapshot = state.set_auth_state(AuthStatus::Offline, Some(cached));
                let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
                return Ok(snapshot);
            }
            vault_manager.close_active();
            let snapshot = state.set_auth_state(AuthStatus::Unauthenticated, None);
            let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
            Ok(snapshot)
        }
        Err(err) if err.kind == ApiErrorKind::Unauthorized => {
            if triggered_401 {
                handle_session_expired(app, state, vault_manager, &active.id);
            } else {
                vault_manager.close_active();
                let _ = credentials.clear_session_token(&active.id);
                let snapshot = state.set_auth_state(AuthStatus::Unauthenticated, None);
                let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
            }
            Ok(state.snapshot())
        }
        Err(_) => {
            vault_manager.close_active();
            let snapshot = state.set_auth_state(AuthStatus::Unauthenticated, None);
            let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
            Ok(snapshot)
        }
    }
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
    let next_status = if state.active_profile().is_some() {
        AuthStatus::Unauthenticated
    } else {
        AuthStatus::Unconfigured
    };
    let snapshot = state.set_auth_state(next_status, None);
    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    Ok(snapshot)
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
    app.clipboard()
        .write_text(text)
        .map_err(|err| format!("写入系统剪贴板失败: {err}"))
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

    let mut content = String::from("Ateng Solid Desktop — MFA 一次性紧急恢复码\n");
    content.push_str("请妥善离线保管，每组恢复码仅可使用一次。\n");
    content.push_str("========================================\n");
    for (idx, code) in codes.iter().enumerate() {
        let _ = writeln!(content, "{:02}. {}", idx + 1, code.trim());
    }

    fs::write(path, content).map_err(|err| format!("写入恢复码文件失败: {err}"))
}
