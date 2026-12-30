//! `ext-task-center` 官方桌面扩展原生运行时模块（与 `ext-file`、`ext-notice` 严格零横向耦合）。
//!
//! 核心职责：
//! 1. **异步任务产物安全下载至 `$DOWNLOAD` 并高亮定位**：
//!    - 经 Rust 托管网关调用 `GET /admin/ext/task-center/my/tasks/{id}/download-url` 获取 5 分钟现签短链
//!      （严禁向 WebView 暴露 `satoken-admin`），流式下载至系统 `$DOWNLOAD` 目录并自动避免同名覆写，
//!      下载完成后调用 `tauri-plugin-opener` `reveal_item_in_dir` 在资源管理器 / Finder 中高亮选中；
//! 2. **进行中异步任务计数跨窗口广播**：
//!    - 将进行中任务数同步至 Core `ExtensionRuntimeHub`（键 `task-center`），自动聚合驱动顶栏唯一
//!      「传输与任务」入口徽标与抽屉 Tab 角标。
//!
//! @author Ateng
//! @since 2026-12-30

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;
use uuid::Uuid;

use crate::core::commands::{build_gateway_context, handle_session_expired};
use crate::core::extension_hub::{broadcast_extension_hub, ExtensionRuntimeHub};
use crate::core::gateway::{ApiErrorKind, DesktopApiError, GatewayRequestContext, GatewayRuntime};
use crate::core::state::ShellRuntimeState;
use crate::core::vault::VaultManager;

// ==================== 协议数据结构（与后端 `TaskDownloadUrlVO` 1:1 对齐） ====================

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskDownloadUrlVo {
    #[serde(deserialize_with = "deserialize_string_or_i64")]
    task_id: String,
    url: String,
    #[serde(default)]
    filename: Option<String>,
}

/// 异步任务产物下载并在文件管理器高亮定位执行结果
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TaskArtifactDownloadResult {
    pub task_id: String,
    pub filename: String,
    pub local_path: String,
    pub byte_size: u64,
    pub revealed_in_dir: bool,
}

fn deserialize_string_or_i64<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = Value::deserialize(deserializer)?;
    match val {
        Value::String(s) => Ok(s),
        Value::Number(n) => Ok(n.to_string()),
        _ => Ok(String::new()),
    }
}

// ==================== 文件管理器定位最外缘薄 Trait 接缝 ====================

/// 系统文件管理器高亮定位本地文件的最外缘薄端口（生产调 `tauri-plugin-opener`，单测注入内存桩）
pub trait TaskArtifactRevealerPort: Send + Sync {
    fn reveal_item_in_dir(&self, path: &Path) -> Result<(), String>;
}

struct TauriTaskArtifactRevealer {
    app: AppHandle,
}

impl TauriTaskArtifactRevealer {
    fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl TaskArtifactRevealerPort for TauriTaskArtifactRevealer {
    fn reveal_item_in_dir(&self, path: &Path) -> Result<(), String> {
        self.app
            .opener()
            .reveal_item_in_dir(path)
            .map_err(|err| format!("在文件管理器中定位任务产物失败: {err}"))
    }
}

// ==================== 文件名净化与核心下载定位逻辑 ====================

/// 校验异步任务主键（仅允许纯数字雪花 ID，杜绝路径注入）
pub fn validate_task_id(raw_id: &str) -> Result<String, DesktopApiError> {
    let trimmed = raw_id.trim();
    if trimmed.is_empty() || trimmed.len() > 32 || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err(DesktopApiError::invalid_request(
            "异步任务编号不合法，仅允许数字标识",
        ));
    }
    Ok(trimmed.to_string())
}

/// 净化产物文件名防路径穿越与非法字符（与 `ext-file` 保持独立实现，严守扩展间零横向依赖）
pub fn sanitize_artifact_filename(raw_name: &str, task_id: &str) -> String {
    let base = raw_name.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let mut cleaned = String::with_capacity(base.len());
    for ch in base.chars() {
        let forbidden = ch.is_control()
            || matches!(
                ch,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'
            );
        if forbidden {
            cleaned.push('_');
        } else {
            cleaned.push(ch);
        }
    }
    while cleaned.contains("..") {
        cleaned = cleaned.replace("..", "_");
    }
    let trimmed = cleaned.trim_matches(['.', ' ', '_']);
    if trimmed.is_empty() {
        format!("task-{task_id}-artifact.bin")
    } else if trimmed.chars().count() > 120 {
        trimmed.chars().take(120).collect()
    } else {
        trimmed.to_string()
    }
}

fn resolve_non_clobber_path(download_dir: &Path, safe_name: &str) -> PathBuf {
    let candidate = download_dir.join(safe_name);
    if !candidate.exists() {
        return candidate;
    }
    let (stem, ext) = match safe_name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && !e.is_empty() && e.len() <= 16 => (s, Some(e)),
        _ => (safe_name, None),
    };
    for idx in 1..=999 {
        let name = match ext {
            Some(e) => format!("{stem} ({idx}).{e}"),
            None => format!("{stem} ({idx})"),
        };
        let next = download_dir.join(name);
        if !next.exists() {
            return next;
        }
    }
    download_dir.join(format!("{}-{safe_name}", Uuid::new_v4().simple()))
}

