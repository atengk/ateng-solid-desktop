//! 本机 6 位离线快捷 PIN 锁屏安全引擎（16 字节 CSPRNG 随机盐 + PBKDF2-HMAC-SHA256 100,000 轮）。
//!
//! 安全不变量：
//! - 仅接受 6 位纯数字 PIN，默认关闭、按 `(profileId, ownerTenantId, userId)` 独立开启；
//! - 密钥派生固定使用 16 字节随机盐 + PBKDF2-HMAC-SHA256（100,000 轮），恒定时间比对防侧信道；
//! - Linux 缺失 Secret Service（`KeyringMode::MemoryFallback`）时禁止开启持久化 PIN；
//! - 连续输错 5 次自动清空当前 Profile 的 `satoken-admin` 令牌与该账号 PIN 哈希并退回登录页，
//!   **绝不删除本地离线隔离库**（重登后可完整恢复历史数据）。
//!
//! @author Ateng
//! @since 2026-12-30

use std::collections::HashMap;
use std::sync::Mutex;

use pbkdf2::pbkdf2_hmac;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use subtle::ConstantTimeEq;

use super::secrets::{CredentialVault, KeyringMode};

/// PBKDF2-HMAC-SHA256 迭代轮数（Spec 13C 锁定 100,000 轮）
pub const PIN_PBKDF2_ITERATIONS: u32 = 100_000;
/// 随机盐长度（16 字节）
pub const PIN_SALT_LEN: usize = 16;
/// 派生摘要长度（32 字节）
pub const PIN_HASH_LEN: usize = 32;
/// 连续错误触发清令牌退登阈值
pub const PIN_MAX_ATTEMPTS: u8 = 5;

/// 校验 PIN 是否满足 6 位纯数字格式
pub fn validate_pin_format(pin: &str) -> Result<(), String> {
    if pin.len() != 6 || !pin.bytes().all(|b| b.is_ascii_digit()) {
        return Err("本机快捷锁屏 PIN 必须为 6 位纯数字".to_string());
    }
    Ok(())
}

/// 生成 16 字节 CSPRNG 随机盐并执行 PBKDF2-HMAC-SHA256（100,000 轮）派生编码串
pub fn derive_pin_record(pin: &str) -> Result<String, String> {
    validate_pin_format(pin)?;
    let mut salt = [0u8; PIN_SALT_LEN];
    getrandom::getrandom(&mut salt).map_err(|err| format!("生成安全随机盐失败: {err}"))?;
    let mut derived = [0u8; PIN_HASH_LEN];
    pbkdf2_hmac::<Sha256>(pin.as_bytes(), &salt, PIN_PBKDF2_ITERATIONS, &mut derived);
    Ok(format!(
        "v1${}${}${}",
        PIN_PBKDF2_ITERATIONS,
        hex::encode(salt),
        hex::encode(derived)
    ))
}

/// 离线恒定时间校验 6 位 PIN 与已存储 PBKDF2 编码串
pub fn verify_pin_record(pin: &str, encoded: &str) -> bool {
    if validate_pin_format(pin).is_err() {
        return false;
    }
    let parts: Vec<&str> = encoded.split('$').collect();
    if parts.len() != 4 || parts[0] != "v1" {
        return false;
    }
    let Ok(iterations) = parts[1].parse::<u32>() else {
        return false;
    };
    if iterations < 10_000 {
        return false;
    }
    let Ok(salt) = hex::decode(parts[2]) else {
        return false;
    };
    let Ok(expected) = hex::decode(parts[3]) else {
        return false;
    };
    if salt.len() != PIN_SALT_LEN || expected.len() != PIN_HASH_LEN {
        return false;
    }
    let mut derived = [0u8; PIN_HASH_LEN];
    pbkdf2_hmac::<Sha256>(pin.as_bytes(), &salt, iterations, &mut derived);
    bool::from(derived.ct_eq(expected.as_slice()))
}

/// 解锁校验结果
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PinVerifyOutcome {
    pub unlocked: bool,
    pub attempts_remaining: u8,
    pub wiped_session: bool,
}

