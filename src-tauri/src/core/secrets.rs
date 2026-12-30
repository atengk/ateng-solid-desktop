//! 三层存储层 ①：高敏凭据存储（OS Keyring + Fail-Closed 纯进程内存降级）。
//!
//! 安全红线：
//! - Service 名称严格绑定应用 `APP_IDENTIFIER`；
//! - 按 `profileId` 隔离 `satoken-admin` 槽位，按 `(profileId, ownerTenantId, userId)` 隔离 PIN 槽位
//!   与 `ext-desktop` 设备防伪凭据槽 `{ deviceRecordId, deviceSecret }`（401 清态与常规登出绝不误删）；
//! - Linux 缺失 Secret Service 守护进程时 Fail-Closed 自动降级为纯进程内存态，严禁明文落盘；
//! - 仅在 `#[cfg(debug_assertions)]` 开发编译态支持显式环境变量 `SOLID_DESKTOP_DEV_MEMORY_KEYRING=1`
//!   切入内存桩以缓解 macOS 未签名重编弹窗，Release 产物物理不含此分支。
//!
//! @author Ateng
//! @since 2026-12-30

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use keyring::{Entry, Error as KeyringError};
use serde::{Deserialize, Serialize};

/// 凭据存储运行模式
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum KeyringMode {
    /// 操作系统原生安全凭据库（Windows Credential Manager / macOS Keychain / Linux Secret Service）
    OsNative,
    /// Linux 缺失 Secret Service 等异常场景下的 Fail-Closed 纯进程内存态（零明文落盘）
    MemoryFallback,
    /// 仅开发编译态显式开启的内存桩
    DevMemory,
}

/// 凭据存储最外缘薄 Trait 接缝（便于最高接缝单测注入内存桩）
pub trait SecretBackend: Send + Sync {
    fn set_secret(&self, account: &str, secret: &str) -> Result<(), String>;
    fn get_secret(&self, account: &str) -> Result<Option<String>, String>;
    fn delete_secret(&self, account: &str) -> Result<(), String>;
    fn mode(&self) -> KeyringMode;
}

/// 纯进程内存凭据后端（服务 Fail-Closed 降级、开发内存桩与离线单测）
pub struct InMemorySecretBackend {
    mode: KeyringMode,
    entries: Mutex<HashMap<String, String>>,
}

impl InMemorySecretBackend {
    pub fn new(mode: KeyringMode) -> Self {
        Self {
            mode,
            entries: Mutex::new(HashMap::new()),
        }
    }
}

impl SecretBackend for InMemorySecretBackend {
    fn set_secret(&self, account: &str, secret: &str) -> Result<(), String> {
        let mut guard = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.insert(account.to_string(), secret.to_string());
        Ok(())
    }

    fn get_secret(&self, account: &str) -> Result<Option<String>, String> {
        let guard = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(guard.get(account).cloned())
    }

    fn delete_secret(&self, account: &str) -> Result<(), String> {
        let mut guard = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.remove(account);
        Ok(())
    }

    fn mode(&self) -> KeyringMode {
        self.mode
    }
}

/// 操作系统原生 Keyring 后端（Service 绑定应用 `APP_IDENTIFIER`）
pub struct OsKeyringBackend {
    service: String,
}

impl OsKeyringBackend {
    pub fn new(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
        }
    }

    /// 探活系统密钥环守护进程是否可用（区分正常空条目与守护进程缺失）
    pub fn probe(&self) -> Result<(), String> {
        let entry = Entry::new(&self.service, "__solid_desktop_health_probe__")
            .map_err(|err| format!("初始化系统密钥环条目失败: {err}"))?;
        match entry.get_password() {
            Ok(_) | Err(KeyringError::NoEntry) => Ok(()),
            Err(err) => Err(format!("系统密钥环服务不可用: {err}")),
        }
    }
}

impl SecretBackend for OsKeyringBackend {
    fn set_secret(&self, account: &str, secret: &str) -> Result<(), String> {
        let entry = Entry::new(&self.service, account)
            .map_err(|err| format!("创建密钥环句柄失败: {err}"))?;
        entry
            .set_password(secret)
            .map_err(|err| format!("写入系统密钥环失败: {err}"))
    }

