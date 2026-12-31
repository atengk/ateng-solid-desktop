//! `ext-desktop` 官方桌面扩展原生运行时模块：
//! 1. **三维设备防伪凭据与认证心跳状态机**：登录水合后立即上报并按 5 分钟静默轮询
//!    `POST /admin/ext/desktop/devices/heartbeat`，截留一次性 `deviceSecret` 连同 `deviceRecordId`
//!    写入按 `(profileId, ownerTenantId, userId)` 隔离的 Keyring 槽位（前端零接触明文密钥）；
//! 2. **`129009`/`129010`/`129011` 状态机与 `401 ➔ 129010` 远程擦除闭环**：
//!    - `129009`（已吊销）：清当前会话退回登录页，保留本地离线隔离库并广播吊销原因；
//!    - `129010`（待擦除）：关闭并物理粉碎仅对应 `(profileId, ownerTenantId, userId)` 的离线隔离库、
//!      清理该账号会话令牌 / 本机快捷 PIN / 设备防伪凭据，经 `WIPE_ACK` HMAC-SHA256 签名上报审计回执
//!      （网络异常时暂存最小待补发队列并在恢复联网时自动补发一次后清除），保留本机 `X-Device-Id`；
//!    - `129011`（已擦除）：清会话退回登录页并通知前端高亮「重置本机终端指纹」逃生按钮；
//! 3. **双轨动态更新与三档签名降级**：
//!    - 策略感知轨：冷启动（含未登录态）、切环境与切通道调用匿名 `/public/ext/desktop/updates/{channel}/{target}/{arch}/{currentVersion}/policy`，
//!      与心跳轻量策略合并驱动顶栏微标（`OPTIONAL`）与全屏强更阻断覆层（`FORCE`）；
//!    - 安装执行轨：仅当构建期嵌入有效非占位 Ed25519 公钥且当前平台分发形态支持静默自更新
//!      （Windows NSIS / macOS `.app` / Linux AppImage）时，运行期按当前激活连接配置与通道动态构造端点执行
//!      `tauri-plugin-updater` 验签下载安装并重启；无公钥开源包或 Linux `.deb` 自动降级为安全浏览器下载链接。
//!
//! @author Ateng
//! @since 2026-12-30

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_store::StoreExt;
use tauri_plugin_updater::UpdaterExt;
use url::Url;
use uuid::Uuid;

use crate::core::brand::{
    EVENT_EXT_DESKTOP_SECURITY_NOTICE, EVENT_EXT_DESKTOP_UPDATE_POLICY,
    EVENT_EXT_DESKTOP_UPDATE_PROGRESS, EVENT_STATE_CHANGED, PREFERENCES_STORE_FILE,
};
use crate::core::commands::{
    build_gateway_context, handle_session_expired, persist_profiles, persist_store_value,
};
use crate::core::gateway::{
    DesktopApiError, GatewayRequestContext, GatewayRuntime, UnauthorizedContext,
};
use crate::core::secrets::{CredentialVault, DeviceProofCredential};
use crate::core::state::{AuthStatus, ShellRuntimeState};
use crate::core::vault::{VaultManager, VaultScope};

// ==================== 常量与错误码定义 ====================

/// 后端 `ext-desktop` 锁定业务错误码（与 `ExtDesktopResultCode.java` 1:1 对齐）
pub const CODE_DEVICE_REVOKED: i64 = 129009;
pub const CODE_DEVICE_WIPE_REQUIRED: i64 = 129010;
pub const CODE_DEVICE_ALREADY_WIPED: i64 = 129011;
pub const CODE_DEVICE_PROOF_INVALID: i64 = 129012;

/// 匿名防伪签名动作前缀（与后端 `DesktopProofAction` 1:1 对齐）
pub const PROOF_ACTION_WIPE_CHECK: &str = "WIPE_CHECK";
pub const PROOF_ACTION_WIPE_ACK: &str = "WIPE_ACK";

/// 认证心跳轮询间隔（5 分钟）
pub const HEARTBEAT_INTERVAL_SECS: u64 = 300;

/// 非敏感 Store 键名
const KEY_UPDATE_CHANNEL: &str = "extDesktop.updateChannel";
const KEY_PENDING_WIPE_ACKS: &str = "extDesktop.pendingWipeAcks";

/// 可选编译期注入的 Ed25519 公钥（Tauri `minisign` `.key.pub` Base64 文本；一档开源构建默认留空自动降级浏览器下载）
const COMPILE_TIME_UPDATER_PUBKEY: Option<&str> = option_env!("SOLID_DESKTOP_UPDATER_PUBKEY");

// ==================== 公共数据结构与协议模型 ====================

/// 客户端订阅更新通道（默认 `stable`，允许 `stable` / `beta`）
#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum UpdateChannel {
    #[default]
    Stable,
    Beta,
}

impl UpdateChannel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Beta => "beta",
        }
    }

    pub fn from_raw(raw: &str) -> Self {
        if raw.trim().eq_ignore_ascii_case("beta") {
            Self::Beta
        } else {
            Self::Stable
        }
    }
}

/// 三态更新裁决类型（与后端 `DesktopUpdatePolicyVO` 1:1 对齐）
#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum UpdatePolicyType {
    #[default]
    UpToDate,
    Optional,
    Force,
}

impl UpdatePolicyType {
    pub fn from_raw(raw: &str) -> Self {
        match raw.trim().to_ascii_uppercase().as_str() {
            "FORCE" => Self::Force,
            "OPTIONAL" => Self::Optional,
            _ => Self::UpToDate,
        }
    }
}

/// 自动更新执行模式裁决（安装执行轨）
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AutoUpdateCapability {
    /// 嵌入有效 Ed25519 公钥且当前平台分发形态支持静默验签热更新（Win NSIS / macOS `.app` / Linux AppImage）
    NativeSignedUpdater,
    /// 一档无公钥开源构建或不支持静默替换的格式（如 Linux `.deb`）：优雅降级为安全浏览器下载链接
    BrowserDownloadFallback,
}

/// 当前构建与分发形态的自动更新能力摘要
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterCapabilityInfo {
    pub mode: AutoUpdateCapability,
    pub has_valid_pubkey: bool,
    pub bundle_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
}

/// 公开更新策略快照（聚合 `/policy` 与心跳策略摘要 + 本机能力裁决）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdatePolicySnapshot {
    pub channel: UpdateChannel,
    pub current_version: String,
    pub target: String,
    pub arch: String,
    pub update_type: UpdatePolicyType,
    pub force_update: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_supported_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publish_time: Option<String>,
    pub capability: UpdaterCapabilityInfo,
    pub checked_at: i64,
}

/// 下载与安装进度事件载荷
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressPayload {
    pub stage: String,
    pub downloaded_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// 终端安全拦截事件类型（推送至前端展示明确告知弹窗或登录页重置指纹按钮）
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeviceSecurityNoticeKind {
    /// `129009`：已吊销信任（保留离线隔离库）
    Revoked,
    /// `129010`：已执行远程安全擦除（已物理粉碎对应隔离库与本机敏感凭据）
    Wiped,
    /// `129011`：设备已处于已擦除状态（登录页高亮「重置本机终端指纹」逃生按钮）
    AlreadyWiped,
}

/// 终端安全拦截事件广播载荷
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSecurityNotice {
    pub kind: DeviceSecurityNoticeKind,
    pub code: i64,
    pub profile_id: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub vault_shredded: bool,
    pub wipe_ack_sent: bool,
    pub occurred_at: i64,
}

/// 认证心跳对前端脱敏后的执行结果（严禁透出 `deviceSecret`）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatCommandOutcome {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_record_id: Option<i64>,
    pub secret_rotated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub security_notice: Option<DeviceSecurityNotice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update_policy: Option<DesktopUpdatePolicySnapshot>,
}

/// 执行更新安装结果（支持原生验签安装与浏览器下载降级双分支）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInstallOutcome {
    pub mode: AutoUpdateCapability,
    pub installed: bool,
    pub restart_required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_download_url: Option<String>,
    pub message: String,
}

/// 断网发生远程擦除时持久化于本地的最小待补发 `wipe-ack` 记录
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingWipeAckRecord {
    pub id: String,
    pub profile_id: String,
    pub api_base_url: String,
    pub device_record_id: i64,
    pub device_id: String,
    /// 用于离线后下次联网重新计算新鲜 `timestamp` + `nonce` 的防伪对称密钥（存入 Keyring 独立待回执槽，不落明文 JSON）
    pub created_at: i64,
}

/// 后端 `POST /admin/ext/desktop/devices/heartbeat` 原始回包（仅 Rust 内部反序列化）
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawHeartbeatResponse {
    #[serde(deserialize_with = "deserialize_i64_or_string")]
    device_record_id: i64,
    #[serde(default)]
    device_secret: Option<String>,
    #[serde(default)]
    update_type: Option<String>,
    #[serde(default)]
    force_update: Option<bool>,
    #[serde(default)]
    latest_version: Option<String>,
    #[serde(default)]
    min_supported_version: Option<String>,
}

/// 兼容后端 Jackson 将 `Long`（如 `deviceRecordId`）序列化为 JSON 字符串或数值的反序列化器。
fn deserialize_i64_or_string<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = serde_json::Value::deserialize(deserializer)?;
    match val {
        serde_json::Value::Number(n) => n
            .as_i64()
            .ok_or_else(|| serde::de::Error::custom(format!("非法整数字段: {n}"))),
        serde_json::Value::String(s) => s
            .trim()
            .parse::<i64>()
            .map_err(|err| serde::de::Error::custom(format!("无法解析整数字段 {s:?}: {err}"))),
        other => Err(serde::de::Error::custom(format!(
            "期望整数或数字字符串，实际为: {other}"
        ))),
    }
}

/// 后端 `GET /public/ext/desktop/updates/.../policy` 原始回包
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawUpdatePolicyResponse {
    #[serde(default)]
    update_type: Option<String>,
    #[serde(default)]
    force_update: bool,
    #[serde(default)]
    latest_version: Option<String>,
    #[serde(default)]
    min_supported_version: Option<String>,
    #[serde(default)]
    release_notes: Option<String>,
    #[serde(default)]
    download_url: Option<String>,
    #[serde(default)]
    publish_time: Option<String>,
}

/// 后端 `POST /public/ext/desktop/devices/wipe-check` 非擦除回包
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawWipeCheckResponse {
    #[serde(default)]
    trust_status: Option<String>,
    #[serde(default)]
    revoke_reason: Option<String>,
}