/// 进程级 PIN 连续失败计数与策略执行器
#[derive(Default)]
pub struct PinLockManager {
    failures: Mutex<HashMap<String, u8>>,
}

impl PinLockManager {
    fn account_key(profile_id: &str, tenant_id: &str, user_id: &str) -> String {
        format!("{profile_id}\0{tenant_id}\0{user_id}")
    }

    /// 开启或修改当前账号 6 位快捷 PIN（若已开启则强制核验旧 PIN）
    pub fn configure_pin(
        &self,
        credentials: &CredentialVault,
        profile_id: &str,
        tenant_id: &str,
        user_id: &str,
        current_pin: Option<&str>,
        new_pin: &str,
    ) -> Result<(), String> {
        if credentials.mode() == KeyringMode::MemoryFallback {
            return Err(
                "当前系统密钥环不可用（Fail-Closed 进程内存态），无法开启持久化 PIN 锁屏"
                    .to_string(),
            );
        }
        validate_pin_format(new_pin)?;

        if let Some(existing) = credentials.get_pin_hash(profile_id, tenant_id, user_id)? {
            let Some(old_pin) = current_pin else {
                return Err("修改既有 PIN 前必须输入当前 6 位 PIN".to_string());
            };
            if !verify_pin_record(old_pin, &existing) {
                return Err("当前 PIN 校验未通过".to_string());
            }
        }

        let record = derive_pin_record(new_pin)?;
        credentials.set_pin_hash(profile_id, tenant_id, user_id, &record)?;
        self.reset_failures(profile_id, tenant_id, user_id);
        Ok(())
    }

    /// 核验旧 PIN 后关闭当前账号本机快捷 PIN 锁屏
    pub fn disable_pin(
        &self,
        credentials: &CredentialVault,
        profile_id: &str,
        tenant_id: &str,
        user_id: &str,
        current_pin: &str,
    ) -> Result<(), String> {
        let Some(existing) = credentials.get_pin_hash(profile_id, tenant_id, user_id)? else {
            return Ok(());
        };
        if !verify_pin_record(current_pin, &existing) {
            return Err("当前 PIN 不正确，无法关闭锁屏".to_string());
        }
        credentials.clear_pin_hash(profile_id, tenant_id, user_id)?;
        self.reset_failures(profile_id, tenant_id, user_id);
        Ok(())
    }

    /// 离线解锁校验：连错 5 次自动清空 `satoken-admin` 与 PIN 哈希（保留离线隔离库）
    pub fn verify_unlock(
        &self,
        credentials: &CredentialVault,
        profile_id: &str,
        tenant_id: &str,
        user_id: &str,
        pin: &str,
    ) -> Result<PinVerifyOutcome, String> {
        let Some(encoded) = credentials.get_pin_hash(profile_id, tenant_id, user_id)? else {
            return Err("当前账号尚未启用本机 PIN 锁屏".to_string());
        };

        if verify_pin_record(pin, &encoded) {
            self.reset_failures(profile_id, tenant_id, user_id);
            return Ok(PinVerifyOutcome {
                unlocked: true,
                attempts_remaining: PIN_MAX_ATTEMPTS,
                wiped_session: false,
            });
        }

        let key = Self::account_key(profile_id, tenant_id, user_id);
        let attempts = {
            let mut guard = self
                .failures
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let next = guard.get(&key).copied().unwrap_or(0).saturating_add(1);
            guard.insert(key.clone(), next);
            next
        };

        if attempts >= PIN_MAX_ATTEMPTS {
            let _ = credentials.clear_session_token(profile_id);
            let _ = credentials.clear_pin_hash(profile_id, tenant_id, user_id);
            self.reset_failures(profile_id, tenant_id, user_id);
            return Ok(PinVerifyOutcome {
                unlocked: false,
                attempts_remaining: 0,
                wiped_session: true,
            });
        }

        Ok(PinVerifyOutcome {
            unlocked: false,
            attempts_remaining: PIN_MAX_ATTEMPTS - attempts,
            wiped_session: false,
        })
    }

