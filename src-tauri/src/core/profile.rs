//! 多环境连接配置（Connection Profile）模型、HTTPS/内网安全护栏与内存集合治理。
//!
//! 每条 Profile 对应一套后端服务端环境，在系统密钥环中持有独立 `satoken-admin` 会话槽位，
//! 并缓存非敏感的最近登录身份快照以支持重启断网时的离线受控工作态。
//!
//! @author Ateng
//! @since 2026-12-30

use serde::{Deserialize, Serialize};
use url::Url;
use uuid::Uuid;

/// 对应后端 `GET /admin/auth/info` 返回的 `AdminProfileVO` 非敏感身份快照
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AdminProfileSnapshot {
    pub user_id: String,
    pub tenant_id: String,
    #[serde(default)]
    pub tenant_name: String,
    pub username: String,
    #[serde(default)]
    pub nickname: String,
    #[serde(default)]
    pub avatar: Option<String>,
    #[serde(default)]
    pub roles: Vec<String>,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub enabled_extensions: Vec<String>,
    #[serde(default)]
    pub tenant_enabled: bool,
    #[serde(default)]
    pub password_needs_change: bool,
    #[serde(default)]
    pub login_ip: Option<String>,
    #[serde(default)]
    pub login_date: Option<String>,
    #[serde(default)]
    pub create_time: Option<String>,
    /// 本机缓存该快照时的 Unix 秒级时间戳
    #[serde(default)]
    pub cached_at: i64,
}

/// 最近在该连接配置下登记认证过的身份索引（不随 `401`/登出清空，供 `ext-desktop` 冷启动 `401` 定位三维防伪凭据）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LastBoundIdentity {
    pub owner_tenant_id: String,
    pub user_id: String,
    #[serde(default)]
    pub recorded_at: i64,
}

/// 单套命名服务端连接配置
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfile {
    pub id: String,
    pub name: String,
    pub api_base_url: String,
    #[serde(default)]
    pub web_admin_url: Option<String>,
    #[serde(default)]
    pub default_tenant_code: Option<String>,
    #[serde(default)]
    pub allow_insecure_http: bool,
    #[serde(default)]
    pub last_login_summary: Option<AdminProfileSnapshot>,
    #[serde(default)]
    pub last_bound_identity: Option<LastBoundIdentity>,
}

/// 新增或编辑连接配置的前端输入载荷
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveConnectionProfileInput {
    pub id: Option<String>,
    pub name: String,
    pub api_base_url: String,
    pub web_admin_url: Option<String>,
    pub default_tenant_code: Option<String>,
    #[serde(default)]
    pub allow_insecure_http: bool,
}

/// 持久化于 `tauri-plugin-store` 的全部连接配置状态
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProfileRegistryData {
    pub active_profile_id: Option<String>,
    #[serde(default)]
    pub profiles: Vec<ConnectionProfile>,
}

/// 判断给定 URL 主机名是否为本机回环地址
pub fn is_loopback_host(host: &str) -> bool {
    let normalized = host.trim_matches(['[', ']']).to_ascii_lowercase();
    normalized == "localhost" || normalized == "127.0.0.1" || normalized == "::1"
}

