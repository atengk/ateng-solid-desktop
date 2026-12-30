//! Rust 全托管 HTTP 安全网关、信封解包、登录令牌截留与 `401` 并发单飞状态机。
//!
//! 架构不变量：
//! 1. 前端仅允许传入站内相对路径（强制 `/admin/` 或 `/public/` 开头，严禁 `//`、`..`、协议前缀）；
//! 2. 所有请求由 Rust 单例 `reqwest::Client`（`rustls-tls-native-roots` + `system-proxy`）拼接当前
//!    激活连接配置基址发出，自动注入 `satoken-admin` 及全部桌面多设备标准请求头；
//! 3. 登录响应中的 `tokenValue` 在 Rust 侧直接截留写入 `CredentialVault`，返回给前端的
//!    `SanitizedLoginResult` 在类型结构上完全不含令牌字段，实现“凭据零入 WebView”；
//! 4. 多窗口并发遭遇 HTTP 401 或业务码 401 时经单飞锁仅执行 1 次清态与 `on_unauthorized_hook`，
//!    且默认保留该 Profile 预留给 `ext-desktop` 的 `deviceSecret` 槽位。
//!
//! @author Ateng
//! @since 2026-12-30

use std::collections::HashSet;
use std::fs::File;
use std::future::Future;
use std::io::Write;
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::brand::APP_USER_AGENT_PRODUCT;

use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, ACCEPT, ACCEPT_LANGUAGE, CACHE_CONTROL,
    CONTENT_DISPOSITION, CONTENT_TYPE, ETAG,
};
use reqwest::{Client, Method, Response};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;
use uuid::Uuid;

use super::device::current_app_platform_header;
use super::secrets::CredentialVault;

/// 桌面统一错误分类（与 Spec 13C 第 4.3 节契约严格对称）
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum ApiErrorKind {
    Network,
    Http,
    Business,
    Unauthorized,
    Cancelled,
}

/// 暴露给前端渲染层的结构化接口异常（保留 `101004`/`112005` 倒计时明细）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopApiError {
    pub kind: ApiErrorKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<i64>,
    pub msg: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl DesktopApiError {
    pub fn network(msg: impl Into<String>) -> Self {
        Self {
            kind: ApiErrorKind::Network,
            code: None,
            msg: msg.into(),
            trace_id: None,
            http_status: None,
            details: None,
        }
    }

    pub fn business(code: i64, msg: impl Into<String>, details: Option<Value>) -> Self {
        Self {
            kind: ApiErrorKind::Business,
            code: Some(code),
            msg: msg.into(),
            trace_id: None,
            http_status: Some(200),
            details,
        }
    }

    pub fn invalid_request(msg: impl Into<String>) -> Self {
        Self {
            kind: ApiErrorKind::Business,
            code: Some(400),
            msg: msg.into(),
            trace_id: None,
            http_status: Some(400),
            details: None,
        }
    }
}

/// 后端 `POST /admin/auth/login` 原始载荷（仅 Rust 内部反序列化，严禁直接暴露给前端）
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawAdminLoginResponse {
    #[serde(default)]
    token_value: Option<String>,
    #[serde(default)]
    expire_in: i64,
    #[serde(default)]
    tenant_id: Option<String>,
    #[serde(default)]
    tenant_name: Option<String>,
    #[serde(default)]
    mfa_required: bool,
    #[serde(default)]
    mfa_setup_required: bool,
    #[serde(default)]
    mfa_challenge_token: Option<String>,
    #[serde(default)]
    mfa_methods: Vec<String>,
    #[serde(default)]
    mfa_challenge_expire_seconds: Option<i64>,
    #[serde(default)]
    mfa_recovery_codes: Option<Vec<String>>,
}

/// 返回给前端的安全登录结果（结构上彻底剥离 `tokenValue`，保障令牌零入 WebView）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SanitizedLoginResult {
    pub authenticated: bool,
    pub expire_in: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tenant_name: Option<String>,
    pub mfa_required: bool,
    pub mfa_setup_required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mfa_challenge_token: Option<String>,
    #[serde(default)]
    pub mfa_methods: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mfa_challenge_expire_seconds: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mfa_recovery_codes: Option<Vec<String>>,
}

/// 每次网关调用的上下文信息
#[derive(Debug, Clone)]
pub struct GatewayRequestContext {
    pub profile_id: String,
    pub api_base_url: String,
    pub device_id: String,
    pub app_version: String,
    pub accept_language: String,
    pub tenant_id: Option<String>,
    pub user_id: Option<String>,
    pub attach_auth: bool,
}

/// `401` 单飞触发时透传给扩展钩子的完整身份上下文（供 `ext-desktop` 三维防伪擦除定位账号隔离库）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnauthorizedContext {
    pub profile_id: String,
    pub api_base_url: String,
    pub device_id: String,
    pub owner_tenant_id: Option<String>,
    pub user_id: Option<String>,
}

/// 托管网关原始二进制下载结果（供 PDF 预览流等零 Base64 直传消费）
#[derive(Debug, Clone)]
pub struct BinaryGatewayResponse {
    pub bytes: Vec<u8>,
    pub content_type: Option<String>,
    pub content_disposition: Option<String>,
}

/// 对象存储预签名直传 `PUT` 回执（绝不附带 `satoken-admin`）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PresignedPutResult {
    pub status: u16,
    pub etag: Option<String>,
}

/// `401` 单飞清理完成后的异步扩展钩子（面向 `Spec 13D` `ext-desktop` 三维 `wipe-check -> 129010` 预留）
pub type OnUnauthorizedHook =
    Arc<dyn Fn(UnauthorizedContext) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