/// `ext-desktop` 完整状态快照（供前端冷启动水合与面板展示）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtDesktopRuntimeSnapshot {
    pub channel: UpdateChannel,
    pub capability: UpdaterCapabilityInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update_policy: Option<DesktopUpdatePolicySnapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_security_notice: Option<DeviceSecurityNotice>,
    pub pending_wipe_ack_count: usize,
}

// ==================== 核心纯逻辑：HMAC-SHA256 防伪签名与能力裁决 ====================

/// 纯 Rust RFC 2104 HMAC-SHA256 实现（零额外 Crate 依赖，与 Java `HmacSHA256` 逐字节一致）
pub fn hmac_sha256_bytes(key: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let digest = Sha256::digest(key);
        key_block[..32].copy_from_slice(&digest);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for idx in 0..BLOCK_SIZE {
        ipad[idx] ^= key_block[idx];
        opad[idx] ^= key_block[idx];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(message);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let outer_digest = outer.finalize();

    let mut out = [0u8; 32];
    out.copy_from_slice(&outer_digest);
    out
}

/// 构造与后端 `DesktopDeviceProofSupport.buildSigningPayload` 1:1 对齐的动作前缀多行签名原文
pub fn build_proof_signing_payload(
    action: &str,
    device_record_id: i64,
    device_id: &str,
    timestamp_secs: i64,
    nonce: &str,
) -> String {
    format!("{action}\n{device_record_id}\n{device_id}\n{timestamp_secs}\n{nonce}")
}

/// 计算带动作前缀的 Base64 HMAC-SHA256 防伪签名（与后端 `DesktopDeviceProofSupport.computeSignature` 1:1 对齐）
pub fn compute_device_proof_signature(
    device_secret: &str,
    action: &str,
    device_record_id: i64,
    device_id: &str,
    timestamp_secs: i64,
    nonce: &str,
) -> String {
    let payload =
        build_proof_signing_payload(action, device_record_id, device_id, timestamp_secs, nonce);
    let mac = hmac_sha256_bytes(device_secret.as_bytes(), payload.as_bytes());
    BASE64_STANDARD.encode(mac)
}

/// 生成满足后端 `^[a-zA-Z0-9._:-]{16,64}$` 契约的一次性防重放随机串
pub fn generate_proof_nonce() -> String {
    Uuid::new_v4().simple().to_string()
}

/// 构造完整的 `DesktopDeviceProofRequest` JSON 载荷
pub fn build_signed_proof_body(
    device_secret: &str,
    action: &str,
    device_record_id: i64,
    device_id: &str,
    timestamp_secs: i64,
    nonce: &str,
) -> Value {
    let signature = compute_device_proof_signature(
        device_secret,
        action,
        device_record_id,
        device_id,
        timestamp_secs,
        nonce,
    );
    json!({
        "deviceRecordId": device_record_id,
        "deviceId": device_id,
        "timestamp": timestamp_secs,
        "nonce": nonce,
        "signature": signature,
    })
}

/// 映射当前平台至后端 `DesktopOsType` 枚举值（`WINDOWS` / `MACOS` / `LINUX`）
pub fn current_backend_os_type() -> &'static str {
    match std::env::consts::OS {
        "windows" => "WINDOWS",
        "macos" => "MACOS",
        _ => "LINUX",
    }
}

/// 映射当前平台至 Tauri / 后端发版 `target` 标识（`windows` / `darwin` / `linux`）
pub fn current_release_target() -> &'static str {
    match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "darwin",
        _ => "linux",
    }
}

/// 映射当前 CPU 架构至后端发版 `arch` 标识（`x86_64` / `aarch64`）
pub fn current_release_arch() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "aarch64",
        _ => "x86_64",
    }
}

/// 校验嵌入式 Ed25519 公钥是否为非占位有效 Minisign Base64 文本
pub fn is_valid_ed25519_pubkey(raw: Option<&str>) -> bool {
    let Some(text) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let upper = text.to_ascii_uppercase();
    if upper.contains("PLACEHOLDER")
        || upper.contains("YOUR_")
        || upper.contains("CHANGE_ME")
        || upper.contains("REPLACE_")
    {
        return false;
    }
    let Ok(decoded_bytes) = BASE64_STANDARD.decode(text) else {
        return false;
    };
    let Ok(decoded_utf8) = String::from_utf8(decoded_bytes) else {
        return false;
    };
    // Tauri / minisign 公钥标准结构包含 `untrusted comment:` 与 `RW...` 两行
    let mut lines = decoded_utf8
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty());
    let Some(first) = lines.next() else {
        return false;
    };
    let Some(second) = lines.next() else {
        return false;
    };
    first.starts_with("untrusted comment:") && second.starts_with("RW") && second.len() >= 40
}

/// 校验安装包浏览器降级下载链接安全性（默认仅允许 `https://`，显式内网允许或开发态放行受控 `http://`）
pub fn validate_safe_download_url(raw: &str, allow_insecure_http: bool) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("安装包下载地址为空".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "安装包下载地址格式无效".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "https" && !(scheme == "http" && (allow_insecure_http || cfg!(debug_assertions))) {
        return Err("出于安全要求，安装包下载链接必须使用 HTTPS 协议".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("安装包下载链接严禁包含认证凭据".to_string());
    }
    if parsed
        .as_str()
        .to_ascii_lowercase()
        .contains("satoken-admin")
    {
        return Err("安装包下载链接严禁携带会话令牌".to_string());
    }
    Ok(parsed.to_string())
}

/// 根据当前构建公钥配置与平台分发形态裁决自动更新能力（支持纯单元测试注入参数）
pub fn evaluate_updater_capability(
    pubkey: Option<&str>,
    target_os: &str,
    bundle_kind: &str,
) -> UpdaterCapabilityInfo {
    let has_valid_pubkey = is_valid_ed25519_pubkey(pubkey);
    let normalized_bundle = bundle_kind.trim().to_ascii_lowercase();

    if !has_valid_pubkey {
        return UpdaterCapabilityInfo {
            mode: AutoUpdateCapability::BrowserDownloadFallback,
            has_valid_pubkey: false,
            bundle_kind: normalized_bundle,
            fallback_reason: Some(
                "当前安装包为一档开源未嵌入 Ed25519 公钥构建，已自动切换为安全浏览器下载更新。"
                    .to_string(),
            ),
        };
    }

    let supports_in_place = match target_os {
        "windows" => matches!(normalized_bundle.as_str(), "nsis" | "msi" | "unknown" | ""),
        "macos" | "darwin" => matches!(normalized_bundle.as_str(), "app" | "dmg" | "unknown" | ""),
        "linux" => matches!(normalized_bundle.as_str(), "appimage"),
        _ => false,
    };

    if !supports_in_place {
        return UpdaterCapabilityInfo {
            mode: AutoUpdateCapability::BrowserDownloadFallback,
            has_valid_pubkey: true,
            bundle_kind: normalized_bundle.clone(),
            fallback_reason: Some(format!(
                "当前 Linux/系统安装包形态（{normalized_bundle}）不支持静默就地替换，已自动切换为安全浏览器下载安装包。"
            )),
        };
    }

    UpdaterCapabilityInfo {
        mode: AutoUpdateCapability::NativeSignedUpdater,
        has_valid_pubkey: true,
        bundle_kind: normalized_bundle,
        fallback_reason: None,
    }
}

/// 检测当前运行二进制的分发包形态（区分 Linux AppImage 与 `.deb`/`.rpm`）
pub fn detect_current_bundle_kind() -> String {
    if let Some(bt) = tauri::utils::platform::bundle_type() {
        return match bt {
            tauri::utils::config::BundleType::Deb => "deb".to_string(),
            tauri::utils::config::BundleType::Rpm => "rpm".to_string(),
            tauri::utils::config::BundleType::AppImage => "appimage".to_string(),
            tauri::utils::config::BundleType::Pacman => "pacman".to_string(),
            tauri::utils::config::BundleType::Msi => "msi".to_string(),
            tauri::utils::config::BundleType::Nsis => "nsis".to_string(),
            tauri::utils::config::BundleType::App => "app".to_string(),
            tauri::utils::config::BundleType::Dmg => "dmg".to_string(),
        };
    }
    if cfg!(target_os = "linux") && std::env::var_os("APPIMAGE").is_some() {
        return "appimage".to_string();
    }
    if cfg!(target_os = "macos") {
        return "app".to_string();
    }
    if cfg!(target_os = "windows") {
        return "nsis".to_string();
    }
    "unknown".to_string()
}

/// 从 Tauri 已加载插件配置（`tauri.conf.json` `plugins.updater.pubkey`）提取非空公钥
pub fn extract_updater_pubkey_from_plugins_config(
    plugins_config: &HashMap<String, Value>,
) -> Option<String> {
    plugins_config
        .get("updater")
        .and_then(|updater| updater.get("pubkey"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

/// 按“配置优先 + 编译期环境变量兜底”规则解析有效 Ed25519 公钥
pub fn resolve_updater_pubkey_with_fallback(
    configured_pubkey: Option<&str>,
    compile_time_pubkey: Option<&str>,
) -> Option<String> {
    configured_pubkey
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| compile_time_pubkey.map(str::trim).filter(|s| !s.is_empty()))
        .map(ToString::to_string)
}

/// 读取当前嵌入的有效 Ed25519 公钥（兜底读编译期常量；运行期优先叠加 `tauri.conf.json` 配置）
pub fn resolve_effective_updater_pubkey() -> Option<String> {
    resolve_updater_pubkey_with_fallback(None, COMPILE_TIME_UPDATER_PUBKEY)
}

/// 按当前激活连接配置与通道动态构造 Tauri v2 Updater 动态清单端点 URL
pub fn build_dynamic_updater_endpoint(
    api_base_url: &str,
    channel: UpdateChannel,
) -> Result<Url, String> {
    let base = api_base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("尚未激活有效连接配置，无法构造更新端点".to_string());
    }
    let raw = format!(
        "{base}/public/ext/desktop/updates/{}/{{{{target}}}}/{{{{arch}}}}/{{{{current_version}}}}",
        channel.as_str()
    );
    Url::parse(&raw).map_err(|err| format!("构造动态更新端点失败: {err}"))
}

/// 构造公开 `/policy` 相对路径
pub fn build_update_policy_path(
    channel: UpdateChannel,
    target: &str,
    arch: &str,
    current_version: &str,
) -> String {
    format!(
        "/public/ext/desktop/updates/{}/{}/{}/{}/policy",
        channel.as_str(),
        target,
        arch,
        current_version
    )
}

fn unix_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn pending_wipe_ack_secret_slot(ack_id: &str) -> String {
    format!("ext-desktop:pending-wipe-ack:{ack_id}")
}

// ==================== 进程级运行时状态与核心业务编排 ====================

struct ExtDesktopInner {
    channel: UpdateChannel,
    update_policy: Option<DesktopUpdatePolicySnapshot>,
    last_security_notice: Option<DeviceSecurityNotice>,
    pending_wipe_acks: Vec<PendingWipeAckRecord>,
    /// 可选覆盖的 Ed25519 公钥（便于测试与配置注入）
    pubkey_override: Option<String>,
    bundle_kind_override: Option<String>,
}

/// 托管于 `tauri::State` 的 `ext-desktop` 运行时状态中心
pub struct ExtDesktopRuntime {
    inner: Mutex<ExtDesktopInner>,
}

impl ExtDesktopRuntime {
    pub fn new(channel: UpdateChannel, pending_wipe_acks: Vec<PendingWipeAckRecord>) -> Self {
        Self::new_with_configured_pubkey(channel, pending_wipe_acks, None)
    }

    pub fn new_with_configured_pubkey(
        channel: UpdateChannel,
        pending_wipe_acks: Vec<PendingWipeAckRecord>,
        configured_pubkey: Option<String>,
    ) -> Self {
        let normalized_pubkey = configured_pubkey
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        Self {
            inner: Mutex::new(ExtDesktopInner {
                channel,
                update_policy: None,
                last_security_notice: None,
                pending_wipe_acks,
                pubkey_override: normalized_pubkey,
                bundle_kind_override: None,
            }),
        }
    }

    pub fn channel(&self) -> UpdateChannel {
        self.inner.lock().unwrap_or_else(|p| p.into_inner()).channel
    }

    pub fn set_channel(&self, channel: UpdateChannel) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.channel = channel;
    }

    pub fn capability(&self) -> UpdaterCapabilityInfo {
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let pubkey = guard
            .pubkey_override
            .clone()
            .or_else(resolve_effective_updater_pubkey);
        let bundle_kind = guard
            .bundle_kind_override
            .clone()
            .unwrap_or_else(detect_current_bundle_kind);
        evaluate_updater_capability(pubkey.as_deref(), current_release_target(), &bundle_kind)
    }

    pub fn effective_pubkey(&self) -> Option<String> {
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard
            .pubkey_override
            .clone()
            .or_else(resolve_effective_updater_pubkey)
    }

    pub fn update_policy_snapshot(&self) -> Option<DesktopUpdatePolicySnapshot> {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .update_policy
            .clone()
    }

    pub fn set_update_policy(&self, policy: Option<DesktopUpdatePolicySnapshot>) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.update_policy = policy;
    }

    pub fn set_security_notice(&self, notice: Option<DeviceSecurityNotice>) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.last_security_notice = notice;
    }

    pub fn snapshot(&self) -> ExtDesktopRuntimeSnapshot {
        let cap = self.capability();
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        ExtDesktopRuntimeSnapshot {
            channel: guard.channel,
            capability: cap,
            update_policy: guard.update_policy.clone(),
            last_security_notice: guard.last_security_notice.clone(),
            pending_wipe_ack_count: guard.pending_wipe_acks.len(),
        }
    }

    pub fn enqueue_pending_wipe_ack(
        &self,
        record: PendingWipeAckRecord,
    ) -> Vec<PendingWipeAckRecord> {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if !guard.pending_wipe_acks.iter().any(|item| {
            item.device_record_id == record.device_record_id && item.device_id == record.device_id
        }) {
            guard.pending_wipe_acks.push(record);
        }
        guard.pending_wipe_acks.clone()
    }

    pub fn pending_wipe_acks(&self) -> Vec<PendingWipeAckRecord> {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .pending_wipe_acks
            .clone()
    }

    pub fn remove_pending_wipe_ack(&self, ack_id: &str) -> Vec<PendingWipeAckRecord> {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.pending_wipe_acks.retain(|item| item.id != ack_id);
        guard.pending_wipe_acks.clone()
    }
}