    /// 「忘记 PIN？重新登录并重置」逃生口：清理本机令牌与 PIN 哈希，保留离线隔离库
    pub fn forgot_pin_reset(
        &self,
        credentials: &CredentialVault,
        profile_id: &str,
        tenant_id: &str,
        user_id: &str,
    ) {
        let _ = credentials.clear_session_token(profile_id);
        let _ = credentials.clear_pin_hash(profile_id, tenant_id, user_id);
        self.reset_failures(profile_id, tenant_id, user_id);
    }

    pub fn reset_failures(&self, profile_id: &str, tenant_id: &str, user_id: &str) {
        let key = Self::account_key(profile_id, tenant_id, user_id);
        let mut guard = self
            .failures
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.remove(&key);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use tempfile::tempdir;

    use super::*;
    use crate::core::secrets::InMemorySecretBackend;
    use crate::core::vault::{ScopedLocalVault, VaultScope};

    #[test]
    fn pbkdf2_random_salt_derives_distinct_records_and_verifies_constant_time() {
        let r1 = derive_pin_record("246810").expect("derive 1");
        let r2 = derive_pin_record("246810").expect("derive 2");
        assert_ne!(r1, r2);
        assert!(r1.starts_with("v1$100000$"));
        assert!(verify_pin_record("246810", &r1));
        assert!(verify_pin_record("246810", &r2));
        assert!(!verify_pin_record("000000", &r1));
        assert!(!verify_pin_record("12345", &r1));
        assert!(!verify_pin_record("12345a", &r1));
    }

    #[test]
    fn memory_fallback_keyring_disables_persistent_pin() {
        let creds = CredentialVault::with_backend(
            Arc::new(InMemorySecretBackend::new(KeyringMode::MemoryFallback)),
            Some("no secret service".into()),
        );
        let mgr = PinLockManager::default();
        let err = mgr
            .configure_pin(&creds, "prod", "0", "1001", None, "135790")
            .expect_err("must block memory fallback");
        assert!(err.contains("密钥环"));
    }

    #[test]
    fn five_wrong_pins_wipe_token_and_pin_while_preserving_scoped_local_vault() {
        let dir = tempdir().expect("tempdir");
        let scope = VaultScope {
            profile_id: "prod".into(),
            owner_tenant_id: "0".into(),
            user_id: "1001".into(),
        };
        let vault = ScopedLocalVault::open(dir.path(), scope.clone()).expect("open vault");
        vault
            .set_meta("offline_note", "must_survive_pin_lockout")
            .expect("write vault meta");
        drop(vault);

        let creds = CredentialVault::with_backend(
            Arc::new(InMemorySecretBackend::new(KeyringMode::OsNative)),
            None,
        );
        creds
            .set_session_token("prod", "tok-live-session")
            .expect("seed token");

        let mgr = PinLockManager::default();
        mgr.configure_pin(&creds, "prod", "0", "1001", None, "654321")
            .expect("configure pin");
        assert!(creds.has_pin_hash("prod", "0", "1001"));

        for expected_remaining in [4u8, 3, 2, 1] {
            let outcome = mgr
                .verify_unlock(&creds, "prod", "0", "1001", "111111")
                .expect("wrong pin");
            assert!(!outcome.unlocked);
            assert!(!outcome.wiped_session);
            assert_eq!(outcome.attempts_remaining, expected_remaining);
            assert!(creds.has_session_token("prod"));
        }

        // 第 5 次错码：清空 satoken-admin 与 PIN 哈希，但完整保留离线隔离库
        let fifth = mgr
            .verify_unlock(&creds, "prod", "0", "1001", "111111")
            .expect("fifth wrong pin");
        assert!(!fifth.unlocked);
        assert!(fifth.wiped_session);
        assert_eq!(fifth.attempts_remaining, 0);
        assert!(!creds.has_session_token("prod"));
        assert!(!creds.has_pin_hash("prod", "0", "1001"));

        let reopened = ScopedLocalVault::open(dir.path(), scope).expect("reopen vault");
        assert_eq!(
            reopened
                .get_meta("offline_note")
                .expect("read meta")
                .as_deref(),
            Some("must_survive_pin_lockout")
        );
    }
}