/// 校验对象存储预签名外部 URL（仅放行 http/https 且严禁嵌入凭据）
pub fn validate_presigned_url(raw_url: &str) -> Result<Url, DesktopApiError> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err(DesktopApiError::invalid_request("预签名直传地址不能为空"));
    }
    let parsed = Url::parse(trimmed)
        .map_err(|_| DesktopApiError::invalid_request("预签名直传地址格式无效"))?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err(DesktopApiError::invalid_request(
            "预签名直传地址仅支持 http/https 协议",
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(DesktopApiError::invalid_request(
            "预签名直传地址严禁包含明文认证凭据",
        ));
    }
    if parsed.host_str().is_none() {
        return Err(DesktopApiError::invalid_request(
            "预签名直传地址缺少合法主机名",
        ));
    }
    Ok(parsed)
}

/// 严格校验站内相对路径防 SSRF（仅放行 `/admin/...` 与 `/public/...`）
pub fn validate_relative_api_path(raw_path: &str) -> Result<&str, DesktopApiError> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty()
        || !trimmed.starts_with('/')
        || trimmed.starts_with("//")
        || trimmed.contains("..")
        || trimmed.contains('\\')
        || trimmed.contains("://")
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(DesktopApiError::invalid_request(format!(
            "拒绝非法的站内相对请求路径: {raw_path}"
        )));
    }
    if !(trimmed.starts_with("/admin/")
        || trimmed == "/admin"
        || trimmed.starts_with("/public/")
        || trimmed == "/public")
    {
        return Err(DesktopApiError::invalid_request(format!(
            "仅允许代理 /admin/** 与 /public/** 站内路径，已拦截: {raw_path}"
        )));
    }
    Ok(trimmed)
}

/// 解析后端统一 `Result<T>` 信封
pub fn unwrap_result_envelope(http_status: u16, body_text: &str) -> Result<Value, DesktopApiError> {
    let parsed_json = serde_json::from_str::<Value>(body_text).ok();

    if http_status == 401 {
        let msg = parsed_json
            .as_ref()
            .and_then(|v| v.get("msg"))
            .and_then(Value::as_str)
            .unwrap_or("登录会话已失效，请重新登录")
            .to_string();
        let trace_id = parsed_json
            .as_ref()
            .and_then(|v| v.get("traceId"))
            .and_then(Value::as_str)
            .map(ToString::to_string);
        return Err(DesktopApiError {
            kind: ApiErrorKind::Unauthorized,
            code: Some(401),
            msg,
            trace_id,
            http_status: Some(401),
            details: parsed_json.and_then(|v| v.get("data").cloned()),
        });
    }

    let Some(envelope) = parsed_json else {
        return Err(DesktopApiError {
            kind: ApiErrorKind::Http,
            code: None,
            msg: format!("服务端返回非 JSON 响应 (HTTP {http_status})"),
            trace_id: None,
            http_status: Some(http_status),
            details: None,
        });
    };

    let code = envelope.get("code").and_then(Value::as_i64);
    let msg = envelope
        .get("msg")
        .and_then(Value::as_str)
        .unwrap_or("请求处理失败")
        .to_string();
    let trace_id = envelope
        .get("traceId")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let data = envelope.get("data").cloned();

    match code {
        Some(200) => Ok(data.unwrap_or(Value::Null)),
        Some(401) => Err(DesktopApiError {
            kind: ApiErrorKind::Unauthorized,
            code: Some(401),
            msg,
            trace_id,
            http_status: Some(http_status),
            details: data,
        }),
        Some(biz_code) => Err(DesktopApiError {
            kind: ApiErrorKind::Business,
            code: Some(biz_code),
            msg,
            trace_id,
            http_status: Some(http_status),
            details: data,
        }),
        None => {
            if (200..300).contains(&http_status) {
                Ok(envelope)
            } else {
                Err(DesktopApiError {
                    kind: ApiErrorKind::Http,
                    code: None,
                    msg: format!("服务端 HTTP 异常 ({http_status})"),
                    trace_id,
                    http_status: Some(http_status),
                    details: Some(envelope),
                })
            }
        }
    }
}

/// Rust 单例托管 HTTP 网关运行时
pub struct GatewayRuntime {
    client: Client,
    /// 无总读超时的流式客户端（服务 SSE 长连接与大文件分片流式读写）
    stream_client: Client,
    /// 独立零令牌预签名直传/下载客户端（严禁附加 `satoken-admin` 或任何站内安全头）
    presigned_client: Client,
    credentials: Arc<CredentialVault>,
    unauthorized_handled: Mutex<HashSet<String>>,
    on_unauthorized_hook: Mutex<Option<OnUnauthorizedHook>>,
}

impl GatewayRuntime {
    /// 构建启用 `rustls-tls-native-roots` 与 `system-proxy` 的单例 HTTP 网关
    pub fn new(credentials: Arc<CredentialVault>) -> Self {
        let user_agent = format!("{APP_USER_AGENT_PRODUCT}/{}", env!("CARGO_PKG_VERSION"));
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .user_agent(user_agent.clone())
            .build()
            .unwrap_or_else(|_| Client::new());

        let stream_client = Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .user_agent(user_agent.clone())
            .build()
            .unwrap_or_else(|_| Client::new());

        let presigned_client = Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .user_agent(user_agent)
            .build()
            .unwrap_or_else(|_| Client::new());

        Self {
            client,
            stream_client,
            presigned_client,
            credentials,
            unauthorized_handled: Mutex::new(HashSet::new()),
            on_unauthorized_hook: Mutex::new(None),
        }
    }

    /// 注册 `401` 单飞清理后的扩展异步钩子（`Spec 13D` `ext-desktop` 注入 `wipe-check` 接缝）
    pub fn set_on_unauthorized_hook(&self, hook: OnUnauthorizedHook) {
        let mut guard = self
            .on_unauthorized_hook
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(hook);
    }