/// 纯核心服务执行结果：便于 Rust 最高接缝单元测试（不依赖真实 Tauri AppHandle）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalWipeOutcome {
    pub vault_shredded: bool,
    pub wipe_ack_sent: bool,
    pub queued_ack_id: Option<String>,
}

/// 原子执行单账号远程擦除核心步骤（与 AppHandle 解耦，供生产与单测共享）：
/// 1. 关闭并物理粉碎仅对应 `(profileId, ownerTenantId, userId)` 的 `ScopedLocalVault`；
/// 2. 清理该连接配置会话令牌、该账号 PIN 哈希与三维设备防伪凭据（**保留本机 `X-Device-Id` 与同机其他同事库**）；
/// 3. 经 `WIPE_ACK` HMAC-SHA256 签名匿名回传 `POST /public/ext/desktop/devices/wipe-ack`；
///    若网络不可达，则将防伪密钥暂存独立待回执槽并入队等待联网补发一次后清除。
#[allow(clippy::too_many_arguments)]
pub async fn execute_scoped_remote_wipe_core(
    runtime: &ExtDesktopRuntime,
    gateway: &GatewayRuntime,
    credentials: &CredentialVault,
    vault_manager: &VaultManager,
    scope: &VaultScope,
    api_base_url: &str,
    device_id: &str,
    app_version: &str,
    accept_language: &str,
    proof_override: Option<DeviceProofCredential>,
) -> LocalWipeOutcome {
    // 1. 先读取防伪凭据副本供 wipe-ack 签名，再执行物理销毁与 Keyring 清理
    let proof = proof_override.or_else(|| {
        credentials
            .get_device_proof(&scope.profile_id, &scope.owner_tenant_id, &scope.user_id)
            .ok()
            .flatten()
    });

    // 2. 原子物理粉碎仅对应三元组的离线隔离库（绝不波及共享工位机其他同事目录）
    let vault_shredded = vault_manager.shred_vault(scope).unwrap_or(false);

    // 3. 清理该账号会话令牌、快捷 PIN 与三维设备防伪凭据（保留本机 X-Device-Id）
    let _ = credentials.clear_session_token(&scope.profile_id);
    let _ = credentials.clear_pin_hash(&scope.profile_id, &scope.owner_tenant_id, &scope.user_id);
    let _ =
        credentials.clear_device_proof(&scope.profile_id, &scope.owner_tenant_id, &scope.user_id);

    // 4. 上报匿名防伪 wipe-ack（若网络失败，则持久化最小待补发回执并暂存签名密钥待联网后补发）
    let Some(cred) = proof else {
        return LocalWipeOutcome {
            vault_shredded,
            wipe_ack_sent: false,
            queued_ack_id: None,
        };
    };

    let ack_ctx = GatewayRequestContext {
        profile_id: scope.profile_id.clone(),
        api_base_url: api_base_url.to_string(),
        device_id: device_id.to_string(),
        app_version: app_version.to_string(),
        accept_language: accept_language.to_string(),
        tenant_id: None,
        user_id: None,
        attach_auth: false,
    };

    let sent = send_signed_wipe_ack(
        gateway,
        &ack_ctx,
        cred.device_record_id,
        &cred.device_secret,
    )
    .await;
    if sent {
        return LocalWipeOutcome {
            vault_shredded,
            wipe_ack_sent: true,
            queued_ack_id: None,
        };
    }

    let ack_id = format!("wack-{}", Uuid::new_v4().simple());
    let _ =
        credentials.set_device_secret(&pending_wipe_ack_secret_slot(&ack_id), &cred.device_secret);
    runtime.enqueue_pending_wipe_ack(PendingWipeAckRecord {
        id: ack_id.clone(),
        profile_id: scope.profile_id.clone(),
        api_base_url: api_base_url.to_string(),
        device_record_id: cred.device_record_id,
        device_id: device_id.to_string(),
        created_at: unix_epoch_secs(),
    });

    LocalWipeOutcome {
        vault_shredded,
        wipe_ack_sent: false,
        queued_ack_id: Some(ack_id),
    }
}

/// 发送一次带动作前缀 `WIPE_ACK` HMAC-SHA256 签名的匿名擦除审计回执
pub async fn send_signed_wipe_ack(
    gateway: &GatewayRuntime,
    ctx: &GatewayRequestContext,
    device_record_id: i64,
    device_secret: &str,
) -> bool {
    let ts = unix_epoch_secs();
    let nonce = generate_proof_nonce();
    let body = build_signed_proof_body(
        device_secret,
        PROOF_ACTION_WIPE_ACK,
        device_record_id,
        &ctx.device_id,
        ts,
        &nonce,
    );
    let (res, _) = gateway
        .execute_json(
            Method::POST,
            "/public/ext/desktop/devices/wipe-ack",
            Some(body),
            ctx,
        )
        .await;
    match res {
        Ok(_) => true,
        // 若服务端明确拒绝（如已轮换密钥 129012 或状态已非待擦除 129008），视为终态不再无限重试
        Err(err) if matches!(err.code, Some(CODE_DEVICE_PROOF_INVALID) | Some(129008)) => true,
        Err(err) => {
            log::warn!(
                "上报 ext-desktop wipe-ack 失败，将保留待补发队列: {}",
                err.msg
            );
            false
        }
    }
}

/// 重试补发全部离线暂存的 `wipe-ack` 记录，返回成功清理条数
pub async fn flush_pending_wipe_acks_core(
    runtime: &ExtDesktopRuntime,
    gateway: &GatewayRuntime,
    credentials: &CredentialVault,
    app_version: &str,
    accept_language: &str,
) -> usize {
    let pending = runtime.pending_wipe_acks();
    if pending.is_empty() {
        return 0;
    }

    let mut flushed = 0usize;
    for item in pending {
        let slot_key = pending_wipe_ack_secret_slot(&item.id);
        let secret_opt = credentials.get_device_secret(&slot_key).ok().flatten();
        let Some(secret) = secret_opt.filter(|s| !s.is_empty()) else {
            // 密钥已缺失（如内存降级重启），安全移除残留元数据
            runtime.remove_pending_wipe_ack(&item.id);
            continue;
        };

        let ctx = GatewayRequestContext {
            profile_id: item.profile_id.clone(),
            api_base_url: item.api_base_url.clone(),
            device_id: item.device_id.clone(),
            app_version: app_version.to_string(),
            accept_language: accept_language.to_string(),
            tenant_id: None,
            user_id: None,
            attach_auth: false,
        };
        if send_signed_wipe_ack(gateway, &ctx, item.device_record_id, &secret).await {
            let _ = credentials.set_device_secret(&slot_key, "");
            runtime.remove_pending_wipe_ack(&item.id);
            flushed += 1;
        }
    }
    flushed
}

