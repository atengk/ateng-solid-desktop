//! 持久化终端指纹 `X-Device-Id` 生成、格式校验与手动重置模块。
//!
//! 约束：
//! - 严格满足后端白名单正则 `^[a-zA-Z0-9._:-]{8,64}$`；
//! - 固定生成格式 `dt-<os>-<uuid_hex32>`（39 字符），落盘于非敏 `tauri-plugin-store`；
//! - 常规登出与远程擦除保持稳定以兼容管理员恢复信任，仅遇 `129011` 时由员工主动触发重置。
//!
//! @author Ateng
//! @since 2026-12-30

use uuid::Uuid;

/// 校验终端指纹是否满足后端白名单格式 `^[a-zA-Z0-9._:-]{8,64}$`
pub fn is_valid_device_id(value: &str) -> bool {
    let len = value.len();
    if !(8..=64).contains(&len) {
        return false;
    }
    value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

/// 生成符合契约的持久终端指纹（`dt-<os>-<uuid_hex32>`）
pub fn generate_device_id() -> String {
    let os_tag = match std::env::consts::OS {
        "windows" => "win",
        "macos" => "mac",
        "linux" => "lnx",
        _ => "dsk",
    };
    let raw_hex = Uuid::new_v4().simple().to_string();
    format!("dt-{os_tag}-{raw_hex}")
}

/// 返回后端 `X-App-Platform` 标准大写枚举值（`WINDOWS` / `MACOS` / `LINUX`）
pub fn current_app_platform_header() -> &'static str {
    match std::env::consts::OS {
        "windows" => "WINDOWS",
        "macos" => "MACOS",
        "linux" => "LINUX",
        _ => "DESKTOP",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_device_id_matches_backend_contract() {
        let id = generate_device_id();
        assert!(id.starts_with("dt-"));
        assert_eq!(id.len(), 39);
        assert!(is_valid_device_id(&id));
    }

    #[test]
    fn device_id_validator_rejects_short_long_or_invalid_chars() {
        assert!(!is_valid_device_id("short"));
        assert!(!is_valid_device_id(&"a".repeat(65)));
        assert!(!is_valid_device_id("dt-win-bad space"));
        assert!(!is_valid_device_id("dt-win-bad/slash"));
        assert!(is_valid_device_id("dt-win-0123456789abcdef:ok_1.2"));
    }
}
