//! `ext-workflow` 官方桌面扩展原生运行时模块：
//! 1. **审批附件受控下载与本机默认软件直开**：
//!    - 经 Rust 托管网关调用 `GET /admin/ext/workflow/attachments/{fileId}/download-url` 获取现签受控地址
//!      （零向 WebView 暴露 `satoken-admin`），将附件流式落盘至当前激活 `Scoped Local Vault` 的 `temp/` 目录
//!      （登出关闭隔离库或 `129010` 远程擦除时连带物理粉碎），再经 `tauri-plugin-opener` 调系统默认软件直开；
//! 2. **工作台计数与待办摘要跨窗同步**：
//!    - 调用 `GET /admin/ext/workflow/tasks/workbench-counts` 聚合 `todoCount + unreadCcCount` 写入 `ExtensionRuntimeHub`；
//!    - 仅在当前登录员工持有 `ext:workflow:approve`（或 `*:*:*`）时同步拉取前 5 条待办动态推送至 `tray-popover`，
//!      严防仅有 `ext:workflow:start` 权限的员工触发 `403`。
//!
//! @author Ateng
//! @since 2026-12-30

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

use crate::core::commands::{build_gateway_context, handle_session_expired};
use crate::core::extension_hub::{
    broadcast_extension_hub, ExtensionRuntimeHub, ExtensionTrayFeedItem,
};
use crate::core::gateway::{ApiErrorKind, DesktopApiError, GatewayRequestContext, GatewayRuntime};
use crate::core::state::ShellRuntimeState;
use crate::core::vault::VaultManager;

// ==================== 协议数据结构 ====================

/// 工作台四页签徽标统计视图（与后端 `WorkflowWorkbenchCountsVO` 1:1 对齐）
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowWorkbenchCounts {
    #[serde(default)]
    pub todo_count: u32,
    #[serde(default)]
    pub unread_cc_count: u32,
    #[serde(default)]
    pub returned_count: u32,
}

/// 后端审批附件现签下载短链响应（与 `WorkflowAttachmentDownloadVO` 1:1 对齐）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowAttachmentDownloadMeta {
    #[serde(deserialize_with = "deserialize_string_or_i64")]
    pub file_id: String,
    #[serde(default)]
    pub file_name: String,
    #[serde(default)]
    pub content_type: Option<String>,
    #[serde(default)]
    pub file_size: Option<u64>,
    pub download_url: String,
    #[serde(default)]
    pub expire_at: Option<String>,
}

/// 隔离库临时附件下载并调系统默认软件打开的执行结果
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowAttachmentOpenResult {
    pub file_id: String,
    pub file_name: String,
    pub local_path: String,
    pub byte_size: u64,
    pub opened_with_system_app: bool,
}