    /// 登录成功后重置该 Profile 的 `401` 单飞防重标记
    pub fn reset_unauthorized_guard(&self, profile_id: &str) {
        let mut guard = self
            .unauthorized_handled
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.remove(profile_id);
    }

    /// 探活指定连接配置基址的 `GET /admin/auth/login-config`（不改当前激活环境）
    pub async fn probe_login_config(
        &self,
        api_base_url: &str,
        device_id: &str,
        app_version: &str,
        accept_language: &str,
    ) -> Result<Value, DesktopApiError> {
        let ctx = GatewayRequestContext {
            profile_id: "__probe__".to_string(),
            api_base_url: api_base_url.trim_end_matches('/').to_string(),
            device_id: device_id.to_string(),
            app_version: app_version.to_string(),
            accept_language: accept_language.to_string(),
            tenant_id: None,
            user_id: None,
            attach_auth: false,
        };
        let (result, _) = self
            .execute_raw(Method::GET, "/admin/auth/login-config", None, &ctx)
            .await;
        result
    }

    /// 执行受控相对路径代理请求；若触发 `401` 返回 `(Err(Unauthorized), did_trigger_single_flight)`
    pub async fn execute_json(
        &self,
        method: Method,
        relative_path: &str,
        body: Option<Value>,
        ctx: &GatewayRequestContext,
    ) -> (Result<Value, DesktopApiError>, bool) {
        self.execute_raw(method, relative_path, body, ctx).await
    }