/// 判断规范化后的 API 基址是否属于非回环明文 HTTP（需在顶栏展示安全警示徽章）
pub fn is_insecure_lan_http(api_base_url: &str) -> bool {
    let Ok(parsed) = Url::parse(api_base_url) else {
        return false;
    };
    if parsed.scheme() != "http" {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    !is_loopback_host(host)
}

/// 严格校验并规范化后端 `apiBaseUrl`（移除末尾斜杠，拦截非 http(s)、凭据嵌入、查询串及未授权公网 HTTP）
pub fn validate_api_base_url(
    raw: &str,
    allow_insecure_http: bool,
    is_debug_build: bool,
) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("后端服务地址不能为空".to_string());
    }

    let parsed =
        Url::parse(trimmed).map_err(|_| "后端服务地址格式无效，请输入完整 URL".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "https" && scheme != "http" {
        return Err("后端服务地址仅支持 https:// 或受控 http:// 协议".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("后端服务地址严禁嵌入明文用户名或密码".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("后端服务地址不应包含查询参数或哈希片段".to_string());
    }
    let Some(host) = parsed.host_str() else {
        return Err("后端服务地址缺少有效主机名".to_string());
    };

    if scheme == "http" && !is_loopback_host(host) && !is_debug_build && !allow_insecure_http {
        return Err(
            "生产模式默认要求使用 https://（或本机回环地址）；若确需连接受信内网 HTTP 服务，请显式勾选「允许受信内网 HTTP」"
                .to_string(),
        );
    }

    let normalized = parsed.as_str().trim_end_matches('/').to_string();
    Ok(normalized)
}

/// 严格校验可选配套 Web 后台地址
pub fn validate_web_admin_url(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(text) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let parsed = Url::parse(text).map_err(|_| "配套 Web 后台地址格式无效".to_string())?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("配套 Web 后台地址仅支持 https:// 或 http:// 协议".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("配套 Web 后台地址严禁嵌入凭据".to_string());
    }
    Ok(Some(parsed.as_str().trim_end_matches('/').to_string()))
}

/// 构建开发态默认本地联调连接配置（`http://127.0.0.1:28100` / `http://localhost:28000`）
pub fn build_default_dev_profile() -> ConnectionProfile {
    ConnectionProfile {
        id: "local-dev".to_string(),
        name: "本地开发 (127.0.0.1:28100)".to_string(),
        api_base_url: "http://127.0.0.1:28100".to_string(),
        web_admin_url: Some("http://localhost:28000".to_string()),
        default_tenant_code: None,
        allow_insecure_http: true,
        last_login_summary: None,
        last_bound_identity: None,
    }
}

impl ProfileRegistryData {
    /// 查找当前激活的连接配置
    pub fn active_profile(&self) -> Option<&ConnectionProfile> {
        let active_id = self.active_profile_id.as_deref()?;
        self.profiles.iter().find(|p| p.id == active_id)
    }

    /// 查找可变引用的指定连接配置
    pub fn find_mut(&mut self, profile_id: &str) -> Option<&mut ConnectionProfile> {
        self.profiles.iter_mut().find(|p| p.id == profile_id)
    }

    /// 新增或更新连接配置，并在首次创建时自动设为激活环境
    pub fn upsert(
        &mut self,
        input: SaveConnectionProfileInput,
        is_debug_build: bool,
    ) -> Result<ConnectionProfile, String> {
        let name = input.name.trim();
        if name.is_empty() {
            return Err("环境名称不能为空".to_string());
        }
        if name.chars().count() > 48 {
            return Err("环境名称长度不能超过 48 个字符".to_string());
        }

        let api_base_url = validate_api_base_url(
            &input.api_base_url,
            input.allow_insecure_http,
            is_debug_build,
        )?;
        let web_admin_url = validate_web_admin_url(input.web_admin_url.as_deref())?;
        let default_tenant_code = input
            .default_tenant_code
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        if let Some(existing_id) = input.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(existing) = self.find_mut(existing_id) {
                let base_changed = existing.api_base_url != api_base_url;
                existing.name = name.to_string();
                existing.api_base_url = api_base_url;
                existing.web_admin_url = web_admin_url;
                existing.default_tenant_code = default_tenant_code;
                existing.allow_insecure_http = input.allow_insecure_http;
                if base_changed {
                    existing.last_login_summary = None;
                    existing.last_bound_identity = None;
                }
                return Ok(existing.clone());
            }
        }

        let created = ConnectionProfile {
            id: format!("prof-{}", Uuid::new_v4().simple()),
            name: name.to_string(),
            api_base_url,
            web_admin_url,
            default_tenant_code,
            allow_insecure_http: input.allow_insecure_http,
            last_login_summary: None,
            last_bound_identity: None,
        };
        if self.active_profile_id.is_none() {
            self.active_profile_id = Some(created.id.clone());
        }
        self.profiles.push(created.clone());
        Ok(created)
    }

    /// 删除指定连接配置；若恰为当前激活项则回退至剩余首项或 `None`
    pub fn remove(&mut self, profile_id: &str) -> bool {
        let before = self.profiles.len();
        self.profiles.retain(|p| p.id != profile_id);
        let removed = self.profiles.len() < before;
        if removed && self.active_profile_id.as_deref() == Some(profile_id) {
            self.active_profile_id = self.profiles.first().map(|p| p.id.clone());
        }
        removed
    }

    /// 切换当前激活连接配置
    pub fn set_active(&mut self, profile_id: &str) -> Result<ConnectionProfile, String> {
        let Some(found) = self.profiles.iter().find(|p| p.id == profile_id).cloned() else {
            return Err(format!("未找到连接配置 `{profile_id}`"));
        };
        self.active_profile_id = Some(found.id.clone());
        Ok(found)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_blocks_non_loopback_http_unless_explicitly_allowed() {
        assert!(validate_api_base_url("https://api.example.com/", false, false).is_ok());
        assert_eq!(
            validate_api_base_url("https://api.example.com/", false, false).expect("normalize"),
            "https://api.example.com"
        );
        assert!(validate_api_base_url("http://127.0.0.1:28100", false, false).is_ok());
        assert!(validate_api_base_url("http://localhost:28100", false, false).is_ok());

        // 生产态未勾选 allow_insecure_http 拦截内网/公网明文 HTTP
        assert!(validate_api_base_url("http://10.0.0.12:28100", false, false).is_err());
        // 显式勾选允许受信内网 HTTP 时放行并可被警示检测命中
        let allowed =
            validate_api_base_url("http://10.0.0.12:28100/", true, false).expect("explicit http");
        assert_eq!(allowed, "http://10.0.0.12:28100");
        assert!(is_insecure_lan_http(&allowed));
        assert!(!is_insecure_lan_http("http://127.0.0.1:28100"));
        assert!(!is_insecure_lan_http("https://10.0.0.12:28100"));
    }

    #[test]
    fn url_validation_rejects_credentials_query_and_bad_schemes() {
        assert!(validate_api_base_url("ftp://example.com", true, true).is_err());
        assert!(validate_api_base_url("https://user:pass@api.example.com", false, false).is_err());
        assert!(validate_api_base_url("https://api.example.com?x=1", false, false).is_err());
    }

    #[test]
    fn registry_crud_and_active_fallback_work() {
        let mut reg = ProfileRegistryData::default();
        let p1 = reg
            .upsert(
                SaveConnectionProfileInput {
                    id: None,
                    name: "生产环境".into(),
                    api_base_url: "https://prod.example.com".into(),
                    web_admin_url: Some("https://admin.example.com".into()),
                    default_tenant_code: Some("000000".into()),
                    allow_insecure_http: false,
                },
                false,
            )
            .expect("create p1");
        assert_eq!(reg.active_profile_id.as_deref(), Some(p1.id.as_str()));

        let p2 = reg
            .upsert(
                SaveConnectionProfileInput {
                    id: None,
                    name: "预发环境".into(),
                    api_base_url: "https://stage.example.com".into(),
                    web_admin_url: None,
                    default_tenant_code: None,
                    allow_insecure_http: false,
                },
                false,
            )
            .expect("create p2");
        reg.set_active(&p2.id).expect("switch to p2");
        assert_eq!(reg.active_profile_id.as_deref(), Some(p2.id.as_str()));

        assert!(reg.remove(&p2.id));
        assert_eq!(reg.active_profile_id.as_deref(), Some(p1.id.as_str()));
    }
}