    fn get_secret(&self, account: &str) -> Result<Option<String>, String> {
        let entry = Entry::new(&self.service, account)
            .map_err(|err| format!("创建密钥环句柄失败: {err}"))?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(KeyringError::NoEntry) => Ok(None),
            Err(err) => Err(format!("读取系统密钥环失败: {err}")),
        }
    }

    fn delete_secret(&self, account: &str) -> Result<(), String> {
        let entry = Entry::new(&self.service, account)
            .map_err(|err| format!("创建密钥环句柄失败: {err}"))?;
        match entry.delete_credential() {
            Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
            Err(err) => Err(format!("清理系统密钥环失败: {err}")),
        }
    }

    fn mode(&self) -> KeyringMode {
        KeyringMode::OsNative
    }
}

/// 三维隔离的 `ext-desktop` 设备防伪凭据载荷（按 `profileId × ownerTenantId × userId` 落于 OS Keyring，严禁出 Rust）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceProofCredential {
    /// 服务端签发的桌面终端台账主键（`ext_desktop_device.id`，用于消歧共享工位机多账号记录）
    pub device_record_id: i64,
    /// 服务端一次性下发的 32 字节高熵对称防伪密钥
    pub device_secret: String,
}

/// 高敏凭据统一门面（封装槽位命名空间隔离与 Fail-Closed 降级逻辑）
pub struct CredentialVault {
    backend: Arc<dyn SecretBackend>,
    degraded_reason: Option<String>,
}

impl CredentialVault {
    /// 启动期探测并构建凭据库（遇系统密钥环不可用自动 Fail-Closed 切纯进程内存态，零明文落盘）
    pub fn initialize(service: &str) -> Self {
        #[cfg(debug_assertions)]
        if std::env::var("SOLID_DESKTOP_DEV_MEMORY_KEYRING").as_deref() == Ok("1") {
            log::warn!(
                "已通过 SOLID_DESKTOP_DEV_MEMORY_KEYRING=1 启用开发态内存密钥环桩（进程退出后清空）"
            );
            return Self {
                backend: Arc::new(InMemorySecretBackend::new(KeyringMode::DevMemory)),
                degraded_reason: Some(
                    "当前处于开发态内存密钥环模式（SOLID_DESKTOP_DEV_MEMORY_KEYRING=1），重启应用后需重新登录。"
                        .to_string(),
                ),
            };
        }

        let os_backend = OsKeyringBackend::new(service);
        match os_backend.probe() {
            Ok(()) => Self {
                backend: Arc::new(os_backend),
                degraded_reason: None,
            },
            Err(reason) => {
                log::warn!(
                    "系统密钥环不可用，已 Fail-Closed 降级为纯进程内存态（严禁明文落盘）: {reason}"
                );
                Self {
                    backend: Arc::new(InMemorySecretBackend::new(KeyringMode::MemoryFallback)),
                    degraded_reason: Some(format!(
                        "未检测到可用的系统密钥环服务（{reason}），登录会话仅暂存当前进程内存、严禁明文落盘，重启应用后需重新登录。"
                    )),
                }
            }
        }
    }

    /// 供单元测试注入自定义后端（如内存桩）
    pub fn with_backend(backend: Arc<dyn SecretBackend>, degraded_reason: Option<String>) -> Self {
        Self {
            backend,
            degraded_reason,
        }
    }

    pub fn mode(&self) -> KeyringMode {
        self.backend.mode()
    }

    pub fn degraded_reason(&self) -> Option<String> {
        self.degraded_reason.clone()
    }

    fn session_token_key(profile_id: &str) -> String {
        format!("session:{profile_id}:satoken-admin")
    }

    fn device_secret_key(profile_id: &str) -> String {
        format!("ext-desktop:{profile_id}:device-secret")
    }

    fn scoped_device_proof_key(profile_id: &str, owner_tenant_id: &str, user_id: &str) -> String {
        format!("ext-desktop:{profile_id}:{owner_tenant_id}:{user_id}:device-proof")
    }

    fn pin_hash_key(profile_id: &str, owner_tenant_id: &str, user_id: &str) -> String {
        format!("pin:{profile_id}:{owner_tenant_id}:{user_id}")
    }