    /// 受控相对路径原始二进制读取（服务 PDF 预览流等零 Base64 直传场景，自动处理 JSON 业务错误信封与 `401` 单飞）
    pub async fn execute_binary(
        &self,
        method: Method,
        relative_path: &str,
        extra_headers: Option<&[(&str, &str)]>,
        ctx: &GatewayRequestContext,
    ) -> (Result<BinaryGatewayResponse, DesktopApiError>, bool) {
        let valid_path = match validate_relative_api_path(relative_path) {
            Ok(p) => p,
            Err(err) => return (Err(err), false),
        };
        let target_url = format!("{}{}", ctx.api_base_url.trim_end_matches('/'), valid_path);
        let headers = self.build_standard_headers(ctx, extra_headers);

        let response = match self
            .stream_client
            .request(method, &target_url)
            .headers(headers)
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                return (
                    Err(DesktopApiError::network(format!(
                        "下载二进制流连接服务端失败: {err}"
                    ))),
                    false,
                );
            }
        };

        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string);
        let content_disposition = response
            .headers()
            .get(CONTENT_DISPOSITION)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string);

        let is_json = content_type
            .as_deref()
            .is_some_and(|ct| ct.to_ascii_lowercase().contains("application/json"));

        if status == 401 || is_json || !(200..300).contains(&status) {
            let body_text = response.text().await.unwrap_or_default();
            let err = match unwrap_result_envelope(status, &body_text) {
                Err(api_err) => api_err,
                Ok(_) => DesktopApiError {
                    kind: ApiErrorKind::Http,
                    code: None,
                    msg: format!("服务端返回非预期二进制响应 (HTTP {status})"),
                    trace_id: None,
                    http_status: Some(status),
                    details: None,
                },
            };
            if err.kind == ApiErrorKind::Unauthorized && ctx.attach_auth {
                let triggered = self
                    .handle_unauthorized_single_flight(&ctx.to_unauthorized_context())
                    .await;
                return (Err(err), triggered);
            }
            return (Err(err), false);
        }

        match response.bytes().await {
            Ok(bytes) => (
                Ok(BinaryGatewayResponse {
                    bytes: bytes.to_vec(),
                    content_type,
                    content_disposition,
                }),
                false,
            ),
            Err(err) => (
                Err(DesktopApiError::network(format!(
                    "读取二进制响应体失败: {err}"
                ))),
                false,
            ),
        }
    }

    /// 受控相对路径二进制流式落盘（按分块写入目标文件，避免大附件或异步任务产物撑爆内存）
    pub async fn download_to_file(
        &self,
        relative_path: &str,
        target_path: &Path,
        ctx: &GatewayRequestContext,
    ) -> (Result<u64, DesktopApiError>, bool) {
        let valid_path = match validate_relative_api_path(relative_path) {
            Ok(p) => p,
            Err(err) => return (Err(err), false),
        };
        let target_url = format!("{}{}", ctx.api_base_url.trim_end_matches('/'), valid_path);
        let headers = self.build_standard_headers(ctx, None);

        let mut response = match self
            .stream_client
            .get(&target_url)
            .headers(headers)
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                return (
                    Err(DesktopApiError::network(format!(
                        "下载文件连接服务端失败: {err}"
                    ))),
                    false,
                );
            }
        };

        let status = response.status().as_u16();
        let is_json = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.to_ascii_lowercase().contains("application/json"));

        if status == 401 || is_json || !(200..300).contains(&status) {
            let body_text = response.text().await.unwrap_or_default();
            let err = match unwrap_result_envelope(status, &body_text) {
                Err(api_err) => api_err,
                Ok(_) => DesktopApiError {
                    kind: ApiErrorKind::Http,
                    code: None,
                    msg: format!("下载文件失败 (HTTP {status})"),
                    trace_id: None,
                    http_status: Some(status),
                    details: None,
                },
            };
            if err.kind == ApiErrorKind::Unauthorized && ctx.attach_auth {
                let triggered = self
                    .handle_unauthorized_single_flight(&ctx.to_unauthorized_context())
                    .await;
                return (Err(err), triggered);
            }
            return (Err(err), false);
        }

        let mut file = match File::create(target_path) {
            Ok(f) => f,
            Err(err) => {
                return (
                    Err(DesktopApiError::business(
                        500,
                        format!("创建本地目标文件失败: {err}"),
                        None,
                    )),
                    false,
                );
            }
        };

        let mut total_written = 0u64;
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    if let Err(err) = file.write_all(&chunk) {
                        let _ = std::fs::remove_file(target_path);
                        return (
                            Err(DesktopApiError::business(
                                500,
                                format!("写入本地文件失败: {err}"),
                                None,
                            )),
                            false,
                        );
                    }
                    total_written = total_written.saturating_add(chunk.len() as u64);
                }
                Ok(None) => break,
                Err(err) => {
                    let _ = std::fs::remove_file(target_path);
                    return (
                        Err(DesktopApiError::network(format!(
                            "流式读取下载数据中断: {err}"
                        ))),
                        false,
                    );
                }
            }
        }
        let _ = file.flush();
        (Ok(total_written), false)
    }

    /// 受控相对路径原始二进制分片 `PUT` 代理（服务 `ext-file` `SERVER_PROXY` 与 `ext-document` 大 PDF 分片上传）
    pub async fn put_binary_part(
        &self,
        relative_path: &str,
        bytes: Vec<u8>,
        ctx: &GatewayRequestContext,
    ) -> (Result<Value, DesktopApiError>, bool) {
        let valid_path = match validate_relative_api_path(relative_path) {
            Ok(p) => p,
            Err(err) => return (Err(err), false),
        };
        let target_url = format!("{}{}", ctx.api_base_url.trim_end_matches('/'), valid_path);
        let mut headers = self.build_standard_headers(ctx, None);
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/octet-stream"),
        );

        let response = match self
            .stream_client
            .put(&target_url)
            .headers(headers)
            .body(bytes)
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                return (
                    Err(DesktopApiError::network(format!(
                        "上传二进制分片连接服务端失败: {err}"
                    ))),
                    false,
                );
            }
        };

        let status = response.status().as_u16();
        let body_text = match response.text().await {
            Ok(text) => text,
            Err(err) => {
                return (
                    Err(DesktopApiError::network(format!(
                        "读取分片上传响应失败: {err}"
                    ))),
                    false,
                );
            }
        };

        match unwrap_result_envelope(status, &body_text) {
            Ok(val) => (Ok(val), false),
            Err(err) if err.kind == ApiErrorKind::Unauthorized && ctx.attach_auth => {
                let triggered = self
                    .handle_unauthorized_single_flight(&ctx.to_unauthorized_context())
                    .await;
                (Err(err), triggered)
            }
            Err(err) => (Err(err), false),
        }
    }

    /// 建立无总读超时的受控 SSE 实时长连接（自动注入 `satoken-admin`、`X-Tenant-Id` 与可选 `Last-Event-ID`）
    pub async fn open_event_stream(
        &self,
        relative_path: &str,
        last_event_id: Option<&str>,
        ctx: &GatewayRequestContext,
    ) -> (Result<Response, DesktopApiError>, bool) {
        let valid_path = match validate_relative_api_path(relative_path) {
            Ok(p) => p,
            Err(err) => return (Err(err), false),
        };
        let target_url = format!("{}{}", ctx.api_base_url.trim_end_matches('/'), valid_path);
        let mut headers = self.build_standard_headers(ctx, None);
        headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        if let Some(id) = last_event_id.map(str::trim).filter(|s| !s.is_empty()) {
            insert_header(&mut headers, "last-event-id", id);
        }

        let response = match self
            .stream_client
            .get(&target_url)
            .headers(headers)
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                return (
                    Err(DesktopApiError::network(format!(
                        "建立 SSE 实时通道失败: {err}"
                    ))),
                    false,
                );
            }
        };

        let status = response.status().as_u16();
        let is_event_stream = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.to_ascii_lowercase().contains("text/event-stream"));

        if status == 401 || !(200..300).contains(&status) || !is_event_stream {
            let body_text = response.text().await.unwrap_or_default();
            let err = match unwrap_result_envelope(status, &body_text) {
                Err(api_err) => api_err,
                Ok(_) => DesktopApiError {
                    kind: ApiErrorKind::Http,
                    code: None,
                    msg: format!("服务端未返回合法 SSE 事件流 (HTTP {status})"),
                    trace_id: None,
                    http_status: Some(status),
                    details: None,
                },
            };
            if err.kind == ApiErrorKind::Unauthorized && ctx.attach_auth {
                let triggered = self
                    .handle_unauthorized_single_flight(&ctx.to_unauthorized_context())
                    .await;
                return (Err(err), triggered);
            }
            return (Err(err), false);
        }

        (Ok(response), false)
    }

    /// 对象存储预签名直传 `PUT`（使用隔离客户端，严禁注入 `satoken-admin` 或任何站内身份头）
    pub async fn put_presigned_bytes(
        &self,
        presigned_url: &str,
        bytes: Vec<u8>,
        content_type: Option<&str>,
    ) -> Result<PresignedPutResult, DesktopApiError> {
        self.put_presigned_bytes_with_headers(presigned_url, bytes, content_type, None)
            .await
    }

    /// 对象存储预签名直传 `PUT`（支持附加服务端签名要求的白名单额外头，强制过滤任何认证令牌与 Cookie 头）
    pub async fn put_presigned_bytes_with_headers(
        &self,
        presigned_url: &str,
        bytes: Vec<u8>,
        content_type: Option<&str>,
        extra_headers: Option<&std::collections::HashMap<String, String>>,
    ) -> Result<PresignedPutResult, DesktopApiError> {
        let parsed = validate_presigned_url(presigned_url)?;
        let mut builder = self.presigned_client.put(parsed).body(bytes);
        let mut has_explicit_ct = false;
        if let Some(headers_map) = extra_headers {
            for (k, v) in headers_map {
                let lower = k.trim().to_ascii_lowercase();
                // 硬性防泄露守卫：绝不向对象存储域透传任何站内会话令牌、Authorization 或 Cookie
                if lower.is_empty()
                    || lower == "satoken-admin"
                    || lower == "satoken-app"
                    || lower == "authorization"
                    || lower == "cookie"
                    || lower == "x-tenant-id"
                    || lower == "content-length"
                    || lower == "host"
                {
                    continue;
                }
                if lower == "content-type" {
                    has_explicit_ct = true;
                }
                if let (Ok(name), Ok(val)) = (
                    HeaderName::from_bytes(k.trim().as_bytes()),
                    HeaderValue::from_str(v.trim()),
                ) {
                    builder = builder.header(name, val);
                }
            }
        }
        if !has_explicit_ct {
            if let Some(ct) = content_type.map(str::trim).filter(|s| !s.is_empty()) {
                if let Ok(val) = HeaderValue::from_str(ct) {
                    builder = builder.header(CONTENT_TYPE, val);
                }
            }
        }

        let response = builder
            .send()
            .await
            .map_err(|err| DesktopApiError::network(format!("预签名直传分片失败: {err}")))?;
        let status = response.status().as_u16();
        let etag = response
            .headers()
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .map(ToString::to_string);

        if !(200..300).contains(&status) {
            return Err(DesktopApiError {
                kind: ApiErrorKind::Http,
                code: None,
                msg: format!("对象存储预签名直传被拒绝 (HTTP {status})"),
                trace_id: None,
                http_status: Some(status),
                details: None,
            });
        }

        Ok(PresignedPutResult { status, etag })
    }

    /// 对象存储预签名直链流式下载落盘（零 `satoken-admin` 泄漏，服务审批附件与异步任务预签名下载）
    pub async fn download_presigned_to_file(
        &self,
        presigned_url: &str,
        target_path: &Path,
    ) -> Result<u64, DesktopApiError> {
        let parsed = validate_presigned_url(presigned_url)?;
        let mut response = self
            .presigned_client
            .get(parsed)
            .send()
            .await
            .map_err(|err| DesktopApiError::network(format!("预签名链接下载失败: {err}")))?;
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            return Err(DesktopApiError {
                kind: ApiErrorKind::Http,
                code: None,
                msg: format!("预签名链接下载失败 (HTTP {status})"),
                trace_id: None,
                http_status: Some(status),
                details: None,
            });
        }

        let mut file = File::create(target_path).map_err(|err| {
            DesktopApiError::business(500, format!("创建本地目标文件失败: {err}"), None)
        })?;
        let mut total_written = 0u64;
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    if let Err(err) = file.write_all(&chunk) {
                        let _ = std::fs::remove_file(target_path);
                        return Err(DesktopApiError::business(
                            500,
                            format!("写入本地文件失败: {err}"),
                            None,
                        ));
                    }
                    total_written = total_written.saturating_add(chunk.len() as u64);
                }
                Ok(None) => break,
                Err(err) => {
                    let _ = std::fs::remove_file(target_path);
                    return Err(DesktopApiError::network(format!(
                        "预签名文件流下载中断: {err}"
                    )));
                }
            }
        }
        let _ = file.flush();
        Ok(total_written)
    }

    /// 执行多态登录并在 Rust 侧直接截留 `tokenValue` 落入 `CredentialVault`（绝不返还前端）
    pub async fn login_and_capture_token(
        &self,
        payload: Value,
        ctx: &GatewayRequestContext,
    ) -> Result<SanitizedLoginResult, DesktopApiError> {
        let mut anon_ctx = ctx.clone();
        anon_ctx.attach_auth = false;

        let (result, _) = self
            .execute_raw(Method::POST, "/admin/auth/login", Some(payload), &anon_ctx)
            .await;
        let data = result?;

        let raw: RawAdminLoginResponse =
            serde_json::from_value(data).map_err(|err| DesktopApiError {
                kind: ApiErrorKind::Http,
                code: None,
                msg: format!("解析登录响应失败: {err}"),
                trace_id: None,
                http_status: Some(200),
                details: None,
            })?;

        let mut authenticated = false;
        if !raw.mfa_required && !raw.mfa_setup_required {
            if let Some(token_value) = raw
                .token_value
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                self.credentials
                    .set_session_token(&ctx.profile_id, token_value)
                    .map_err(|err| DesktopApiError {
                        kind: ApiErrorKind::Business,
                        code: Some(500),
                        msg: format!("写入本机安全凭据库失败: {err}"),
                        trace_id: None,
                        http_status: None,
                        details: None,
                    })?;
                self.reset_unauthorized_guard(&ctx.profile_id);
                authenticated = true;
            }
        }

        Ok(SanitizedLoginResult {
            authenticated,
            expire_in: raw.expire_in,
            tenant_id: raw.tenant_id,
            tenant_name: raw.tenant_name,
            mfa_required: raw.mfa_required,
            mfa_setup_required: raw.mfa_setup_required,
            mfa_challenge_token: raw.mfa_challenge_token,
            mfa_methods: raw.mfa_methods,
            mfa_challenge_expire_seconds: raw.mfa_challenge_expire_seconds,
            mfa_recovery_codes: raw.mfa_recovery_codes,
        })
    }

    fn build_standard_headers(
        &self,
        ctx: &GatewayRequestContext,
        extra: Option<&[(&str, &str)]>,
    ) -> HeaderMap {
        let mut headers = HeaderMap::new();
        insert_header(&mut headers, "x-client-device", "DESKTOP");
        insert_header(&mut headers, "x-device-id", &ctx.device_id);
        insert_header(
            &mut headers,
            "x-app-platform",
            current_app_platform_header(),
        );
        insert_header(&mut headers, "x-app-version", &ctx.app_version);
        insert_header(
            &mut headers,
            "x-trace-id",
            &Uuid::new_v4().simple().to_string(),
        );
        if let Ok(lang) = HeaderValue::from_str(&ctx.accept_language) {
            headers.insert(ACCEPT_LANGUAGE, lang);
        }
        if let Some(tenant_id) = ctx.tenant_id.as_deref().filter(|s| !s.is_empty()) {
            insert_header(&mut headers, "x-tenant-id", tenant_id);
        }

        if ctx.attach_auth {
            if let Ok(Some(token)) = self.credentials.get_session_token(&ctx.profile_id) {
                if !token.is_empty() {
                    insert_header(&mut headers, "satoken-admin", &token);
                }
            }
        }

        if let Some(pairs) = extra {
            for (name, val) in pairs {
                if let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(name.as_bytes()),
                    HeaderValue::from_str(val),
                ) {
                    headers.insert(hn, hv);
                }
            }
        }
        headers
    }

    async fn execute_raw(
        &self,
        method: Method,
        relative_path: &str,
        body: Option<Value>,
        ctx: &GatewayRequestContext,
    ) -> (Result<Value, DesktopApiError>, bool) {
        let valid_path = match validate_relative_api_path(relative_path) {
            Ok(p) => p,
            Err(err) => return (Err(err), false),
        };

        let target_url = format!("{}{}", ctx.api_base_url.trim_end_matches('/'), valid_path);
        let headers = self.build_standard_headers(ctx, None);

        let mut builder = self.client.request(method, &target_url).headers(headers);
        if let Some(json_body) = body {
            builder = builder
                .header(CONTENT_TYPE, HeaderValue::from_static("application/json"))
                .json(&json_body);
        }

        let response = match builder.send().await {
            Ok(resp) => resp,
            Err(err) => {
                let msg = if err.is_timeout() {
                    "请求服务端超时，请检查网络连接或服务状态".to_string()
                } else {
                    format!("无法连接到服务端，请检查网络或环境地址: {err}")
                };
                return (Err(DesktopApiError::network(msg)), false);
            }
        };

        let status = response.status().as_u16();
        let body_text = match response.text().await {
            Ok(text) => text,
            Err(err) => {
                return (
                    Err(DesktopApiError::network(format!(
                        "读取服务端响应失败: {err}"
                    ))),
                    false,
                );
            }
        };

        match unwrap_result_envelope(status, &body_text) {
            Ok(val) => (Ok(val), false),
            Err(err) if err.kind == ApiErrorKind::Unauthorized && ctx.attach_auth => {
                let triggered = self
                    .handle_unauthorized_single_flight(&ctx.to_unauthorized_context())
                    .await;
                (Err(err), triggered)
            }
            Err(err) => (Err(err), false),
        }
    }

    async fn handle_unauthorized_single_flight(&self, ctx: &UnauthorizedContext) -> bool {
        let should_trigger = {
            let mut guard = self
                .unauthorized_handled
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.insert(ctx.profile_id.clone())
        };
        if !should_trigger {
            return false;
        }

        // 仅清理该 Profile 的会话令牌，保留预留给 ext-desktop 的设备防伪凭据槽位
        let _ = self.credentials.clear_session_token(&ctx.profile_id);

        let hook = {
            let guard = self
                .on_unauthorized_hook
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.clone()
        };
        if let Some(callback) = hook {
            callback(ctx.clone()).await;
        }
        true
    }
}