/// `401` 单飞匿名防伪 `wipe-check` 核心执行：
/// 1. 按 `(profileId, ownerTenantId, userId)` 读取三维设备防伪凭据；
/// 2. 经 `WIPE_CHECK` HMAC-SHA256 签名调用 `POST /public/ext/desktop/devices/wipe-check`；
/// 3. 命中 `129010` 时触发精准三元组隔离库物理粉碎 + 清理该账号凭据 + 上报 `wipe-ack`；
///    返回可选的 `DeviceSecurityNotice`（用于推送明确弹窗或吊销/已擦除告知）。
pub async fn run_unauthorized_wipe_check_core(
    runtime: &ExtDesktopRuntime,
    gateway: &GatewayRuntime,
    credentials: &CredentialVault,
    vault_manager: &VaultManager,
    unauth: &UnauthorizedContext,
    app_version: &str,
    accept_language: &str,
) -> Option<DeviceSecurityNotice> {
    let owner_tenant_id = unauth.owner_tenant_id.as_deref()?;
    let user_id = unauth.user_id.as_deref()?;

    let proof = credentials
        .get_device_proof(&unauth.profile_id, owner_tenant_id, user_id)
        .ok()
        .flatten()?;

    let anon_ctx = GatewayRequestContext {
        profile_id: unauth.profile_id.clone(),
        api_base_url: unauth.api_base_url.clone(),
        device_id: unauth.device_id.clone(),
        app_version: app_version.to_string(),
        accept_language: accept_language.to_string(),
        tenant_id: None,
        user_id: None,
        attach_auth: false,
    };

    let ts = unix_epoch_secs();
    let nonce = generate_proof_nonce();
    let body = build_signed_proof_body(
        &proof.device_secret,
        PROOF_ACTION_WIPE_CHECK,
        proof.device_record_id,
        &unauth.device_id,
        ts,
        &nonce,
    );

    let (res, _) = gateway
        .execute_json(
            Method::POST,
            "/public/ext/desktop/devices/wipe-check",
            Some(body),
            &anon_ctx,
        )
        .await;

    match res {
        Err(err) if err.code == Some(CODE_DEVICE_WIPE_REQUIRED) => {
            let scope = VaultScope {
                profile_id: unauth.profile_id.clone(),
                owner_tenant_id: owner_tenant_id.to_string(),
                user_id: user_id.to_string(),
            };
            let outcome = execute_scoped_remote_wipe_core(
                runtime,
                gateway,
                credentials,
                vault_manager,
                &scope,
                &unauth.api_base_url,
                &unauth.device_id,
                app_version,
                accept_language,
                Some(proof),
            )
            .await;

            let notice = DeviceSecurityNotice {
                kind: DeviceSecurityNoticeKind::Wiped,
                code: CODE_DEVICE_WIPE_REQUIRED,
                profile_id: unauth.profile_id.clone(),
                message: "当前桌面终端已收到远程安全擦除指令，本账号对应的本地离线隔离库与敏感凭据已彻底粉碎。".to_string(),
                reason: Some(err.msg),
                vault_shredded: outcome.vault_shredded,
                wipe_ack_sent: outcome.wipe_ack_sent,
                occurred_at: unix_epoch_secs(),
            };
            runtime.set_security_notice(Some(notice.clone()));
            Some(notice)
        }
        Ok(raw_val) => {
            let parsed = serde_json::from_value::<RawWipeCheckResponse>(raw_val).ok()?;
            match parsed.trust_status.as_deref() {
                Some("REVOKED") => {
                    let notice = DeviceSecurityNotice {
                        kind: DeviceSecurityNoticeKind::Revoked,
                        code: CODE_DEVICE_REVOKED,
                        profile_id: unauth.profile_id.clone(),
                        message: "当前桌面终端已被吊销信任，会话已退出，本机离线隔离库已完整保留。"
                            .to_string(),
                        reason: parsed.revoke_reason,
                        vault_shredded: false,
                        wipe_ack_sent: false,
                        occurred_at: unix_epoch_secs(),
                    };
                    runtime.set_security_notice(Some(notice.clone()));
                    Some(notice)
                }
                Some("WIPED") => {
                    let notice = DeviceSecurityNotice {
                        kind: DeviceSecurityNoticeKind::AlreadyWiped,
                        code: CODE_DEVICE_ALREADY_WIPED,
                        profile_id: unauth.profile_id.clone(),
                        message: "当前桌面终端处于已擦除状态，请联系管理员恢复信任或重置本机终端指纹后重新登录。".to_string(),
                        reason: parsed.revoke_reason,
                        vault_shredded: false,
                        wipe_ack_sent: false,
                        occurred_at: unix_epoch_secs(),
                    };
                    runtime.set_security_notice(Some(notice.clone()));
                    Some(notice)
                }
                _ => None,
            }
        }
        Err(_) => None,
    }
}

/// 认证心跳核心执行（纯业务编排，供 Tauri Command、后台 5 分钟调度与单测共用）
pub async fn run_authenticated_heartbeat_core(
    runtime: &ExtDesktopRuntime,
    gateway: &GatewayRuntime,
    credentials: &CredentialVault,
    vault_manager: &VaultManager,
    ctx: &GatewayRequestContext,
    device_name: &str,
    os_version: &str,
) -> Result<HeartbeatCommandOutcome, DesktopApiError> {
    let channel = runtime.channel();
    let payload = json!({
        "deviceName": device_name,
        "osType": current_backend_os_type(),
        "osVersion": os_version,
        "arch": current_release_arch(),
        "appVersion": ctx.app_version,
        "channel": channel.as_str(),
    });

    let (res, _) = gateway
        .execute_json(
            Method::POST,
            "/admin/ext/desktop/devices/heartbeat",
            Some(payload),
            ctx,
        )
        .await;

    match res {
        Ok(raw_val) => {
            let parsed: RawHeartbeatResponse = serde_json::from_value(raw_val).map_err(|err| {
                DesktopApiError::business(500, format!("解析桌面心跳响应失败: {err}"), None)
            })?;

            let mut secret_rotated = false;
            if let (Some(secret), Some(tenant_id), Some(user_id)) = (
                parsed
                    .device_secret
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
                ctx.tenant_id.as_deref(),
                ctx.user_id.as_deref(),
            ) {
                let cred = DeviceProofCredential {
                    device_record_id: parsed.device_record_id,
                    device_secret: secret.to_string(),
                };
                if let Err(err) =
                    credentials.set_device_proof(&ctx.profile_id, tenant_id, user_id, &cred)
                {
                    log::warn!("保存三维设备防伪凭据失败: {err}");
                } else {
                    secret_rotated = true;
                }
            }

            let merged_policy = merge_heartbeat_policy(runtime, &ctx.app_version, &parsed);
            if let Some(ref policy) = merged_policy {
                runtime.set_update_policy(Some(policy.clone()));
            }

            Ok(HeartbeatCommandOutcome {
                status: "ACTIVE".to_string(),
                device_record_id: Some(parsed.device_record_id),
                secret_rotated,
                security_notice: None,
                update_policy: merged_policy,
            })
        }
        Err(err) if err.code == Some(CODE_DEVICE_REVOKED) => {
            // 129009：仅清理会话并关闭隔离库，严禁删除离线隔离库
            let _ = credentials.clear_session_token(&ctx.profile_id);
            vault_manager.close_active();
            let notice = DeviceSecurityNotice {
                kind: DeviceSecurityNoticeKind::Revoked,
                code: CODE_DEVICE_REVOKED,
                profile_id: ctx.profile_id.clone(),
                message: "当前桌面终端已被管理员吊销信任，会话已安全退出（本地离线隔离库已保留）。"
                    .to_string(),
                reason: Some(err.msg),
                vault_shredded: false,
                wipe_ack_sent: false,
                occurred_at: unix_epoch_secs(),
            };
            runtime.set_security_notice(Some(notice.clone()));
            Ok(HeartbeatCommandOutcome {
                status: "REVOKED".to_string(),
                device_record_id: None,
                secret_rotated: false,
                security_notice: Some(notice),
                update_policy: runtime.update_policy_snapshot(),
            })
        }
        Err(err) if err.code == Some(CODE_DEVICE_WIPE_REQUIRED) => {
            // 129010：精准物理粉碎对应三元组隔离库 + 清本账号凭据 + 上报 wipe-ack
            let outcome = if let (Some(tenant_id), Some(user_id)) =
                (ctx.tenant_id.as_deref(), ctx.user_id.as_deref())
            {
                let scope = VaultScope {
                    profile_id: ctx.profile_id.clone(),
                    owner_tenant_id: tenant_id.to_string(),
                    user_id: user_id.to_string(),
                };
                execute_scoped_remote_wipe_core(
                    runtime,
                    gateway,
                    credentials,
                    vault_manager,
                    &scope,
                    &ctx.api_base_url,
                    &ctx.device_id,
                    &ctx.app_version,
                    &ctx.accept_language,
                    None,
                )
                .await
            } else {
                let _ = credentials.clear_session_token(&ctx.profile_id);
                vault_manager.close_active();
                LocalWipeOutcome {
                    vault_shredded: false,
                    wipe_ack_sent: false,
                    queued_ack_id: None,
                }
            };

            let notice = DeviceSecurityNotice {
                kind: DeviceSecurityNoticeKind::Wiped,
                code: CODE_DEVICE_WIPE_REQUIRED,
                profile_id: ctx.profile_id.clone(),
                message: "当前桌面终端已触发远程安全擦除，本账号离线隔离库、快捷 PIN 与防伪凭据已彻底销毁。".to_string(),
                reason: Some(err.msg),
                vault_shredded: outcome.vault_shredded,
                wipe_ack_sent: outcome.wipe_ack_sent,
                occurred_at: unix_epoch_secs(),
            };
            runtime.set_security_notice(Some(notice.clone()));
            Ok(HeartbeatCommandOutcome {
                status: "WIPED".to_string(),
                device_record_id: None,
                secret_rotated: false,
                security_notice: Some(notice),
                update_policy: runtime.update_policy_snapshot(),
            })
        }
        Err(err) if err.code == Some(CODE_DEVICE_ALREADY_WIPED) => {
            let _ = credentials.clear_session_token(&ctx.profile_id);
            vault_manager.close_active();
            let notice = DeviceSecurityNotice {
                kind: DeviceSecurityNoticeKind::AlreadyWiped,
                code: CODE_DEVICE_ALREADY_WIPED,
                profile_id: ctx.profile_id.clone(),
                message: "当前桌面终端已完成擦除，请点击登录页「重置本机终端指纹」或联系管理员恢复信任后重新登录。".to_string(),
                reason: Some(err.msg),
                vault_shredded: false,
                wipe_ack_sent: false,
                occurred_at: unix_epoch_secs(),
            };
            runtime.set_security_notice(Some(notice.clone()));
            Ok(HeartbeatCommandOutcome {
                status: "ALREADY_WIPED".to_string(),
                device_record_id: None,
                secret_rotated: false,
                security_notice: Some(notice),
                update_policy: runtime.update_policy_snapshot(),
            })
        }
        Err(err) => Err(err),
    }
}