/// 下载异步任务产物至系统 `$DOWNLOAD` 目录并在资源管理器/Finder 中高亮定位（纯可测核心）
pub async fn download_and_reveal_task_artifact_core(
    gateway: &GatewayRuntime,
    revealer: &dyn TaskArtifactRevealerPort,
    ctx: &GatewayRequestContext,
    download_dir: &Path,
    raw_task_id: &str,
    preferred_filename: Option<&str>,
) -> (Result<TaskArtifactDownloadResult, DesktopApiError>, bool) {
    let task_id = match validate_task_id(raw_task_id) {
        Ok(id) => id,
        Err(err) => return (Err(err), false),
    };

    if let Err(err) = fs::create_dir_all(download_dir) {
        return (
            Err(DesktopApiError::business(
                500,
                format!("创建系统下载目录失败: {err}"),
                None,
            )),
            false,
        );
    }

    // 1. 现签 5 分钟产物下载短链（服务端校验所有权、产物状态及是否已被清理 `119010`）
    let url_path = format!("/admin/ext/task-center/my/tasks/{task_id}/download-url");
    let (meta_res, unauth_meta) = gateway
        .execute_json(Method::GET, &url_path, None, ctx)
        .await;
    if unauth_meta {
        return (Err(meta_res.err().unwrap_or_else(unauthorized_error)), true);
    }
    let meta_val = match meta_res {
        Ok(v) => v,
        Err(err) => return (Err(err), false),
    };
    let meta: TaskDownloadUrlVo = match serde_json::from_value(meta_val) {
        Ok(parsed) => parsed,
        Err(err) => {
            return (
                Err(DesktopApiError::business(
                    500,
                    format!("解析异步任务产物下载短链失败: {err}"),
                    None,
                )),
                false,
            );
        }
    };

    let download_url = meta.url.trim();
    if download_url.is_empty() {
        return (
            Err(DesktopApiError::business(
                500,
                "服务端未返回有效的异步任务产物下载地址",
                None,
            )),
            false,
        );
    }

    let fallback_name = format!("task-{task_id}-artifact.bin");
    let raw_name = meta
        .filename
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| preferred_filename.map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or(&fallback_name);
    let safe_name = sanitize_artifact_filename(raw_name, &task_id);
    let target_path = resolve_non_clobber_path(download_dir, &safe_name);

    // 2. 流式下载至 $DOWNLOAD：站内相对路径走受控网关，对象存储预签名短链走零令牌纯净下载
    let byte_size = if download_url.starts_with('/') {
        let (dl_res, unauth_dl) = gateway
            .download_to_file(download_url, &target_path, ctx)
            .await;
        if unauth_dl {
            return (Err(dl_res.err().unwrap_or_else(unauthorized_error)), true);
        }
        match dl_res {
            Ok(bytes) => bytes,
            Err(err) => return (Err(err), false),
        }
    } else {
        match gateway
            .download_presigned_to_file(download_url, &target_path)
            .await
        {
            Ok(bytes) => bytes,
            Err(err) => return (Err(err), false),
        }
    };

    // 3. 在资源管理器 / Finder 中高亮定位下载完成的产物文件
    if let Err(err) = revealer.reveal_item_in_dir(&target_path) {
        return (Err(DesktopApiError::business(500, err, None)), false);
    }

    let resolved_id = if meta.task_id.trim().is_empty() {
        task_id
    } else {
        meta.task_id
    };

    (
        Ok(TaskArtifactDownloadResult {
            task_id: resolved_id,
            filename: safe_name,
            local_path: target_path.to_string_lossy().into_owned(),
            byte_size,
            revealed_in_dir: true,
        }),
        false,
    )
}

fn unauthorized_error() -> DesktopApiError {
    DesktopApiError {
        kind: ApiErrorKind::Unauthorized,
        code: Some(401),
        msg: "登录会话已失效，请重新登录".to_string(),
        trace_id: None,
        http_status: Some(401),
        details: None,
    }
}

// ==================== Tauri Command 出口（严格归入 EXT:TASK_CENTER 围栏） ====================

/// 下载已完成异步任务产物至系统 `$DOWNLOAD` 目录并在资源管理器 / Finder 中高亮定位
#[tauri::command]
pub async fn ext_task_center_download_and_reveal(
    app: AppHandle,
    shell: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault: State<'_, VaultManager>,
    task_id: String,
    filename: Option<String>,
) -> Result<TaskArtifactDownloadResult, DesktopApiError> {
    let ctx = build_gateway_context(&shell, true, None)?;
    let download_dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|err| {
            DesktopApiError::business(500, format!("无法解析系统下载目录: {err}"), None)
        })?;
    let revealer = TauriTaskArtifactRevealer::new(app.clone());
    let (res, unauth) = download_and_reveal_task_artifact_core(
        &gateway,
        &revealer,
        &ctx,
        &download_dir,
        &task_id,
        filename.as_deref(),
    )
    .await;
    if unauth {
        handle_session_expired(&app, &shell, &vault, &ctx.profile_id);
    }
    res
}