impl GatewayRequestContext {
    fn to_unauthorized_context(&self) -> UnauthorizedContext {
        UnauthorizedContext {
            profile_id: self.profile_id.clone(),
            api_base_url: self.api_base_url.clone(),
            device_id: self.device_id.clone(),
            owner_tenant_id: self.tenant_id.clone(),
            user_id: self.user_id.clone(),
        }
    }
}

fn insert_header(headers: &mut HeaderMap, name: &'static str, value: &str) {
    if let (Ok(header_name), Ok(header_value)) = (
        HeaderName::from_bytes(name.as_bytes()),
        HeaderValue::from_str(value),
    ) {
        headers.insert(header_name, header_value);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;
    use crate::core::secrets::{InMemorySecretBackend, KeyringMode};

    async fn spawn_stub_server(responses: Vec<(u16, String)>) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let captured = Arc::new(Mutex::new(Vec::<String>::new()));
        let captured_clone = Arc::clone(&captured);

        tokio::spawn(async move {
            for (status, body) in responses {
                if let Ok((mut stream, _)) = listener.accept().await {
                    let mut buf = vec![0u8; 8192];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
                    captured_clone
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .push(req_text);
                    let status_text = match status {
                        200 => "OK",
                        401 => "Unauthorized",
                        _ => "Error",
                    };
                    let http = format!(
                        "HTTP/1.1 {status} {status_text}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(http.as_bytes()).await;
                    let _ = stream.shutdown().await;
                }
            }
        });

        (format!("http://{addr}"), captured)
    }

    #[test]
    fn relative_path_guard_blocks_ssrf_and_traversal() {
        assert!(validate_relative_api_path("/admin/auth/info").is_ok());
        assert!(validate_relative_api_path("/public/ext/desktop/update").is_ok());
        assert!(validate_relative_api_path("https://evil.example/admin/auth/info").is_err());
        assert!(validate_relative_api_path("//evil.example/admin/auth/info").is_err());
        assert!(validate_relative_api_path("/admin/../etc/passwd").is_err());
        assert!(validate_relative_api_path("/other/path").is_err());
    }

    #[tokio::test]
    async fn login_captures_token_without_exposing_to_webview_and_injects_headers() {
        let login_body = r#"{"code":200,"msg":"ok","data":{"tokenName":"satoken-admin","tokenValue":"SECRET_TOKEN_XYZ","expireIn":604800,"tenantId":"0","tenantName":"默认租户","mfaRequired":false,"mfaSetupRequired":false,"mfaMethods":[]}}"#.to_string();
        let info_body =
            r#"{"code":200,"msg":"ok","data":{"userId":"1001","username":"alice"}}"#.to_string();
        let (base_url, captured) =
            spawn_stub_server(vec![(200, login_body), (200, info_body)]).await;

        let creds = Arc::new(CredentialVault::with_backend(
            Arc::new(InMemorySecretBackend::new(KeyringMode::MemoryFallback)),
            None,
        ));
        let gateway = GatewayRuntime::new(Arc::clone(&creds));
        let ctx = GatewayRequestContext {
            profile_id: "prod".into(),
            api_base_url: base_url,
            device_id: "dt-lnx-0123456789abcdef0123456789abcdef".into(),
            app_version: "0.1.0".into(),
            accept_language: "zh-CN".into(),
            tenant_id: Some("0".into()),
            user_id: Some("1001".into()),
            attach_auth: true,
        };

        let sanitized = gateway
            .login_and_capture_token(
                serde_json::json!({"username":"alice","password":"pw"}),
                &ctx,
            )
            .await
            .expect("login ok");
        assert!(sanitized.authenticated);
        let serialized_for_webview = serde_json::to_string(&sanitized).expect("serialize");
        assert!(!serialized_for_webview.contains("SECRET_TOKEN_XYZ"));
        assert_eq!(
            creds
                .get_session_token("prod")
                .expect("read token")
                .as_deref(),
            Some("SECRET_TOKEN_XYZ")
        );

        let (info_res, _) = gateway
            .execute_json(Method::GET, "/admin/auth/info", None, &ctx)
            .await;
        assert!(info_res.is_ok());

        let requests = captured.lock().unwrap_or_else(|p| p.into_inner());
        let second_req = requests[1].to_ascii_lowercase();
        assert!(second_req.contains("satoken-admin: secret_token_xyz"));
        assert!(second_req.contains("x-client-device: desktop"));
        assert!(second_req.contains("x-device-id: dt-lnx-0123456789abcdef0123456789abcdef"));
        assert!(second_req.contains("x-tenant-id: 0"));
        assert!(second_req.contains("x-app-version: 0.1.0"));
        assert!(second_req.contains("x-trace-id:"));
        assert!(second_req.contains("accept-language: zh-cn"));
    }

    #[tokio::test]
    async fn concurrent_401_triggers_single_flight_once_and_preserves_device_secret() {
        let unauthorized_body = r#"{"code":401,"msg":"会话已过期","data":null}"#.to_string();
        let responses = (0..4)
            .map(|_| (401, unauthorized_body.clone()))
            .collect::<Vec<_>>();
        let (base_url, _) = spawn_stub_server(responses).await;

        let creds = Arc::new(CredentialVault::with_backend(
            Arc::new(InMemorySecretBackend::new(KeyringMode::MemoryFallback)),
            None,
        ));
        creds
            .set_session_token("prod", "expired-tok")
            .expect("seed token");
        creds
            .set_device_secret("prod", "ext-desktop-secret-must-survive")
            .expect("seed device secret");

        let gateway = Arc::new(GatewayRuntime::new(Arc::clone(&creds)));
        let hook_count = Arc::new(AtomicUsize::new(0));
        let hook_counter = Arc::clone(&hook_count);
        let captured_ctx = Arc::new(Mutex::new(None::<UnauthorizedContext>));
        let captured_ctx_clone = Arc::clone(&captured_ctx);
        gateway.set_on_unauthorized_hook(Arc::new(move |unauth_ctx| {
            let counter = Arc::clone(&hook_counter);
            let ctx_holder = Arc::clone(&captured_ctx_clone);
            Box::pin(async move {
                counter.fetch_add(1, Ordering::SeqCst);
                *ctx_holder.lock().unwrap_or_else(|p| p.into_inner()) = Some(unauth_ctx);
            })
        }));

        let ctx = GatewayRequestContext {
            profile_id: "prod".into(),
            api_base_url: base_url,
            device_id: "dt-lnx-0123456789abcdef0123456789abcdef".into(),
            app_version: "0.1.0".into(),
            accept_language: "zh-CN".into(),
            tenant_id: Some("88001".into()),
            user_id: Some("7001001".into()),
            attach_auth: true,
        };

        let mut tasks = Vec::new();
        for _ in 0..4 {
            let gw = Arc::clone(&gateway);
            let req_ctx = ctx.clone();
            tasks.push(tokio::spawn(async move {
                gw.execute_json(Method::GET, "/admin/auth/info", None, &req_ctx)
                    .await
            }));
        }

        let mut trigger_count = 0usize;
        for handle in tasks {
            let (res, triggered) = handle.await.expect("join");
            assert_eq!(res.expect_err("401").kind, ApiErrorKind::Unauthorized);
            if triggered {
                trigger_count += 1;
            }
        }

        assert_eq!(trigger_count, 1);
        assert_eq!(hook_count.load(Ordering::SeqCst), 1);
        let hook_payload = captured_ctx
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
            .expect("hook payload captured");
        assert_eq!(hook_payload.profile_id, "prod");
        assert_eq!(hook_payload.owner_tenant_id.as_deref(), Some("88001"));
        assert_eq!(hook_payload.user_id.as_deref(), Some("7001001"));
        assert!(!creds.has_session_token("prod"));
        assert_eq!(
            creds
                .get_device_secret("prod")
                .expect("device secret")
                .as_deref(),
            Some("ext-desktop-secret-must-survive")
        );
    }

    async fn spawn_raw_http_stub(responses: Vec<Vec<u8>>) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let captured = Arc::new(Mutex::new(Vec::<String>::new()));
        let captured_clone = Arc::clone(&captured);

        tokio::spawn(async move {
            for raw_resp in responses {
                if let Ok((mut stream, _)) = listener.accept().await {
                    let mut buf = vec![0u8; 8192];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
                    captured_clone
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .push(req_text);
                    let _ = stream.write_all(&raw_resp).await;
                    let _ = stream.shutdown().await;
                }
            }
        });

        (format!("http://{addr}"), captured)
    }

    #[tokio::test]
    async fn presigned_put_never_leaks_satoken_admin_and_binary_stream_works() {
        let pdf_bytes = b"%PDF-1.7\nhello desktop\n";
        let pdf_resp = [
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                pdf_bytes.len()
            )
            .into_bytes(),
            pdf_bytes.to_vec(),
        ]
        .concat();
        let presigned_resp = b"HTTP/1.1 200 OK\r\nETag: \"etag-part-1\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec();
        let sse_body =
            "id: 9001\nevent: notice\ndata: {\"noticeId\":\"9001\",\"title\":\"hello\"}\n\n";
        let sse_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse_body}",
            sse_body.len()
        )
        .into_bytes();
        let forbidden_body = r#"{"code":111009,"msg":"实时推送未开启","data":null}"#;
        let forbidden_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{forbidden_body}",
            forbidden_body.len()
        )
        .into_bytes();

        let (base_url, captured) =
            spawn_raw_http_stub(vec![pdf_resp, presigned_resp, sse_resp, forbidden_resp]).await;

        let creds = Arc::new(CredentialVault::with_backend(
            Arc::new(InMemorySecretBackend::new(KeyringMode::MemoryFallback)),
            None,
        ));
        creds
            .set_session_token("prod", "TOP_SECRET_ADMIN_TOKEN")
            .expect("seed token");
        let gateway = GatewayRuntime::new(Arc::clone(&creds));
        let ctx = GatewayRequestContext {
            profile_id: "prod".into(),
            api_base_url: base_url.clone(),
            device_id: "dt-lnx-0123456789abcdef0123456789abcdef".into(),
            app_version: "0.1.0".into(),
            accept_language: "zh-CN".into(),
            tenant_id: Some("88001".into()),
            user_id: Some("7001001".into()),
            attach_auth: true,
        };

        // 1. 受控二进制读取携带认证头并原样返回 PDF 字节
        let (bin_res, _) = gateway
            .execute_binary(
                Method::GET,
                "/admin/ext/document/records/1/preview",
                None,
                &ctx,
            )
            .await;
        let bin = bin_res.expect("binary ok");
        assert_eq!(bin.bytes, pdf_bytes);
        assert_eq!(bin.content_type.as_deref(), Some("application/pdf"));

        // 2. 预签名直传严禁附带 satoken-admin 或站内安全头
        let put_res = gateway
            .put_presigned_bytes(
                &format!("{base_url}/bucket/object?X-Amz-Signature=abc"),
                b"chunk-data".to_vec(),
                Some("application/octet-stream"),
            )
            .await
            .expect("presigned put ok");
        assert_eq!(put_res.status, 200);
        assert_eq!(put_res.etag.as_deref(), Some("\"etag-part-1\""));

        // 3. SSE 长连接可流式读取事件并处理 111009 业务错误
        let (sse_res, _) = gateway
            .open_event_stream("/admin/ext/notice/stream", Some("9000"), &ctx)
            .await;
        let mut resp = sse_res.expect("sse ok");
        let mut collected = String::new();
        while let Some(chunk) = resp.chunk().await.expect("chunk") {
            collected.push_str(&String::from_utf8_lossy(&chunk));
        }
        assert!(collected.contains("event: notice"));
        assert!(collected.contains("9001"));

        let (err_res, _) = gateway
            .open_event_stream("/admin/ext/notice/stream", None, &ctx)
            .await;
        let api_err = err_res.expect_err("111009");
        assert_eq!(api_err.kind, ApiErrorKind::Business);
        assert_eq!(api_err.code, Some(111009));

        let requests = captured.lock().unwrap_or_else(|p| p.into_inner());
        let presigned_req = requests[1].to_ascii_lowercase();
        assert!(!presigned_req.contains("satoken-admin"));
        assert!(!presigned_req.contains("top_secret_admin_token"));
        assert!(!presigned_req.contains("x-device-id"));
        let sse_req = requests[2].to_ascii_lowercase();
        assert!(sse_req.contains("satoken-admin: top_secret_admin_token"));
        assert!(sse_req.contains("last-event-id: 9000"));
    }

    #[test]
    fn business_error_preserves_101004_and_112005_details() {
        let lock_err = unwrap_result_envelope(
            200,
            r#"{"code":101004,"msg":"账号已锁定","data":{"lockType":"ACCOUNT","remainSeconds":120},"traceId":"tr-1"}"#,
        )
        .expect_err("101004");
        assert_eq!(lock_err.kind, ApiErrorKind::Business);
        assert_eq!(lock_err.code, Some(101004));
        assert_eq!(lock_err.trace_id.as_deref(), Some("tr-1"));
        assert_eq!(
            lock_err
                .details
                .as_ref()
                .and_then(|d| d.get("remainSeconds"))
                .and_then(Value::as_i64),
            Some(120)
        );

        let otp_err = unwrap_result_envelope(
            200,
            r#"{"code":112005,"msg":"发码过于频繁","data":{"retryAfterSeconds":45}}"#,
        )
        .expect_err("112005");
        assert_eq!(otp_err.code, Some(112005));
        assert_eq!(
            otp_err
                .details
                .as_ref()
                .and_then(|d| d.get("retryAfterSeconds"))
                .and_then(Value::as_i64),
            Some(45)
        );
    }
}