/// 托盘待办摘要所需的精简任务行模型（与 `WorkflowTaskVO` 关键字段对齐）
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkflowTodoSummaryRow {
    #[serde(deserialize_with = "deserialize_string_or_i64")]
    id: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    node_name: Option<String>,
    #[serde(default)]
    starter_name: Option<String>,
    #[serde(default)]
    quick_approve_allowed: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkflowTodoPageEnvelope {
    #[serde(default)]
    records: Vec<WorkflowTodoSummaryRow>,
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

// ==================== 本机文件直开最外缘薄 Trait 接缝 ====================

/// 系统默认软件打开本地路径的最外缘薄端口（生产调 `tauri-plugin-opener`，单测注入内存桩）
pub trait PathOpenerPort: Send + Sync {
    fn open_path(&self, path: &Path) -> Result<(), String>;
}

/// 生产态基于 `tauri-plugin-opener` 的系统文件直开适配器
pub struct TauriPathOpener {
    app: AppHandle,
}

impl TauriPathOpener {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl PathOpenerPort for TauriPathOpener {
    fn open_path(&self, path: &Path) -> Result<(), String> {
        let path_str = path.to_string_lossy().into_owned();
        self.app
            .opener()
            .open_path(path_str, None::<&str>)
            .map_err(|err| format!("调用系统默认软件打开审批附件失败: {err}"))
    }
}

// ==================== 安全文件名净化与核心编排逻辑 ====================

/// 校验审批附件主键格式（仅允许纯数字雪花 ID，杜绝路径注入）
pub fn validate_attachment_file_id(raw_id: &str) -> Result<String, DesktopApiError> {
    let trimmed = raw_id.trim();
    if trimmed.is_empty() || trimmed.len() > 32 || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err(DesktopApiError::invalid_request(
            "审批附件编号不合法，仅允许数字标识",
        ));
    }
    Ok(trimmed.to_string())
}

/// 净化附件落盘文件名：
/// - 剔除路径分隔符、相对穿越段 `..`、控制字符与 Windows 保留非法字符；
/// - 保留合法后缀并限制总长度，确保文件只能安全落在当前隔离库 `temp/` 目录下。
pub fn sanitize_attachment_filename(raw_name: &str, file_id: &str) -> String {
    // 仅取最后一段路径基名，剥离 `/` 与 `\` 携带的目录前缀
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

    // 折叠连续 `..` 防止相对路径遍历
    while cleaned.contains("..") {
        cleaned = cleaned.replace("..", "_");
    }

    let trimmed = cleaned.trim_matches(['.', ' ', '_']);
    let candidate = if trimmed.is_empty() {
        format!("attachment-{file_id}")
    } else {
        trimmed.to_string()
    };

    // 按字符数安全截断至 100 字符（保留原始扩展名）
    if candidate.chars().count() <= 100 {
        return candidate;
    }

    if let Some((stem, ext)) = candidate.rsplit_once('.') {
        if !ext.is_empty() && ext.chars().count() <= 12 {
            let max_stem = 100usize.saturating_sub(ext.chars().count() + 1);
            let short_stem: String = stem.chars().take(max_stem).collect();
            return format!("{short_stem}.{ext}");
        }
    }
    candidate.chars().take(100).collect()
}

/// 构造隔离库 `temp/` 下的受控附件落盘路径（固定加 `wf-<file_id>-` 前缀防同名覆盖冲突）
pub fn resolve_vault_temp_attachment_path(
    temp_dir: &Path,
    file_id: &str,
    raw_file_name: &str,
) -> PathBuf {
    let safe_name = sanitize_attachment_filename(raw_file_name, file_id);
    temp_dir.join(format!("wf-{file_id}-{safe_name}"))
}

/// 下载审批附件至当前激活 `Scoped Local Vault` 的 `temp/` 目录并经系统默认软件打开（纯可测核心）
pub async fn download_and_open_attachment_core(
    gateway: &GatewayRuntime,
    vault_manager: &VaultManager,
    opener: &dyn PathOpenerPort,
    ctx: &GatewayRequestContext,
    raw_file_id: &str,
    preferred_file_name: Option<&str>,
) -> (Result<WorkflowAttachmentOpenResult, DesktopApiError>, bool) {
    let file_id = match validate_attachment_file_id(raw_file_id) {
        Ok(id) => id,
        Err(err) => return (Err(err), false),
    };

    // 1. 解析当前激活账号隔离库的 temp/ 目录（未登录或未激活隔离库直接拒止）
    let temp_dir = match vault_manager.with_active(|vault| Ok(vault.temp_dir.clone())) {
        Ok(dir) => dir,
        Err(err) => return (Err(DesktopApiError::business(400, err, None)), false),
    };
    if let Err(err) = fs::create_dir_all(&temp_dir) {
        return (
            Err(DesktopApiError::business(
                500,
                format!("创建隔离库临时附件目录失败: {err}"),
                None,
            )),
            false,
        );
    }

    // 2. 向后端换取 5 分钟现签下载短链（服务端校验参与人身份、租户归属与字段非 HIDDEN）
    let meta_path = format!("/admin/ext/workflow/attachments/{file_id}/download-url");
    let (meta_res, unauth_meta) = gateway
        .execute_json(Method::GET, &meta_path, None, ctx)
        .await;
    if unauth_meta {
        return (Err(meta_res.err().unwrap_or_else(unauthorized_error)), true);
    }
    let meta_val = match meta_res {
        Ok(val) => val,
        Err(err) => return (Err(err), false),
    };
    let meta: WorkflowAttachmentDownloadMeta = match serde_json::from_value(meta_val) {
        Ok(parsed) => parsed,
        Err(err) => {
            return (
                Err(DesktopApiError::business(
                    500,
                    format!("解析审批附件下载短链响应失败: {err}"),
                    None,
                )),
                false,
            );
        }
    };

    let download_url = meta.download_url.trim();
    if download_url.is_empty() {
        return (
            Err(DesktopApiError::business(
                500,
                "服务端未返回有效的审批附件下载地址",
                None,
            )),
            false,
        );
    }

    let display_name = if !meta.file_name.trim().is_empty() {
        meta.file_name.trim().to_string()
    } else if let Some(hint) = preferred_file_name.map(str::trim).filter(|s| !s.is_empty()) {
        hint.to_string()
    } else {
        format!("attachment-{file_id}")
    };

    let target_path = resolve_vault_temp_attachment_path(&temp_dir, &file_id, &display_name);

    // 3. 按下载链接类型流式落盘至隔离库 temp/：相对路径走受控网关，对象存储预签名短链走零令牌纯净下载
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

    // 4. 唤起操作系统默认关联软件打开隔离库临时附件
    if let Err(err) = opener.open_path(&target_path) {
        return (Err(DesktopApiError::business(500, err, None)), false);
    }

    (
        Ok(WorkflowAttachmentOpenResult {
            file_id,
            file_name: display_name,
            local_path: target_path.to_string_lossy().into_owned(),
            byte_size,
            opened_with_system_app: true,
        }),
        false,
    )
}

/// 刷新工作台计数与待办托盘摘要写入 `ExtensionRuntimeHub`（严格按 `can_approve` 避免无权员工触发 403）
pub async fn sync_workflow_hub_core(
    gateway: &GatewayRuntime,
    hub: &ExtensionRuntimeHub,
    ctx: &GatewayRequestContext,
    can_approve: bool,
) -> (Result<WorkflowWorkbenchCounts, DesktopApiError>, bool) {
    let (counts_res, unauth_1) = gateway
        .execute_json(
            Method::GET,
            "/admin/ext/workflow/tasks/workbench-counts",
            None,
            ctx,
        )
        .await;
    if unauth_1 {
        return (
            Err(counts_res.err().unwrap_or_else(unauthorized_error)),
            true,
        );
    }
    let counts_val = match counts_res {
        Ok(val) => val,
        Err(err) => return (Err(err), false),
    };
    let counts: WorkflowWorkbenchCounts = match serde_json::from_value(counts_val) {
        Ok(parsed) => parsed,
        Err(err) => {
            return (
                Err(DesktopApiError::business(
                    500,
                    format!("解析审批工作台统计计数失败: {err}"),
                    None,
                )),
                false,
            );
        }
    };

    let total_badge = counts.todo_count.saturating_add(counts.unread_cc_count);
    hub.set_badge("workflow", total_badge);

    if can_approve {
        let (todo_res, unauth_2) = gateway
            .execute_json(
                Method::GET,
                "/admin/ext/workflow/tasks/todo/page?current=1&size=5",
                None,
                ctx,
            )
            .await;
        if unauth_2 {
            return (Err(todo_res.err().unwrap_or_else(unauthorized_error)), true);
        }
        if let Ok(raw_page) = todo_res {
            if let Ok(page) = serde_json::from_value::<WorkflowTodoPageEnvelope>(raw_page) {
                let feed_items = build_workflow_tray_feed_items(&page.records);
                hub.set_tray_feed("workflow", feed_items);
            }
        }
    } else {
        hub.set_tray_feed("workflow", Vec::new());
    }

    (Ok(counts), false)
}

fn build_workflow_tray_feed_items(rows: &[WorkflowTodoSummaryRow]) -> Vec<ExtensionTrayFeedItem> {
    rows.iter()
        .take(5)
        .map(|row| {
            let title = row
                .title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("待办审批单")
                .to_string();
            let subtitle_parts: Vec<&str> = [
                row.node_name.as_deref().map(str::trim),
                row.starter_name.as_deref().map(str::trim),
            ]
            .into_iter()
            .flatten()
            .filter(|s| !s.is_empty())
            .collect();
            let subtitle = if subtitle_parts.is_empty() {
                None
            } else {
                Some(subtitle_parts.join(" · "))
            };
            ExtensionTrayFeedItem {
                id: row.id.clone(),
                extension_id: "workflow".to_string(),
                title,
                subtitle,
                badge: Some(if row.quick_approve_allowed {
                    "可速批".to_string()
                } else {
                    "待审批".to_string()
                }),
                biz_url: Some(format!("/ext/workflow?tab=todo&taskId={}", row.id)),
                timestamp: None,
            }
        })
        .collect()
}

fn user_has_approve_permission(shell: &ShellRuntimeState) -> bool {
    shell.current_user().is_some_and(|u| {
        u.permissions
            .iter()
            .any(|p| p == "*:*:*" || p == "ext:workflow:approve")
    })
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

// ==================== Tauri Command 出口（严格归入 EXT:WORKFLOW 围栏） ====================

/// 下载审批附件至当前激活隔离库 `temp/` 目录并调用操作系统默认软件直接打开
#[tauri::command]
pub async fn ext_workflow_open_attachment(
    app: AppHandle,
    shell: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault: State<'_, VaultManager>,
    file_id: String,
    file_name: Option<String>,
) -> Result<WorkflowAttachmentOpenResult, DesktopApiError> {
    let ctx = build_gateway_context(&shell, true, None)?;
    let opener = TauriPathOpener::new(app.clone());
    let (res, triggered_401) = download_and_open_attachment_core(
        &gateway,
        &vault,
        &opener,
        &ctx,
        &file_id,
        file_name.as_deref(),
    )
    .await;
    if triggered_401 {
        handle_session_expired(&app, &shell, &vault, &ctx.profile_id);
    }
    res
}

/// 刷新审批工作台计数与待办摘要至 `ExtensionRuntimeHub` 并广播全窗口（导航轨 / 聚焦卡 / 托盘弹层）
#[tauri::command]
pub async fn ext_workflow_sync_hub(
    app: AppHandle,
    shell: State<'_, ShellRuntimeState>,
    gateway: State<'_, Arc<GatewayRuntime>>,
    vault: State<'_, VaultManager>,
    hub: State<'_, ExtensionRuntimeHub>,
) -> Result<WorkflowWorkbenchCounts, DesktopApiError> {
    let ctx = build_gateway_context(&shell, true, None)?;
    let can_approve = user_has_approve_permission(&shell);
    let (res, triggered_401) = sync_workflow_hub_core(&gateway, &hub, &ctx, can_approve).await;
    if triggered_401 {
        handle_session_expired(&app, &shell, &vault, &ctx.profile_id);
    }
    let counts = res?;
    broadcast_extension_hub(&app, &hub.snapshot());
    Ok(counts)
}

// ==================== Rust 最高接缝离线单元测试 ====================

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    use serde_json::json;
    use tempfile::tempdir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;
    use crate::core::secrets::{CredentialVault, InMemorySecretBackend, KeyringMode};
    use crate::core::vault::VaultScope;

    #[derive(Default)]
    struct MockPathOpener {
        opened: Mutex<Vec<PathBuf>>,
    }

    impl PathOpenerPort for MockPathOpener {
        fn open_path(&self, path: &Path) -> Result<(), String> {
            self.opened.lock().unwrap().push(path.to_path_buf());
            Ok(())
        }
    }

    async fn spawn_workflow_stub_server<F>(handler: F) -> String
    where
        F: Fn(String, String) -> (String, Vec<u8>) + Send + Sync + 'static,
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
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("GET").to_string();
                    let path = parts.next().unwrap_or("/").to_string();
                    let (headers, body) = h(method, path);
                    let _ = socket.write_all(headers.as_bytes()).await;
                    let _ = socket.write_all(&body).await;
                    let _ = socket.flush().await;
                });
            }
        });

        format!("http://127.0.0.1:{}", addr.port())
    }

    #[test]
    fn sanitize_attachment_filename_blocks_traversal_and_preserves_extension() {
        assert_eq!(
            sanitize_attachment_filename("../../secret/报销凭证:2026?.pdf", "8801"),
            "报销凭证_2026_.pdf"
        );
        assert_eq!(
            sanitize_attachment_filename("..\\..\\windows\\system32\\evil.docx", "8802"),
            "evil.docx"
        );
        assert_eq!(
            sanitize_attachment_filename("   ...  ", "8803"),
            "attachment-8803"
        );
        assert!(validate_attachment_file_id("90012345").is_ok());
        assert!(validate_attachment_file_id("../9001").is_err());
    }

    #[tokio::test]
    async fn real_loopback_download_writes_to_vault_temp_opens_and_syncs_hub_badges() {
        let dir = tempdir().expect("tempdir");
        let vault = VaultManager::new(dir.path().to_path_buf());
        let scope = VaultScope {
            profile_id: "prod".into(),
            owner_tenant_id: "88".into(),
            user_id: "u1".into(),
        };
        vault.activate(scope.clone()).expect("activate vault");

        let credentials = Arc::new(CredentialVault::with_backend(
            Arc::new(InMemorySecretBackend::new(KeyringMode::OsNative)),
            None,
        ));
        credentials
            .set_session_token("prod", "tok-workflow-secret")
            .expect("seed token");
        let gateway = Arc::new(GatewayRuntime::new(Arc::clone(&credentials)));
        let hub = ExtensionRuntimeHub::new();
        let opener = MockPathOpener::default();

        let todo_calls = Arc::new(AtomicUsize::new(0));
        let todo_calls_srv = Arc::clone(&todo_calls);
        let pdf_bytes = b"%PDF-1.7\nworkflow-attachment-sample-bytes\n%%EOF".to_vec();
        let pdf_bytes_srv = pdf_bytes.clone();

        let base_url_holder: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
        let base_url_srv = Arc::clone(&base_url_holder);

        let base_url = spawn_workflow_stub_server(move |_method, path| {
            if path == "/admin/ext/workflow/attachments/77001/download-url" {
                let origin = base_url_srv.lock().unwrap().clone();
                let body = json!({
                    "code": 200,
                    "msg": "ok",
                    "data": {
                        "fileId": "77001",
                        "fileName": "../采购合同扫描件.pdf",
                        "contentType": "application/pdf",
                        "fileSize": pdf_bytes_srv.len(),
                        "downloadUrl": format!("{origin}/presigned/77001.pdf"),
                        "expireAt": "2026-12-30 18:00:00"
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
            if path == "/presigned/77001.pdf" {
                let headers = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    pdf_bytes_srv.len()
                );
                return (headers, pdf_bytes_srv.clone());
            }
            if path == "/admin/ext/workflow/tasks/workbench-counts" {
                let body = json!({
                    "code": 200,
                    "msg": "ok",
                    "data": {
                        "todoCount": 4,
                        "unreadCcCount": 2,
                        "returnedCount": 1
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
            if path.starts_with("/admin/ext/workflow/tasks/todo/page") {
                todo_calls_srv.fetch_add(1, Ordering::SeqCst);
                let body = json!({
                    "code": 200,
                    "msg": "ok",
                    "data": {
                        "records": [
                            {
                                "id": "5501",
                                "title": "华东区差旅费报销申请",
                                "nodeName": "部门经理审批",
                                "starterName": "张三",
                                "quickApproveAllowed": true
                            }
                        ],
                        "total": 1,
                        "size": 5,
                        "current": 1,
                        "pages": 1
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
            (
                "HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\nConnection: close\r\n\r\n"
                    .to_string(),
                b"{}".to_vec(),
            )
        })
        .await;
        *base_url_holder.lock().unwrap() = base_url.clone();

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

        // 1. 验证附件下载落盘于当前隔离库 temp/ 目录并经系统默认软件打开，且无路径穿越
        let (open_res, unauth) =
            download_and_open_attachment_core(&gateway, &vault, &opener, &ctx, "77001", None).await;
        assert!(!unauth);
        let opened = open_res.expect("download and open attachment");
        assert!(opened.opened_with_system_app);
        assert_eq!(opened.byte_size as usize, pdf_bytes.len());

        let local_path = PathBuf::from(&opened.local_path);
        let vault_temp_dir = vault.with_active(|v| Ok(v.temp_dir.clone())).unwrap();
        assert!(local_path.starts_with(&vault_temp_dir));
        assert_eq!(fs::read(&local_path).unwrap(), pdf_bytes);
        assert_eq!(
            opener.opened.lock().unwrap().as_slice(),
            std::slice::from_ref(&local_path)
        );

        // 2. 仅有 start 权限时（can_approve = false）仅同步计数不拉取待办分页，杜绝 403
        let (counts_start_only, _) = sync_workflow_hub_core(&gateway, &hub, &ctx, false).await;
        assert_eq!(counts_start_only.unwrap().returned_count, 1);
        assert_eq!(todo_calls.load(Ordering::SeqCst), 0);

        // 3. 拥有 approve 权限时同步 todoCount + unreadCcCount 角标与前 5 条待办至 ExtensionRuntimeHub
        let (counts_ok, _) = sync_workflow_hub_core(&gateway, &hub, &ctx, true).await;
        let counts = counts_ok.expect("sync counts");
        assert_eq!(counts.todo_count, 4);
        assert_eq!(counts.unread_cc_count, 2);
        assert_eq!(todo_calls.load(Ordering::SeqCst), 1);

        let hub_snap = hub.snapshot();
        assert_eq!(hub_snap.badges.get("workflow"), Some(&6));
        let feed = hub_snap
            .tray_feeds
            .get("workflow")
            .expect("workflow tray feed");
        assert_eq!(feed.len(), 1);
        assert_eq!(feed[0].badge.as_deref(), Some("可速批"));
        assert_eq!(
            feed[0].biz_url.as_deref(),
            Some("/ext/workflow?tab=todo&taskId=5501")
        );

        // 4. 物理粉碎隔离库时，temp/ 中的审批临时附件一并销毁不残留
        assert!(vault.shred_vault(&scope).expect("shred vault"));
        assert!(!local_path.exists());
    }
}