/// 同步当前进行中异步任务计数至 Core `ExtensionRuntimeHub` 并广播全窗口
#[tauri::command]
pub fn ext_task_center_sync_badge(
    app: AppHandle,
    hub: State<'_, ExtensionRuntimeHub>,
    running_count: u32,
) {
    let snap = hub.set_badge("task-center", running_count);
    broadcast_extension_hub(&app, &snap);
}

// ==================== Rust 最高接缝离线单元测试 ====================

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use serde_json::json;
    use tempfile::tempdir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;
    use crate::core::secrets::{CredentialVault, InMemorySecretBackend, KeyringMode};

    #[derive(Default)]
    struct MockRevealer {
        revealed: Mutex<Vec<PathBuf>>,
    }

    impl TaskArtifactRevealerPort for MockRevealer {
        fn reveal_item_in_dir(&self, path: &Path) -> Result<(), String> {
            self.revealed.lock().unwrap().push(path.to_path_buf());
            Ok(())
        }
    }

    async fn spawn_task_stub_server<F>(handler: F) -> String
    where
        F: Fn(String, String, String) -> (String, Vec<u8>) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let addr = listener.local_addr().expect("addr");
        let handler = Arc::new(handler);

        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let h = Arc::clone(&handler);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let first_line = req.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("GET").to_string();
                    let path = parts.next().unwrap_or("/").to_string();
                    let (headers, body) = h(method, path, req);
                    let _ = socket.write_all(headers.as_bytes()).await;
                    let _ = socket.write_all(&body).await;
                    let _ = socket.flush().await;
                });
            }
        });

        format!("http://127.0.0.1:{}", addr.port())
    }

    #[tokio::test]
    async fn real_loopback_downloads_artifact_to_download_dir_without_leaking_token_and_reveals() {
        let dir = tempdir().expect("tempdir");
        let credentials = Arc::new(CredentialVault::with_backend(
            Arc::new(InMemorySecretBackend::new(KeyringMode::OsNative)),
            None,
        ));
        credentials
            .set_session_token("prod", "tok-task-secret-zero-leak")
            .expect("seed token");
        let gateway = Arc::new(GatewayRuntime::new(Arc::clone(&credentials)));
        let revealer = MockRevealer::default();

        let artifact_bytes = b"PK\x03\x04exported-excel-artifact-payload".to_vec();
        let artifact_srv = artifact_bytes.clone();
        let presigned_req_seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let presigned_req_srv = Arc::clone(&presigned_req_seen);
        let origin_holder: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
        let origin_srv = Arc::clone(&origin_holder);

        let base_url = spawn_task_stub_server(move |_method, path, raw_req| {
            let origin = origin_srv.lock().unwrap().clone();
            if path == "/admin/ext/task-center/my/tasks/88101/download-url" {
                let body = json!({
                    "code": 200,
                    "msg": "ok",
                    "data": {
                        "taskId": "88101",
                        "url": format!("{origin}/presigned-artifacts/88101.xlsx"),
                        "filename": "../../用户导出明细:2026.xlsx",
                        "fileSize": artifact_srv.len()
                    }
                })
                .to_string()
                .into_bytes();
                let headers = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                return (headers, body);
            }
            if path == "/presigned-artifacts/88101.xlsx" {
                presigned_req_srv.lock().unwrap().push(raw_req);
                let headers = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    artifact_srv.len()
                );
                return (headers, artifact_srv.clone());
            }
            (
                "HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\nConnection: close\r\n\r\n"
                    .to_string(),
                b"{}".to_vec(),
            )
        })
        .await;
        *origin_holder.lock().unwrap() = base_url.clone();

        let ctx = GatewayRequestContext {
            profile_id: "prod".into(),
            api_base_url: base_url,
            device_id: "dt-win-0123456789abcdef0123456789abcdef".into(),
            app_version: "0.1.0".into(),
            accept_language: "zh-CN".into(),
            tenant_id: Some("88".into()),
            user_id: Some("u1".into()),
            attach_auth: true,
        };

        let (res, unauth) = download_and_reveal_task_artifact_core(
            &gateway,
            &revealer,
            &ctx,
            dir.path(),
            "88101",
            None,
        )
        .await;
        assert!(!unauth);
        let downloaded = res.expect("download artifact");
        assert!(downloaded.revealed_in_dir);
        assert_eq!(downloaded.filename, "用户导出明细_2026.xlsx");

        let saved_path = PathBuf::from(&downloaded.local_path);
        assert!(saved_path.starts_with(dir.path()));
        assert_eq!(fs::read(&saved_path).unwrap(), artifact_bytes);
        assert_eq!(revealer.revealed.lock().unwrap().as_slice(), &[saved_path]);

        // 验证预签名产物下载绝不携带 satoken-admin
        let seen = presigned_req_seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert!(!seen[0].to_ascii_lowercase().contains("satoken-admin"));
        assert!(!seen[0].contains("tok-task-secret-zero-leak"));

        // 校验非法任务编号直接拦截
        assert!(validate_task_id("../88101").is_err());
    }
}