fn merge_heartbeat_policy(
    runtime: &ExtDesktopRuntime,
    current_version: &str,
    raw: &RawHeartbeatResponse,
) -> Option<DesktopUpdatePolicySnapshot> {
    let raw_type = raw.update_type.as_deref()?;
    let update_type = UpdatePolicyType::from_raw(raw_type);
    let force_update = raw.force_update.unwrap_or(false) || update_type == UpdatePolicyType::Force;
    let prev = runtime.update_policy_snapshot();
    Some(DesktopUpdatePolicySnapshot {
        channel: runtime.channel(),
        current_version: current_version.to_string(),
        target: current_release_target().to_string(),
        arch: current_release_arch().to_string(),
        update_type,
        force_update,
        latest_version: raw.latest_version.clone(),
        min_supported_version: raw.min_supported_version.clone(),
        release_notes: prev
            .as_ref()
            .filter(|p| p.latest_version == raw.latest_version)
            .and_then(|p| p.release_notes.clone()),
        download_url: prev
            .as_ref()
            .filter(|p| p.latest_version == raw.latest_version)
            .and_then(|p| p.download_url.clone()),
        publish_time: prev
            .as_ref()
            .filter(|p| p.latest_version == raw.latest_version)
            .and_then(|p| p.publish_time.clone()),
        capability: runtime.capability(),
        checked_at: unix_epoch_secs(),
    })
}

/// 匿名拉取三态更新策略（`/public/ext/desktop/updates/{channel}/{target}/{arch}/{currentVersion}/policy`）
pub async fn fetch_update_policy_core(
    runtime: &ExtDesktopRuntime,
    gateway: &GatewayRuntime,
    ctx: &GatewayRequestContext,
    channel_override: Option<UpdateChannel>,
) -> Result<DesktopUpdatePolicySnapshot, DesktopApiError> {
    let channel = channel_override.unwrap_or_else(|| runtime.channel());
    let target = current_release_target();
    let arch = current_release_arch();
    let path = build_update_policy_path(channel, target, arch, &ctx.app_version);

    let mut anon_ctx = ctx.clone();
    anon_ctx.attach_auth = false;

    let (res, _) = gateway
        .execute_json(Method::GET, &path, None, &anon_ctx)
        .await;
    let raw_val = res?;
    let parsed: RawUpdatePolicyResponse = serde_json::from_value(raw_val).map_err(|err| {
        DesktopApiError::business(500, format!("解析桌面更新策略失败: {err}"), None)
    })?;

    let update_type = parsed
        .update_type
        .as_deref()
        .map(UpdatePolicyType::from_raw)
        .unwrap_or(UpdatePolicyType::UpToDate);
    let force_update = parsed.force_update || update_type == UpdatePolicyType::Force;

    let snapshot = DesktopUpdatePolicySnapshot {
        channel,
        current_version: ctx.app_version.clone(),
        target: target.to_string(),
        arch: arch.to_string(),
        update_type,
        force_update,
        latest_version: parsed.latest_version,
        min_supported_version: parsed.min_supported_version,
        release_notes: parsed.release_notes,
        download_url: parsed.download_url,
        publish_time: parsed.publish_time,
        capability: runtime.capability(),
        checked_at: unix_epoch_secs(),
    };
    runtime.set_update_policy(Some(snapshot.clone()));
    Ok(snapshot)
}

// ==================== Tauri App 生命周期接入与后台调度 ====================

fn load_persisted_ext_desktop(app: &AppHandle) -> (UpdateChannel, Vec<PendingWipeAckRecord>) {
    let Ok(store) = app.store(PREFERENCES_STORE_FILE) else {
        return (UpdateChannel::Stable, Vec::new());
    };
    let channel = store
        .get(KEY_UPDATE_CHANNEL)
        .and_then(|v| v.as_str().map(UpdateChannel::from_raw))
        .unwrap_or(UpdateChannel::Stable);
    let pending = store
        .get(KEY_PENDING_WIPE_ACKS)
        .and_then(|v| serde_json::from_value::<Vec<PendingWipeAckRecord>>(v).ok())
        .unwrap_or_default();
    (channel, pending)
}

fn persist_pending_wipe_acks(app: &AppHandle, records: &[PendingWipeAckRecord]) {
    let _ = persist_store_value(app, KEY_PENDING_WIPE_ACKS, json!(records));
}

/// 在 `lib.rs` `.setup()` 围栏内初始化 `ext-desktop` 运行时、注册 `401` 单飞钩子并启动后台调度
pub fn setup_ext_desktop(app: &AppHandle) {
    let (channel, pending_acks) = load_persisted_ext_desktop(app);
    let configured_pubkey = extract_updater_pubkey_from_plugins_config(&app.config().plugins.0);
    let runtime = Arc::new(ExtDesktopRuntime::new_with_configured_pubkey(
        channel,
        pending_acks,
        configured_pubkey,
    ));
    app.manage(Arc::clone(&runtime));

    // 1. 注册底盘 401 单飞钩子：收到 401 时凭三维设备防伪凭据匿名核验 wipe-check -> 129010
    let gateway = app.state::<Arc<GatewayRuntime>>().inner().clone();
    let hook_app = app.clone();
    let hook_runtime = Arc::clone(&runtime);
    gateway.set_on_unauthorized_hook(Arc::new(move |unauth: UnauthorizedContext| {
        let app_handle = hook_app.clone();
        let ext_runtime = Arc::clone(&hook_runtime);
        Box::pin(async move {
            let shell = app_handle.state::<ShellRuntimeState>();
            let gw = app_handle.state::<Arc<GatewayRuntime>>().inner().clone();
            let creds = app_handle.state::<Arc<CredentialVault>>().inner().clone();
            let vault = app_handle.state::<VaultManager>();
            let app_version = shell.app_version().to_string();
            let accept_lang = shell.accept_language().to_string();

            if let Some(notice) = run_unauthorized_wipe_check_core(
                &ext_runtime,
                &gw,
                &creds,
                &vault,
                &unauth,
                &app_version,
                &accept_lang,
            )
            .await
            {
                persist_pending_wipe_acks(&app_handle, &ext_runtime.pending_wipe_acks());
                let _ = app_handle.emit(EVENT_EXT_DESKTOP_SECURITY_NOTICE, &notice);
            }
        })
    }));

    // 2. 启动后台协程：冷启动补发待回执 wipe-ack + 拉取匿名更新策略 + 在线态每 5 分钟静默心跳
    let bg_app = app.clone();
    let bg_runtime = Arc::clone(&runtime);
    tauri::async_runtime::spawn(async move {
        // 延迟 2 秒避开首帧水合竞争
        tokio::time::sleep(Duration::from_secs(2)).await;
        let _ = flush_pending_wipe_acks_with_app(&bg_app, &bg_runtime).await;
        let _ = check_policy_silently_with_app(&bg_app, &bg_runtime).await;

        let mut ticker = tokio::time::interval(Duration::from_secs(HEARTBEAT_INTERVAL_SECS));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ticker.tick().await; // 跳过首次立即触发
        loop {
            ticker.tick().await;
            let _ = flush_pending_wipe_acks_with_app(&bg_app, &bg_runtime).await;
            let shell = bg_app.state::<ShellRuntimeState>();
            let snap = shell.snapshot();
            let desktop_ext_enabled = snap
                .current_user
                .as_ref()
                .is_some_and(|u| u.enabled_extensions.iter().any(|e| e == "desktop"));
            if snap.auth_status == AuthStatus::Authenticated && desktop_ext_enabled {
                let _ = execute_heartbeat_with_app(&bg_app, &bg_runtime).await;
            }
        }
    });
}

async fn flush_pending_wipe_acks_with_app(app: &AppHandle, runtime: &ExtDesktopRuntime) -> usize {
    let shell = app.state::<ShellRuntimeState>();
    let gateway = app.state::<Arc<GatewayRuntime>>().inner().clone();
    let creds = app.state::<Arc<CredentialVault>>().inner().clone();
    let flushed = flush_pending_wipe_acks_core(
        runtime,
        &gateway,
        &creds,
        shell.app_version(),
        shell.accept_language(),
    )
    .await;
    if flushed > 0 {
        persist_pending_wipe_acks(app, &runtime.pending_wipe_acks());
    }
    flushed
}

async fn check_policy_silently_with_app(
    app: &AppHandle,
    runtime: &ExtDesktopRuntime,
) -> Option<DesktopUpdatePolicySnapshot> {
    let shell = app.state::<ShellRuntimeState>();
    let gateway = app.state::<Arc<GatewayRuntime>>().inner().clone();
    let ctx = build_gateway_context(&shell, false, None).ok()?;
    let policy = fetch_update_policy_core(runtime, &gateway, &ctx, None)
        .await
        .ok()?;
    let _ = app.emit(EVENT_EXT_DESKTOP_UPDATE_POLICY, &policy);
    Some(policy)
}

fn current_device_hostname() -> String {
    let host = tauri_plugin_os::hostname();
    let trimmed = host.trim();
    if trimmed.is_empty() {
        format!("Desktop-{}", current_backend_os_type())
    } else {
        trimmed.chars().take(128).collect()
    }
}

fn current_os_version_summary() -> String {
    let ver = tauri_plugin_os::version().to_string();
    ver.chars().take(64).collect()
}

fn finalize_blocked_heartbeat_in_shell(
    app: &AppHandle,
    profile_id: &str,
    notice: &DeviceSecurityNotice,
) {
    let shell = app.state::<ShellRuntimeState>();
    let vault = app.state::<VaultManager>();
    let updated_profiles = shell.mutate_profiles(|reg| {
        if let Some(p) = reg.find_mut(profile_id) {
            p.last_login_summary = None;
        }
        reg.clone()
    });
    let _ = persist_profiles(app, &updated_profiles);
    handle_session_expired(app, &shell, &vault, profile_id);
    let snapshot = shell.snapshot();
    let _ = app.emit(EVENT_STATE_CHANGED, &snapshot);
    let _ = app.emit(EVENT_EXT_DESKTOP_SECURITY_NOTICE, notice);
}