    /// 写入指定连接配置的 `satoken-admin` 令牌
    pub fn set_session_token(&self, profile_id: &str, token: &str) -> Result<(), String> {
        self.backend
            .set_secret(&Self::session_token_key(profile_id), token)
    }

    /// 读取指定连接配置的 `satoken-admin` 令牌（仅限 Rust 网关内部消费，绝不返回给 WebView）
    pub fn get_session_token(&self, profile_id: &str) -> Result<Option<String>, String> {
        self.backend
            .get_secret(&Self::session_token_key(profile_id))
    }

    /// 仅判断指定连接配置是否存在本地会话令牌（不泄露令牌值）
    pub fn has_session_token(&self, profile_id: &str) -> bool {
        self.get_session_token(profile_id)
            .ok()
            .flatten()
            .is_some_and(|v| !v.is_empty())
    }

    /// 清理指定连接配置的 `satoken-admin` 令牌（保留 `ext-desktop` 设备防伪凭据槽）
    pub fn clear_session_token(&self, profile_id: &str) -> Result<(), String> {
        self.backend
            .delete_secret(&Self::session_token_key(profile_id))
    }

    /// 写入预留给 `ext-desktop` 的旧单维设备防伪凭据槽（仅保留兼容旧调用，新逻辑统一使用三维 `set_device_proof`）
    pub fn set_device_secret(&self, profile_id: &str, secret: &str) -> Result<(), String> {
        self.backend
            .set_secret(&Self::device_secret_key(profile_id), secret)
    }

    /// 读取预留给 `ext-desktop` 的旧单维设备防伪凭据槽
    pub fn get_device_secret(&self, profile_id: &str) -> Result<Option<String>, String> {
        self.backend
            .get_secret(&Self::device_secret_key(profile_id))
    }

    /// 写入按 `(profileId, ownerTenantId, userId)` 三维隔离的设备防伪凭据（401 清态与常规登出绝不误删）
    pub fn set_device_proof(
        &self,
        profile_id: &str,
        owner_tenant_id: &str,
        user_id: &str,
        proof: &DeviceProofCredential,
    ) -> Result<(), String> {
        let serialized =
            serde_json::to_string(proof).map_err(|err| format!("序列化设备防伪凭据失败: {err}"))?;
        self.backend.set_secret(
            &Self::scoped_device_proof_key(profile_id, owner_tenant_id, user_id),
            &serialized,
        )
    }

    /// 读取指定 `(profileId, ownerTenantId, userId)` 对应的设备防伪凭据（严禁返回前端 WebView）
    pub fn get_device_proof(
        &self,
        profile_id: &str,
        owner_tenant_id: &str,
        user_id: &str,
    ) -> Result<Option<DeviceProofCredential>, String> {
        let Some(raw) = self.backend.get_secret(&Self::scoped_device_proof_key(
            profile_id,
            owner_tenant_id,
            user_id,
        ))?
        else {
            return Ok(None);
        };
        let parsed = serde_json::from_str::<DeviceProofCredential>(&raw)
            .map_err(|err| format!("解析设备防伪凭据失败: {err}"))?;
        Ok(Some(parsed))
    }

    /// 清理指定 `(profileId, ownerTenantId, userId)` 的设备防伪凭据（仅在 `129010` 远程擦除闭环调用）
    pub fn clear_device_proof(
        &self,
        profile_id: &str,
        owner_tenant_id: &str,
        user_id: &str,
    ) -> Result<(), String> {
        self.backend.delete_secret(&Self::scoped_device_proof_key(
            profile_id,
            owner_tenant_id,
            user_id,
        ))
    }

    /// 写入本机 6 位快捷 PIN 盐与哈希串（仅在非 `MemoryFallback` 密钥环可用态允许持久化）
    pub fn set_pin_hash(
        &self,
        profile_id: &str,
        owner_tenant_id: &str,
        user_id: &str,
        encoded_record: &str,
    ) -> Result<(), String> {
        if self.mode() == KeyringMode::MemoryFallback {
            return Err(
                "当前系统密钥环不可用（Fail-Closed 进程内存态），已禁用持久化 PIN 锁屏".to_string(),
            );
        }
        self.backend.set_secret(
            &Self::pin_hash_key(profile_id, owner_tenant_id, user_id),
            encoded_record,
        )
    }

