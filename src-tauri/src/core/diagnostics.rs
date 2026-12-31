//! 一键脱敏诊断排障包（`.zip`）导出管道。
//!
//! 汇总本机非敏感运行环境摘要与最近滚动日志，经强正则脱敏管道彻底剥离
//! `satoken-admin`、`Authorization: Bearer`、`Cookie` / `Set-Cookie`、密码、提取码、
//! MFA 密钥、`otpauth://`、PBKDF2 哈希与设备签名等高敏信息后打包为标准 `.zip`。
//!
//! @author Ateng
//! @since 2026-12-30

use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

const MAX_LOG_FILES: usize = 5;
const MAX_SINGLE_LOG_BYTES: usize = 2 * 1024 * 1024;
const REDACTED: &str = "[REDACTED]";

/// 诊断包导出结果摘要
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsExportResult {
    pub file_path: String,
    pub included_log_files: usize,
    pub archive_bytes: u64,
}

/// 写入诊断包 `summary.json` 的非敏感运行环境摘要
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsSummary {
    pub app_version: String,
    pub platform: String,
    pub arch: String,
    pub keyring_mode: String,
    pub auth_status: String,
    pub active_profile_name: Option<String>,
    pub active_api_base_url: Option<String>,
    pub allow_insecure_http: bool,
    pub device_id: String,
    pub close_behavior: String,
    pub pin_enabled: bool,
    pub idle_lock_minutes: u32,
    pub enabled_extensions: Vec<String>,
    pub exported_at_epoch_secs: i64,
}

fn sanitization_rules() -> &'static [(Regex, &'static str)] {
    static RULES: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    RULES
        .get_or_init(|| {
            let specs: &[(&str, &str)] = &[
                // 1. Authorization: Bearer <token> 与独立 Bearer 令牌
                (
                    r"(?i)(authorization\s*[:=]\s*bearer\s+)[^\s,;'\x22\r\n]+",
                    "${1}[REDACTED]",
                ),
                (r"(?i)(\bbearer\s+)[A-Za-z0-9._~+/=-]{8,}", "${1}[REDACTED]"),
                // 2. satoken-admin 请求头或键值
                (
                    r"(?i)(satoken-admin\s*[:=]\s*[\x22']?)[^\s,;'\x22\r\n]+",
                    "${1}[REDACTED]",
                ),
                // 3. Cookie / Set-Cookie 整行值
                (r"(?i)((?:set-)?cookie\s*[:=]\s*)[^\r\n]+", "${1}[REDACTED]"),
                // 4. JSON 字符串型高敏字段（令牌、密码、提取码、MFA 密钥、恢复码、签名）
                (
                    r#"(?i)("(?:satoken-admin|tokenValue|accessToken|refreshToken|password|oldPassword|newPassword|passwd|secret|deviceSecret|mfaSecret|challengeToken|mfaChallengeToken|extractCode|recoveryCode|signature|x-signature)"\s*:\s*")[^"]*(")"#,
                    "${1}[REDACTED]${2}",
                ),
                // 5. Key=Value / Header 形态高敏字段
                (
                    r"(?i)((?:password|oldPassword|newPassword|passwd|deviceSecret|mfaSecret|extractCode|recoveryCode|challengeToken|tokenValue|x-signature|signature)\s*[:=]\s*[\x22']?)[^\s,;'\x22&\r\n]+",
                    "${1}[REDACTED]",
                ),
                // 6. otpauth://totp/... 二维码 URI
                (r"(?i)otpauth://[^\s'\x22<>]+", "otpauth://[REDACTED]"),
                // 7. PBKDF2 编码哈希串
                (r"v1\$\d+\$[0-9a-fA-F]+\$[0-9a-fA-F]+", "v1$[REDACTED]"),
            ];

            specs
                .iter()
                .filter_map(|(pattern, replacement)| {
                    Regex::new(pattern).ok().map(|re| (re, *replacement))
                })
                .collect()
        })
        .as_slice()
}

/// 对任意日志或诊断文本执行全量强正则脱敏
pub fn sanitize_diagnostics_text(input: &str) -> String {
    let mut output = input.to_string();
    for (regex, replacement) in sanitization_rules() {
        output = regex.replace_all(&output, *replacement).into_owned();
    }
    output
}

fn collect_recent_log_files(log_dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(log_dir) else {
        return Vec::new();
    };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            if !path.is_file() {
                return None;
            }
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
            if !ext.eq_ignore_ascii_case("log") && !ext.eq_ignore_ascii_case("txt") {
                return None;
            }
            let modified = entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .unwrap_or(std::time::UNIX_EPOCH);
            Some((modified, path))
        })
        .collect();

    files.sort_by_key(|a| std::cmp::Reverse(a.0));
    files
        .into_iter()
        .take(MAX_LOG_FILES)
        .map(|(_, path)| path)
        .collect()
}