async fn execute_heartbeat_with_app(
    app: &AppHandle,
    runtime: &ExtDesktopRuntime,
) -> Result<HeartbeatCommandOutcome, DesktopApiError> {
    let shell = app.state::<ShellRuntimeState>();
    let gateway = app.state::<Arc<GatewayRuntime>>().inner().clone();
    let creds = app.state::<Arc<CredentialVault>>().inner().clone();
    let vault = app.state::<VaultManager>();

    let ctx = build_gateway_context(&shell, true, None)?;
    let device_name = current_device_hostname();
    let os_version = current_os_version_summary();

    let outcome = run_authenticated_heartbeat_core(
        runtime,
        &gateway,
        &creds,
        &vault,
        &ctx,
        &device_name,
        &os_version,
    )
    .await?;

    if let Some(ref notice) = outcome.security_notice {
        persist_pending_wipe_acks(app, &runtime.pending_wipe_acks());
        finalize_blocked_heartbeat_in_shell(app, &ctx.profile_id, notice);
    } else if let Some(ref policy) = outcome.update_policy {
        let _ = app.emit(EVENT_EXT_DESKTOP_UPDATE_POLICY, policy);
        // 若心跳提示存在新版本且当前尚未缓存 downloadUrl / releaseNotes，顺带补拉一次匿名 /policy 丰富弹窗信息
        if policy.update_type != UpdatePolicyType::UpToDate && policy.download_url.is_none() {
            if let Ok(full_policy) = fetch_update_policy_core(runtime, &gateway, &ctx, None).await {
                let _ = app.emit(EVENT_EXT_DESKTOP_UPDATE_POLICY, &full_policy);
            }
        }
    }

    Ok(outcome)
}

// ==================== Tauri Command 出口（严格归入 EXT:DESKTOP 围栏） ====================

/// 读取 `ext-desktop` 运行时完整快照（通道、能力裁决、最新更新策略、最近安全通知与待回执数）
#[tauri::command]
pub fn ext_desktop_get_snapshot(
    runtime: State<'_, Arc<ExtDesktopRuntime>>,
) -> ExtDesktopRuntimeSnapshot {
    runtime.snapshot()
}

/// 清除已由前端确认阅读的最近一次安全拦截通知（129009 / 129010 / 129011）
#[tauri::command]
pub fn ext_desktop_clear_security_notice(runtime: State<'_, Arc<ExtDesktopRuntime>>) {
    runtime.set_security_notice(None);
}

/// 切换桌面端订阅更新通道（`stable` / `beta`）并持久化，随后立即按新通道复核更新策略
#[tauri::command]
pub async fn ext_desktop_set_channel(
    app: AppHandle,
    runtime: State<'_, Arc<ExtDesktopRuntime>>,
    channel: UpdateChannel,
) -> Result<ExtDesktopRuntimeSnapshot, DesktopApiError> {
    runtime.set_channel(channel);
    let _ = persist_store_value(&app, KEY_UPDATE_CHANNEL, json!(channel.as_str()));
    let _ = check_policy_silently_with_app(&app, &runtime).await;
    Ok(runtime.snapshot())
}

/// 主动调用匿名 `/public/ext/desktop/updates/{channel}/{target}/{arch}/{currentVersion}/policy` 校验更新策略
#[tauri::command]
pub async fn ext_desktop_check_update_policy(
    app: AppHandle,
    shell: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    runtime: State<'_, Arc<ExtDesktopRuntime>>,
    channel: Option<UpdateChannel>,
) -> Result<DesktopUpdatePolicySnapshot, DesktopApiError> {
    let ctx = build_gateway_context(&shell, false, None)?;
    let policy = fetch_update_policy_core(&runtime, &gateway, &ctx, channel).await?;
    let _ = app.emit(EVENT_EXT_DESKTOP_UPDATE_POLICY, &policy);
    Ok(policy)
}

/// 触发一次认证心跳（登录后水合完成或设置页手动触发），自动执行 `129009/129010/129011` 状态机与密钥截留
#[tauri::command]
pub async fn ext_desktop_heartbeat(
    app: AppHandle,
    runtime: State<'_, Arc<ExtDesktopRuntime>>,
) -> Result<HeartbeatCommandOutcome, DesktopApiError> {
    let _ = flush_pending_wipe_acks_with_app(&app, &runtime).await;
    execute_heartbeat_with_app(&app, &runtime).await
}

/// 主动补发离线待回执 `wipe-ack` 队列（前端监听 `online` 网络恢复事件时触发）
#[tauri::command]
pub async fn ext_desktop_flush_pending_wipe_acks(
    app: AppHandle,
    runtime: State<'_, Arc<ExtDesktopRuntime>>,
) -> Result<usize, DesktopApiError> {
    Ok(flush_pending_wipe_acks_with_app(&app, &runtime).await)
}

/// 执行安装轨更新：
/// - 若具备有效 Ed25519 公钥且分发形态支持静默更新，经 `app.updater_builder()` 动态绑定激活 `ConnectionProfile`
///   与所选通道拉取 Tauri 原生清单、验签下载（广播进度事件）并安装；
/// - 若为一档无公钥构建或 Linux `.deb`，自动降级返回经校验的安全浏览器下载 URL。
#[tauri::command]
pub async fn ext_desktop_install_update(
    app: AppHandle,
    shell: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    runtime: State<'_, Arc<ExtDesktopRuntime>>,
) -> Result<UpdateInstallOutcome, DesktopApiError> {
    let Some(active_profile) = shell.active_profile() else {
        return Err(DesktopApiError::invalid_request(
            "尚未激活任何服务端连接环境",
        ));
    };

    // 先确保策略快照最新
    let policy = match runtime.update_policy_snapshot() {
        Some(existing) if existing.download_url.is_some() => existing,
        _ => {
            let ctx = build_gateway_context(&shell, false, None)?;
            fetch_update_policy_core(&runtime, &gateway, &ctx, None).await?
        }
    };

    let cap = runtime.capability();
    if cap.mode == AutoUpdateCapability::BrowserDownloadFallback {
        let raw_url = policy.download_url.as_deref().unwrap_or("");
        let safe_url = validate_safe_download_url(raw_url, active_profile.allow_insecure_http)
            .map_err(DesktopApiError::invalid_request)?;
        return Ok(UpdateInstallOutcome {
            mode: AutoUpdateCapability::BrowserDownloadFallback,
            installed: false,
            restart_required: false,
            installed_version: policy.latest_version,
            fallback_download_url: Some(safe_url),
            message: cap.fallback_reason.unwrap_or_else(|| {
                "当前安装包形态不支持静默更新，已切换至浏览器安全下载。".to_string()
            }),
        });
    }

    let pubkey = runtime
        .effective_pubkey()
        .ok_or_else(|| DesktopApiError::invalid_request("缺少有效 Ed25519 更新公钥"))?;
    let endpoint = build_dynamic_updater_endpoint(&active_profile.api_base_url, runtime.channel())
        .map_err(DesktopApiError::invalid_request)?;

    let updater = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|err| DesktopApiError::invalid_request(format!("配置动态更新端点失败: {err}")))?
        .pubkey(pubkey)
        .build()
        .map_err(|err| {
            DesktopApiError::business(500, format!("初始化原生更新器失败: {err}"), None)
        })?;

    let _ = app.emit(
        EVENT_EXT_DESKTOP_UPDATE_PROGRESS,
        &UpdateProgressPayload {
            stage: "checking".to_string(),
            downloaded_bytes: 0,
            total_bytes: None,
            version: policy.latest_version.clone(),
            message: Some("正在校验 Ed25519 签名更新清单…".to_string()),
        },
    );

    let maybe_update = updater
        .check()
        .await
        .map_err(|err| DesktopApiError::network(format!("检查签名更新清单失败: {err}")))?;

    let Some(update) = maybe_update else {
        return Ok(UpdateInstallOutcome {
            mode: AutoUpdateCapability::NativeSignedUpdater,
            installed: false,
            restart_required: false,
            installed_version: None,
            fallback_download_url: None,
            message: "当前已是最新版本，无需安装更新。".to_string(),
        });
    };

    let target_version = update.version.clone();
    let progress_app = app.clone();
    let finish_app = app.clone();
    let version_for_chunk = target_version.clone();
    let version_for_finish = target_version.clone();
    let mut downloaded_total: u64 = 0;

    update
        .download_and_install(
            move |chunk_len, content_len| {
                downloaded_total = downloaded_total.saturating_add(chunk_len as u64);
                let _ = progress_app.emit(
                    EVENT_EXT_DESKTOP_UPDATE_PROGRESS,
                    &UpdateProgressPayload {
                        stage: "downloading".to_string(),
                        downloaded_bytes: downloaded_total,
                        total_bytes: content_len,
                        version: Some(version_for_chunk.clone()),
                        message: None,
                    },
                );
            },
            move || {
                let _ = finish_app.emit(
                    EVENT_EXT_DESKTOP_UPDATE_PROGRESS,
                    &UpdateProgressPayload {
                        stage: "verifying".to_string(),
                        downloaded_bytes: 0,
                        total_bytes: None,
                        version: Some(version_for_finish.clone()),
                        message: Some("下载完成，正在执行 Ed25519 验签并安装…".to_string()),
                    },
                );
            },
        )
        .await
        .map_err(|err| {
            DesktopApiError::business(500, format!("下载或验签安装更新失败: {err}"), None)
        })?;

    let _ = app.emit(
        EVENT_EXT_DESKTOP_UPDATE_PROGRESS,
        &UpdateProgressPayload {
            stage: "installed".to_string(),
            downloaded_bytes: 0,
            total_bytes: None,
            version: Some(target_version.clone()),
            message: Some("更新已通过 Ed25519 验签并完成安装，即将重启生效。".to_string()),
        },
    );

    Ok(UpdateInstallOutcome {
        mode: AutoUpdateCapability::NativeSignedUpdater,
        installed: true,
        restart_required: true,
        installed_version: Some(target_version),
        fallback_download_url: None,
        message: "更新已验签安装完成，请重启应用以启用新版本。".to_string(),
    })
}

/// 立即重启当前桌面应用（配合 macOS / Linux 更新安装后一键重启）
#[tauri::command]
pub fn ext_desktop_relaunch_app(app: AppHandle) {
    app.restart();
}