    /// 读取本机 6 位快捷 PIN 盐与哈希串
    pub fn get_pin_hash(
        &self,
        profile_id: &str,
        owner_tenant_id: &str,
        user_id: &str,
    ) -> Result<Option<String>, String> {
        if self.mode() == KeyringMode::MemoryFallback {
            return Ok(None);
        }
        self.backend
            .get_secret(&Self::pin_hash_key(profile_id, owner_tenant_id, user_id))
    }

    /// 判断当前账号是否已启用本机 6 位快捷 PIN 锁屏
    pub fn has_pin_hash(&self, profile_id: &str, owner_tenant_id: &str, user_id: &str) -> bool {
        self.get_pin_hash(profile_id, owner_tenant_id, user_id)
            .ok()
            .flatten()
            .is_some_and(|v| !v.is_empty())
    }

    /// 清理本机 6 位快捷 PIN 哈希槽（预留给 PIN 锁屏与 5 次错码退登消费）
    pub fn clear_pin_hash(
        &self,
        profile_id: &str,
        owner_tenant_id: &str,
        user_id: &str,
    ) -> Result<(), String> {
        self.backend
            .delete_secret(&Self::pin_hash_key(profile_id, owner_tenant_id, user_id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_tokens_are_isolated_per_profile_and_preserve_device_secret() {
        let vault = CredentialVault::with_backend(
            Arc::new(InMemorySecretBackend::new(KeyringMode::MemoryFallback)),
            Some("fallback".into()),
        );
        assert_eq!(vault.mode(), KeyringMode::MemoryFallback);

        vault
            .set_session_token("prod", "tok-prod-secret")
            .expect("set prod token");
        vault
            .set_session_token("stage", "tok-stage-secret")
            .expect("set stage token");
        vault
            .set_device_secret("prod", "dev-secret-keep-on-401")
            .expect("set device secret");

        assert_eq!(
            vault
                .get_session_token("prod")
                .expect("get prod")
                .as_deref(),
            Some("tok-prod-secret")
        );
        assert_eq!(
            vault
                .get_session_token("stage")
                .expect("get stage")
                .as_deref(),
            Some("tok-stage-secret")
        );

        // 清理会话令牌时不得误删其他环境令牌，亦不得误删 ext-desktop 设备防伪凭据
        vault.clear_session_token("prod").expect("clear prod");
        assert!(!vault.has_session_token("prod"));
        assert!(vault.has_session_token("stage"));
        assert_eq!(
            vault
                .get_device_secret("prod")
                .expect("keep device secret")
                .as_deref(),
            Some("dev-secret-keep-on-401")
        );
    }

    #[test]
    fn scoped_device_proofs_isolate_shared_workstation_accounts() {
        let vault = CredentialVault::with_backend(
            Arc::new(InMemorySecretBackend::new(KeyringMode::OsNative)),
            None,
        );
        let proof_a = DeviceProofCredential {
            device_record_id: 10001,
            device_secret: "secret-alice".into(),
        };
        let proof_b = DeviceProofCredential {
            device_record_id: 10002,
            device_secret: "secret-bob".into(),
        };

        vault
            .set_device_proof("prod", "10", "u-alice", &proof_a)
            .expect("set alice proof");
        vault
            .set_device_proof("prod", "10", "u-bob", &proof_b)
            .expect("set bob proof");

        // 清理会话令牌不得误删三维防伪凭据
        vault
            .set_session_token("prod", "tok-live")
            .expect("set token");
        vault.clear_session_token("prod").expect("clear token");
        assert_eq!(
            vault
                .get_device_proof("prod", "10", "u-alice")
                .expect("get alice"),
            Some(proof_a.clone())
        );
        assert_eq!(
            vault
                .get_device_proof("prod", "10", "u-bob")
                .expect("get bob"),
            Some(proof_b.clone())
        );

        // 仅粉碎账号 A 凭据不伤同机账号 B
        vault
            .clear_device_proof("prod", "10", "u-alice")
            .expect("clear alice");
        assert_eq!(
            vault
                .get_device_proof("prod", "10", "u-alice")
                .expect("alice cleared"),
            None
        );
        assert_eq!(
            vault
                .get_device_proof("prod", "10", "u-bob")
                .expect("bob intact"),
            Some(proof_b)
        );
    }
}