/// 将脱敏后的运行环境摘要与最近滚动日志打包导出为标准 `.zip` 压缩包
pub fn export_sanitized_diagnostics_zip(
    output_path: &Path,
    log_dir: Option<&Path>,
    summary: &DiagnosticsSummary,
) -> Result<DiagnosticsExportResult, String> {
    let is_zip = output_path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"));
    if !is_zip {
        return Err("诊断排障包仅允许保存为 .zip 压缩格式".to_string());
    }

    let file = File::create(output_path).map_err(|err| format!("创建诊断包目标文件失败: {err}"))?;
    let mut zip = ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    let summary_json = serde_json::to_string_pretty(summary)
        .map_err(|err| format!("序列化诊断摘要失败: {err}"))?;
    let sanitized_summary = sanitize_diagnostics_text(&summary_json);
    zip.start_file("summary.json", options)
        .map_err(|err| format!("写入 summary.json 条目失败: {err}"))?;
    zip.write_all(sanitized_summary.as_bytes())
        .map_err(|err| format!("写入 summary.json 内容失败: {err}"))?;

    let mut included_log_files = 0usize;
    if let Some(dir) = log_dir {
        for log_path in collect_recent_log_files(dir) {
            let Ok(raw_bytes) = fs::read(&log_path) else {
                continue;
            };
            let slice = if raw_bytes.len() > MAX_SINGLE_LOG_BYTES {
                &raw_bytes[raw_bytes.len() - MAX_SINGLE_LOG_BYTES..]
            } else {
                raw_bytes.as_slice()
            };
            let raw_text = String::from_utf8_lossy(slice);
            let sanitized = sanitize_diagnostics_text(&raw_text);
            let file_name = log_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("desktop.log");
            let entry_name = format!("logs/{file_name}");
            zip.start_file(entry_name, options)
                .map_err(|err| format!("写入日志条目失败: {err}"))?;
            zip.write_all(sanitized.as_bytes())
                .map_err(|err| format!("写入日志内容失败: {err}"))?;
            included_log_files += 1;
        }
    }

    if included_log_files == 0 {
        zip.start_file("logs/README.txt", options)
            .map_err(|err| format!("写入占位说明失败: {err}"))?;
        zip.write_all(
            format!("当前日志目录暂无可读日志文件；已导出脱敏环境摘要 ({REDACTED} 规则已启用)。\n")
                .as_bytes(),
        )
        .map_err(|err| format!("写入占位内容失败: {err}"))?;
    }

    zip.finish()
        .map_err(|err| format!("完成诊断包归档失败: {err}"))?;

    let archive_bytes = fs::metadata(output_path).map(|m| m.len()).unwrap_or(0);
    Ok(DiagnosticsExportResult {
        file_path: output_path.display().to_string(),
        included_log_files,
        archive_bytes,
    })
}

#[cfg(test)]
mod tests {
    use std::io::Read;

    use tempfile::tempdir;
    use zip::ZipArchive;

    use super::*;

    #[test]
    fn exported_zip_strips_all_sensitive_tokens_cookies_passwords_and_signatures() {
        let dir = tempdir().expect("tempdir");
        let log_dir = dir.path().join("logs");
        fs::create_dir_all(&log_dir).expect("mkdir logs");

        let sensitive_log = [
            "INFO satoken-admin: SECRET_SATOKEN_VALUE_999",
            "DEBUG Authorization: Bearer SECRET_BEARER_JWT_888",
            "DEBUG Cookie: SESSION=SECRET_COOKIE_777; theme=dark",
            r#"WARN body={"password":"SECRET_PASS_666","oldPassword":"OLD_PASS_555","newPassword":"NEW_PASS_444","extractCode":"EXT_CODE_333","mfaSecret":"JBSWY3DPEHPK3PXP","signature":"HMAC_SIG_222"}"#,
            "DEBUG otpauth://totp/ExampleIssuer:alice?secret=OTPAUTH_SECRET_111&issuer=ExampleIssuer",
            "DEBUG x-signature=SIG_HEADER_000 deviceSecret=DEV_SECRET_XYZ",
            "DEBUG pinHash=v1$100000$00112233445566778899aabbccddeeff$deadbeefcafe0123456789abcdef0123",
        ]
        .join("\n");
        fs::write(log_dir.join("desktop-runtime.log"), sensitive_log).expect("write log");

        let out_zip = dir.path().join("desktop-diag-20261230-150000.zip");
        let summary = DiagnosticsSummary {
            app_version: "0.1.0".into(),
            platform: "linux".into(),
            arch: "x86_64".into(),
            keyring_mode: "os_native".into(),
            auth_status: "authenticated".into(),
            active_profile_name: Some("生产环境".into()),
            active_api_base_url: Some("https://api.example.com".into()),
            allow_insecure_http: false,
            device_id: "dt-lnx-0123456789abcdef0123456789abcdef".into(),
            close_behavior: "quit".into(),
            pin_enabled: true,
            idle_lock_minutes: 15,
            enabled_extensions: vec![],
            exported_at_epoch_secs: 1_798_614_000,
        };

        let result = export_sanitized_diagnostics_zip(&out_zip, Some(&log_dir), &summary)
            .expect("export zip");
        assert_eq!(result.included_log_files, 1);
        assert!(result.archive_bytes > 0);

        let archive_file = File::open(&out_zip).expect("open zip");
        let mut archive = ZipArchive::new(archive_file).expect("read zip archive");
        assert_eq!(archive.len(), 2);

        let forbidden_secrets = [
            "SECRET_SATOKEN_VALUE_999",
            "SECRET_BEARER_JWT_888",
            "SECRET_COOKIE_777",
            "SECRET_PASS_666",
            "OLD_PASS_555",
            "NEW_PASS_444",
            "EXT_CODE_333",
            "JBSWY3DPEHPK3PXP",
            "HMAC_SIG_222",
            "OTPAUTH_SECRET_111",
            "SIG_HEADER_000",
            "DEV_SECRET_XYZ",
            "deadbeefcafe0123456789abcdef0123",
        ];

        for idx in 0..archive.len() {
            let mut entry = archive.by_index(idx).expect("entry");
            let mut text = String::new();
            entry.read_to_string(&mut text).expect("read entry text");
            for secret in forbidden_secrets {
                assert!(
                    !text.contains(secret),
                    "诊断包文件 {} 泄露了敏感串 {}",
                    entry.name(),
                    secret
                );
            }
        }
    }
}