// ==================== Rust 最高接缝离线单元测试 ====================

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tempfile::tempdir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;
    use crate::core::secrets::{InMemorySecretBackend, KeyringMode};
    use crate::core::vault::ScopedLocalVault;

    async fn spawn_stub_server<F>(handler: F) -> String
    where
        F: Fn(String, String, String) -> (u16, String) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let handler = Arc::new(handler);

        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let h = Arc::clone(&handler);
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 4096];
                    let header_end;
                    loop {
                        let n = socket.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = pos + 4;
                            break;
                        }
                    }
                    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
                    let content_len = head
                        .lines()
                        .find_map(|line| {
                            let (k, v) = line.split_once(':')?;
                            if k.eq_ignore_ascii_case("content-length") {
                                v.trim().parse::<usize>().ok()
                            } else {
                                None
                            }
                        })
                        .unwrap_or(0);
                    while buf.len() < header_end + content_len {
                        let n = socket.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                    }
                    let first_line = head.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("GET").to_string();
                    let path = parts.next().unwrap_or("/").to_string();
                    let body = String::from_utf8_lossy(&buf[header_end..]).to_string();
                    let (status, resp_body) = h(method, path, body);
                    let status_text = match status {
                        200 => "OK",
                        401 => "Unauthorized",
                        _ => "Error",
                    };
                    let resp = format!(
                        "HTTP/1.1 {status} {status_text}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        resp_body.len(),
                        resp_body
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                });
            }
        });

        format!("http://127.0.0.1:{}", addr.port())
    }

    #[test]
    fn hmac_sha256_proof_signature_matches_rfc_and_action_prefix_isolation() {
        // RFC 4231 Test Case 2: key = "Jefe", data = "what do ya want for nothing?"
        let mac = hmac_sha256_bytes(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            hex::encode(mac),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );

        let sig_check = compute_device_proof_signature(
            "secret-abc-123",
            PROOF_ACTION_WIPE_CHECK,
            9001,
            "dt-win-0123456789abcdef0123456789abcdef",
            1_700_000_000,
            "nonce1234567890abcdef",
        );
        let sig_ack = compute_device_proof_signature(
            "secret-abc-123",
            PROOF_ACTION_WIPE_ACK,
            9001,
            "dt-win-0123456789abcdef0123456789abcdef",
            1_700_000_000,
            "nonce1234567890abcdef",
        );
        assert_ne!(sig_check, sig_ack);
        assert!(BASE64_STANDARD.decode(&sig_check).is_ok());
    }

    #[test]
    fn updater_capability_degrades_gracefully_for_unsigned_and_linux_deb() {
        let fake_valid_pub = BASE64_STANDARD.encode(
            "untrusted comment: minisign public key: ABCDEF0123456789\nRWQ1234567890abcdefghijklmnopqrstuvwxyz1234567890ABCD=\n",
        );

        // 1. 一档开源无公钥构建 -> 浏览器降级
        let unsigned = evaluate_updater_capability(None, "windows", "nsis");
        assert_eq!(unsigned.mode, AutoUpdateCapability::BrowserDownloadFallback);
        assert!(!unsigned.has_valid_pubkey);

        // 2. 占位符公钥 -> 浏览器降级
        let placeholder =
            evaluate_updater_capability(Some("YOUR_UPDATER_PUBKEY_PLACEHOLDER"), "darwin", "app");
        assert_eq!(
            placeholder.mode,
            AutoUpdateCapability::BrowserDownloadFallback
        );

        // 3. 有效公钥 + Linux .deb -> 浏览器降级
        let linux_deb = evaluate_updater_capability(Some(&fake_valid_pub), "linux", "deb");
        assert_eq!(
            linux_deb.mode,
            AutoUpdateCapability::BrowserDownloadFallback
        );
        assert!(linux_deb.has_valid_pubkey);

        // 4. 有效公钥 + Linux AppImage / Windows NSIS / macOS app -> 原生验签更新
        assert_eq!(
            evaluate_updater_capability(Some(&fake_valid_pub), "linux", "appimage").mode,
            AutoUpdateCapability::NativeSignedUpdater
        );
        assert_eq!(
            evaluate_updater_capability(Some(&fake_valid_pub), "windows", "nsis").mode,
            AutoUpdateCapability::NativeSignedUpdater
        );
        assert_eq!(
            evaluate_updater_capability(Some(&fake_valid_pub), "darwin", "app").mode,
            AutoUpdateCapability::NativeSignedUpdater
        );

        // 5. 动态端点 URL 拼接正确
        let endpoint =
            build_dynamic_updater_endpoint("https://api.example.com/", UpdateChannel::Beta)
                .expect("endpoint");
        assert_eq!(
            endpoint.as_str(),
            "https://api.example.com/public/ext/desktop/updates/beta/%7B%7Btarget%7D%7D/%7B%7Barch%7D%7D/%7B%7Bcurrent_version%7D%7D"
        );
    }

    #[tokio::test]
    async fn shared_workstation_401_wipe_check_129010_shreds_only_target_account_and_sends_signed_ack(
    ) {
        let dir = tempdir().expect("tempdir");
        let vault_manager = VaultManager::new(dir.path().to_path_buf());
        let credentials = Arc::new(CredentialVault::with_backend(
            Arc::new(InMemorySecretBackend::new(KeyringMode::OsNative)),
            None,
        ));
        let gateway = Arc::new(GatewayRuntime::new(Arc::clone(&credentials)));
        let ext_runtime = ExtDesktopRuntime::new(UpdateChannel::Stable, Vec::new());

        let scope_a = VaultScope {
            profile_id: "prod".into(),
            owner_tenant_id: "10".into(),
            user_id: "alice".into(),
        };
        let scope_b = VaultScope {
            profile_id: "prod".into(),
            owner_tenant_id: "10".into(),
            user_id: "bob".into(),
        };
        let dir_a = vault_manager.activate(scope_a.clone()).expect("open a");
        drop(ScopedLocalVault::open(dir.path(), scope_b.clone()).expect("open b"));
        let dir_b = scope_b.resolve_dir(dir.path());
        assert!(dir_a.exists() && dir_b.exists());

        let secret_a = "alice-high-entropy-secret-32bytes-xyz";
        let secret_b = "bob-high-entropy-secret-32bytes-uvw";
        credentials
            .set_device_proof(
                "prod",
                "10",
                "alice",
                &DeviceProofCredential {
                    device_record_id: 5001,
                    device_secret: secret_a.into(),
                },
            )
            .expect("seed proof a");
        credentials
            .set_device_proof(
                "prod",
                "10",
                "bob",
                &DeviceProofCredential {
                    device_record_id: 5002,
                    device_secret: secret_b.into(),
                },
            )
            .expect("seed proof b");
        credentials
            .set_pin_hash("prod", "10", "alice", "v1$100000$aa$bb")
            .expect("seed pin a");
        credentials
            .set_pin_hash("prod", "10", "bob", "v1$100000$cc$dd")
            .expect("seed pin b");

        let ack_verified = Arc::new(AtomicUsize::new(0));
        let ack_verified_srv = Arc::clone(&ack_verified);
        let base_url = spawn_stub_server(move |_method, path, body| {
            let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            let record_id = parsed["deviceRecordId"].as_i64().unwrap_or(0);
            let dev_id = parsed["deviceId"].as_str().unwrap_or("");
            let ts = parsed["timestamp"].as_i64().unwrap_or(0);
            let nonce = parsed["nonce"].as_str().unwrap_or("");
            let sig = parsed["signature"].as_str().unwrap_or("");

            if path == "/public/ext/desktop/devices/wipe-check" {
                let expected = compute_device_proof_signature(
                    secret_a,
                    PROOF_ACTION_WIPE_CHECK,
                    record_id,
                    dev_id,
                    ts,
                    nonce,
                );
                assert_eq!(sig, expected, "WIPE_CHECK HMAC 签名必须与服务端验签一致");
                return (
                    200,
                    json!({ "code": CODE_DEVICE_WIPE_REQUIRED, "msg": "终端已触发远程安全擦除" })
                        .to_string(),
                );
            }
            if path == "/public/ext/desktop/devices/wipe-ack" {
                let expected = compute_device_proof_signature(
                    secret_a,
                    PROOF_ACTION_WIPE_ACK,
                    record_id,
                    dev_id,
                    ts,
                    nonce,
                );
                assert_eq!(
                    sig, expected,
                    "WIPE_ACK HMAC 签名必须携带 WIPE_ACK 动作前缀"
                );
                ack_verified_srv.fetch_add(1, Ordering::SeqCst);
                return (
                    200,
                    json!({
                        "code": 200,
                        "msg": "ok",
                        "data": { "deviceRecordId": record_id, "trustStatus": "WIPED" }
                    })
                    .to_string(),
                );
            }
            (404, json!({ "code": 404, "msg": "not found" }).to_string())
        })
        .await;

        let unauth = UnauthorizedContext {
            profile_id: "prod".into(),
            api_base_url: base_url,
            device_id: "dt-win-0123456789abcdef0123456789abcdef".into(),
            owner_tenant_id: Some("10".into()),
            user_id: Some("alice".into()),
        };

        let notice = run_unauthorized_wipe_check_core(
            &ext_runtime,
            &gateway,
            &credentials,
            &vault_manager,
            &unauth,
            "0.1.0",
            "zh-CN",
        )
        .await
        .expect("should produce wipe notice");

        assert_eq!(notice.kind, DeviceSecurityNoticeKind::Wiped);
        assert_eq!(notice.code, CODE_DEVICE_WIPE_REQUIRED);
        assert!(notice.vault_shredded);
        assert!(notice.wipe_ack_sent);
        assert_eq!(ack_verified.load(Ordering::SeqCst), 1);

        // 账号 A 隔离库、PIN 与防伪凭据已彻底粉碎
        assert!(!dir_a.exists());
        assert_eq!(
            credentials
                .get_device_proof("prod", "10", "alice")
                .expect("read a"),
            None
        );
        assert!(!credentials.has_pin_hash("prod", "10", "alice"));

        // 账号 B 的隔离库、PIN 与防伪凭据毫发无损
        assert!(dir_b.exists());
        assert_eq!(
            credentials
                .get_device_proof("prod", "10", "bob")
                .expect("read b")
                .map(|c| c.device_record_id),
            Some(5002)
        );
        assert!(credentials.has_pin_hash("prod", "10", "bob"));
    }

    #[tokio::test]
    async fn offline_wipe_queues_ack_and_flushes_once_network_recovers() {
        let dir = tempdir().expect("tempdir");
        let vault_manager = VaultManager::new(dir.path().to_path_buf());
        let credentials = Arc::new(CredentialVault::with_backend(
            Arc::new(InMemorySecretBackend::new(KeyringMode::OsNative)),
            None,
        ));
        let gateway = Arc::new(GatewayRuntime::new(Arc::clone(&credentials)));
        let ext_runtime = ExtDesktopRuntime::new(UpdateChannel::Stable, Vec::new());

        let scope = VaultScope {
            profile_id: "prod".into(),
            owner_tenant_id: "0".into(),
            user_id: "u1".into(),
        };
        let vault_dir = vault_manager.activate(scope.clone()).expect("open vault");
        let secret = "offline-wipe-secret-key-9876543210";
        credentials
            .set_device_proof(
                "prod",
                "0",
                "u1",
                &DeviceProofCredential {
                    device_record_id: 7777,
                    device_secret: secret.into(),
                },
            )
            .expect("seed proof");

        // 1. 断网地址触发擦除：隔离库立即粉碎，wipe-ack 入待补发队列
        let outcome = execute_scoped_remote_wipe_core(
            &ext_runtime,
            &gateway,
            &credentials,
            &vault_manager,
            &scope,
            "http://127.0.0.1:1",
            "dt-win-0123456789abcdef0123456789abcdef",
            "0.1.0",
            "zh-CN",
            None,
        )
        .await;
        assert!(outcome.vault_shredded);
        assert!(!vault_dir.exists());
        assert!(!outcome.wipe_ack_sent);
        assert!(outcome.queued_ack_id.is_some());
        assert_eq!(ext_runtime.pending_wipe_acks().len(), 1);

        // 2. 模拟联网恢复（将待补发记录指向本地回环桩服务），成功补发并清空队列
        let ack_hits = Arc::new(AtomicUsize::new(0));
        let ack_hits_srv = Arc::clone(&ack_hits);
        let online_url = spawn_stub_server(move |_method, path, body| {
            if path == "/public/ext/desktop/devices/wipe-ack" {
                let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                let expected = compute_device_proof_signature(
                    secret,
                    PROOF_ACTION_WIPE_ACK,
                    parsed["deviceRecordId"].as_i64().unwrap_or(0),
                    parsed["deviceId"].as_str().unwrap_or(""),
                    parsed["timestamp"].as_i64().unwrap_or(0),
                    parsed["nonce"].as_str().unwrap_or(""),
                );
                assert_eq!(parsed["signature"].as_str().unwrap_or(""), expected);
                ack_hits_srv.fetch_add(1, Ordering::SeqCst);
                return (
                    200,
                    json!({ "code": 200, "msg": "ok", "data": { "trustStatus": "WIPED" } })
                        .to_string(),
                );
            }
            (404, "{}".to_string())
        })
        .await;

        {
            let mut guard = ext_runtime.inner.lock().unwrap();
            guard.pending_wipe_acks[0].api_base_url = online_url;
        }

        let flushed =
            flush_pending_wipe_acks_core(&ext_runtime, &gateway, &credentials, "0.1.0", "zh-CN")
                .await;
        assert_eq!(flushed, 1);
        assert_eq!(ack_hits.load(Ordering::SeqCst), 1);
        assert!(ext_runtime.pending_wipe_acks().is_empty());
    }

    #[tokio::test]
    async fn heartbeat_handles_secret_capture_129009_preserve_vault_and_129011_notice_and_policy() {
        let dir = tempdir().expect("tempdir");
        let vault_manager = VaultManager::new(dir.path().to_path_buf());
        let credentials = Arc::new(CredentialVault::with_backend(
            Arc::new(InMemorySecretBackend::new(KeyringMode::OsNative)),
            None,
        ));
        let gateway = Arc::new(GatewayRuntime::new(Arc::clone(&credentials)));
        let ext_runtime = ExtDesktopRuntime::new(UpdateChannel::Stable, Vec::new());

        let scope = VaultScope {
            profile_id: "prod".into(),
            owner_tenant_id: "0".into(),
            user_id: "u1".into(),
        };
        let vault_dir = vault_manager.activate(scope).expect("open vault");
        credentials
            .set_session_token("prod", "tok-live")
            .expect("seed token");

        let phase = Arc::new(Mutex::new(HashMap::<String, i64>::new()));
        phase.lock().unwrap().insert("mode".into(), 1);
        let phase_srv = Arc::clone(&phase);

        let base_url = spawn_stub_server(move |_method, path, _body| {
            if path.ends_with("/policy") {
                return (
                    200,
                    json!({
                        "code": 200,
                        "msg": "ok",
                        "data": {
                            "updateType": "FORCE",
                            "forceUpdate": true,
                            "latestVersion": "0.3.0",
                            "minSupportedVersion": "0.2.0",
                            "releaseNotes": "安全修复版本",
                            "downloadUrl": "https://cdn.example.com/desktop-0.3.0.exe"
                        }
                    })
                    .to_string(),
                );
            }
            if path == "/admin/ext/desktop/devices/heartbeat" {
                let m = *phase_srv.lock().unwrap().get("mode").unwrap_or(&1);
                return match m {
                    1 => (
                        200,
                        json!({
                            "code": 200,
                            "msg": "ok",
                            "data": {
                                "deviceRecordId": 8801,
                                "deviceSecret": "initial-one-time-secret",
                                "trustStatus": "ACTIVE",
                                "updateType": "OPTIONAL",
                                "forceUpdate": false,
                                "latestVersion": "0.2.0",
                                "minSupportedVersion": "0.1.0"
                            }
                        })
                        .to_string(),
                    ),
                    2 => (
                        200,
                        json!({ "code": CODE_DEVICE_REVOKED, "msg": "设备已被吊销" }).to_string(),
                    ),
                    _ => (
                        200,
                        json!({ "code": CODE_DEVICE_ALREADY_WIPED, "msg": "设备已擦除" })
                            .to_string(),
                    ),
                };
            }
            (404, "{}".to_string())
        })
        .await;

        let ctx = GatewayRequestContext {
            profile_id: "prod".into(),
            api_base_url: base_url,
            device_id: "dt-win-0123456789abcdef0123456789abcdef".into(),
            app_version: "0.1.0".into(),
            accept_language: "zh-CN".into(),
            tenant_id: Some("0".into()),
            user_id: Some("u1".into()),
            attach_auth: true,
        };

        // 1. 首次 ACTIVE 心跳：截留一次性 deviceSecret 写入三维 Keyring，返回脱敏结果与 OPTIONAL 策略
        let ok_res = run_authenticated_heartbeat_core(
            &ext_runtime,
            &gateway,
            &credentials,
            &vault_manager,
            &ctx,
            "WORKSTATION-01",
            "11.0",
        )
        .await
        .expect("heartbeat ok");
        assert_eq!(ok_res.status, "ACTIVE");
        assert!(ok_res.secret_rotated);
        assert_eq!(
            ok_res.update_policy.as_ref().map(|p| p.update_type),
            Some(UpdatePolicyType::Optional)
        );
        assert_eq!(
            credentials
                .get_device_proof("prod", "0", "u1")
                .expect("read saved proof")
                .map(|p| p.device_secret),
            Some("initial-one-time-secret".to_string())
        );

        // 2. 129009 吊销：清令牌退登，但完整保留离线隔离库目录
        phase.lock().unwrap().insert("mode".into(), 2);
        let revoked_res = run_authenticated_heartbeat_core(
            &ext_runtime,
            &gateway,
            &credentials,
            &vault_manager,
            &ctx,
            "WORKSTATION-01",
            "11.0",
        )
        .await
        .expect("heartbeat 129009");
        assert_eq!(revoked_res.status, "REVOKED");
        assert!(!credentials.has_session_token("prod"));
        assert!(vault_dir.exists(), "129009 吊销必须保留本地离线隔离库");

        // 3. 129011 已擦除：产出 AlreadyWiped 安全告知供登录页高亮指纹重置按钮
        phase.lock().unwrap().insert("mode".into(), 3);
        let already_wiped = run_authenticated_heartbeat_core(
            &ext_runtime,
            &gateway,
            &credentials,
            &vault_manager,
            &ctx,
            "WORKSTATION-01",
            "11.0",
        )
        .await
        .expect("heartbeat 129011");
        assert_eq!(already_wiped.status, "ALREADY_WIPED");
        assert_eq!(
            already_wiped.security_notice.map(|n| n.kind),
            Some(DeviceSecurityNoticeKind::AlreadyWiped)
        );

        // 4. 匿名 /policy 拉取 FORCE 强更策略
        let policy = fetch_update_policy_core(&ext_runtime, &gateway, &ctx, None)
            .await
            .expect("policy");
        assert_eq!(policy.update_type, UpdatePolicyType::Force);
        assert!(policy.force_update);
        assert_eq!(policy.latest_version.as_deref(), Some("0.3.0"));
    }

    #[test]
    fn updater_pubkey_prefers_tauri_config_and_falls_back_to_compile_time_env() {
        let mut plugins = HashMap::new();
        plugins.insert(
            "updater".into(),
            json!({ "pubkey": "  config-pubkey-base64  " }),
        );
        let extracted = extract_updater_pubkey_from_plugins_config(&plugins);
        assert_eq!(extracted.as_deref(), Some("config-pubkey-base64"));
        assert_eq!(
            resolve_updater_pubkey_with_fallback(extracted.as_deref(), Some("env-pubkey-base64"))
                .as_deref(),
            Some("config-pubkey-base64")
        );

        let mut empty_plugins = HashMap::new();
        empty_plugins.insert("updater".into(), json!({ "pubkey": "   " }));
        let empty = extract_updater_pubkey_from_plugins_config(&empty_plugins);
        assert_eq!(empty, None);
        assert_eq!(
            resolve_updater_pubkey_with_fallback(empty.as_deref(), Some("env-pubkey-base64"))
                .as_deref(),
            Some("env-pubkey-base64")
        );
        assert_eq!(resolve_updater_pubkey_with_fallback(None, Some("  ")), None);
    }

    #[test]
    fn heartbeat_response_accepts_stringified_long_device_record_id() {
        let parsed: RawHeartbeatResponse = serde_json::from_value(json!({
            "deviceRecordId": "1889900112233445566",
            "updateType": "UP_TO_DATE",
            "forceUpdate": false
        }))
        .expect("heartbeat with string deviceRecordId");
        assert_eq!(parsed.device_record_id, 1_889_900_112_233_445_566);
    }
}
