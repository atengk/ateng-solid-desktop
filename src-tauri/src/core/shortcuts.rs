//! 全局热键冲突治理引擎、Web 后台快捷书签存储与单实例安全深链路由解析器。
//!
//! 核心不变量：
//! - 启动期逐条非阻断注册 3 组默认全局快捷键（`Alt+Space` / `Alt+Shift+A` / `Alt+Shift+V`），
//!   单条冲突绝不阻塞其余热键或应用启动；Linux Wayland 自动标记 `unsupported`；
//! - 支持按键改绑、重复键冲突预检、注册失败原子回滚与一键恢复默认；
//! - Web 后台书签严格校验相对路径并拼接至当前 Profile 的 `webAdminUrl`，**严禁携带 `satoken-admin`**；
//! - `solid-desktop://open?view=...` 白名单路由导航，并预留 `solid-desktop://auth/...` 未来深链槽位。
//!
//! @author Ateng
//! @since 2026-12-30

use std::collections::HashMap;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use url::Url;
use uuid::Uuid;

use super::brand::URL_SCHEME;

/// 3 组纯内核全局快捷键动作标识
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ShortcutAction {
    Spotlight,
    Capture,
    Clipboard,
}

impl ShortcutAction {
    pub const ALL: [Self; 3] = [Self::Spotlight, Self::Capture, Self::Clipboard];

    pub fn default_accelerator(self) -> &'static str {
        match self {
            Self::Spotlight => "Alt+Space",
            Self::Capture => "Alt+Shift+A",
            Self::Clipboard => "Alt+Shift+V",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Spotlight => "呼出 Spotlight 全局命令面板",
            Self::Capture => "全局截屏与选区标注",
            Self::Clipboard => "唤起主窗并聚焦本地剪贴板历史",
        }
    }
}

/// 全局热键当前系统注册态
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ShortcutStatus {
    Registered,
    Conflict,
    Unsupported,
}

/// 暴露给前端设置页与诊断包的单条全局热键视图模型
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutBindingVO {
    pub action: ShortcutAction,
    pub label: String,
    pub accelerator: String,
    pub default_accelerator: String,
    pub status: ShortcutStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_message: Option<String>,
}

/// 最外缘系统热键注册薄 Trait 接缝（便于无 GUI 单元测试验证冲突与 Wayland 降级）
pub trait ShortcutRegistrar {
    fn is_wayland_unsupported(&self) -> bool;
    fn register(&self, action: ShortcutAction, accelerator: &str) -> Result<(), String>;
    fn unregister(&self, accelerator: &str);
}

/// 持久化于非敏感偏好 Store 的自定义热键映射
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedShortcutConfig {
    #[serde(default)]
    pub bindings: HashMap<ShortcutAction, String>,
}

/// 规范化快捷键表达式（至少包含一个修饰键与一个主键）
pub fn normalize_accelerator(raw: &str) -> Result<String, String> {
    let parts: Vec<&str> = raw
        .split('+')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if parts.len() < 2 {
        return Err(
            "全局快捷键至少需要包含 1 个修饰键（Alt/Ctrl/Shift/Super）与 1 个主键".to_string(),
        );
    }

    let mut has_alt = false;
    let mut has_ctrl = false;
    let mut has_shift = false;
    let mut has_super = false;
    let mut main_key: Option<String> = None;

    for part in parts {
        match part.to_ascii_lowercase().as_str() {
            "alt" | "option" => has_alt = true,
            "ctrl" | "control" => has_ctrl = true,
            "shift" => has_shift = true,
            "cmd" | "command" | "meta" | "super" | "commandorcontrol" | "cmdorctrl" => {
                has_super = true;
            }
            other => {
                if main_key.is_some() {
                    return Err("快捷键只能包含一个非修饰主键".to_string());
                }
                let canonical = match other {
                    "space" | " " => "Space".to_string(),
                    "enter" | "return" => "Enter".to_string(),
                    "tab" => "Tab".to_string(),
                    "escape" | "esc" => return Err("不可将 Esc 绑定为全局热键主键".to_string()),
                    k if k.len() == 1 && k.bytes().all(|b| b.is_ascii_alphanumeric()) => {
                        k.to_ascii_uppercase()
                    }
                    k if k.starts_with('f')
                        && k.len() >= 2
                        && k[1..].parse::<u8>().is_ok_and(|n| (1..=12).contains(&n)) =>
                    {
                        k.to_ascii_uppercase()
                    }
                    _ => return Err(format!("不支持的快捷键主键: {part}")),
                };
                main_key = Some(canonical);
            }
        }
    }

    if !(has_alt || has_ctrl || has_shift || has_super) {
        return Err("全局快捷键必须包含修饰键（如 Alt、Ctrl 或 Shift）".to_string());
    }
    let Some(key) = main_key else {
        return Err("请同时按下目标主键（如字母、数字、Space 或 F1-F12）".to_string());
    };

    let mut tokens = Vec::new();
    if has_ctrl {
        tokens.push("Ctrl".to_string());
    }
    if has_alt {
        tokens.push("Alt".to_string());
    }
    if has_shift {
        tokens.push("Shift".to_string());
    }
    if has_super {
        tokens.push("Super".to_string());
    }
    tokens.push(key);
    Ok(tokens.join("+"))
}

/// 进程级全局热键状态真源与冲突治理管理器
pub struct GlobalShortcutRegistry {
    bindings: Mutex<Vec<ShortcutBindingVO>>,
}

impl GlobalShortcutRegistry {
    /// 构建初始热键注册表（合并持久化自定义配置）
    pub fn from_persisted(config: &PersistedShortcutConfig) -> Self {
        let items = ShortcutAction::ALL
            .into_iter()
            .map(|action| {
                let accelerator = config
                    .bindings
                    .get(&action)
                    .and_then(|raw| normalize_accelerator(raw).ok())
                    .unwrap_or_else(|| action.default_accelerator().to_string());
                ShortcutBindingVO {
                    action,
                    label: action.label().to_string(),
                    accelerator,
                    default_accelerator: action.default_accelerator().to_string(),
                    status: ShortcutStatus::Unsupported,
                    status_message: None,
                }
            })
            .collect();
        Self {
            bindings: Mutex::new(items),
        }
    }

    /// 读取全部 3 组热键当前绑定与系统注册态快照
    pub fn list(&self) -> Vec<ShortcutBindingVO> {
        self.bindings
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    /// 导出可持久化的非敏配置快照
    pub fn to_persisted(&self) -> PersistedShortcutConfig {
        let guard = self.bindings.lock().unwrap_or_else(|p| p.into_inner());
        let bindings = guard
            .iter()
            .map(|item| (item.action, item.accelerator.clone()))
            .collect();
        PersistedShortcutConfig { bindings }
    }

    /// 启动期逐条非阻断注册 3 组全局热键（单条冲突或 Wayland 受限绝不阻断其余热键与启动）
    pub fn register_all_non_blocking(
        &self,
        registrar: &dyn ShortcutRegistrar,
    ) -> Vec<ShortcutBindingVO> {
        let mut guard = self.bindings.lock().unwrap_or_else(|p| p.into_inner());
        if registrar.is_wayland_unsupported() {
            for item in guard.iter_mut() {
                item.status = ShortcutStatus::Unsupported;
                item.status_message = Some(
                    "当前 Linux Wayland 桌面会话限制全局热键拦截，请使用窗口内快捷键或系统托盘唤起。"
                        .to_string(),
                );
            }
            return guard.clone();
        }

        for item in guard.iter_mut() {
            match registrar.register(item.action, &item.accelerator) {
                Ok(()) => {
                    item.status = ShortcutStatus::Registered;
                    item.status_message = None;
                }
                Err(reason) => {
                    item.status = ShortcutStatus::Conflict;
                    item.status_message = Some(format!(
                        "热键 {} 已被系统或其他应用占用（{reason}），可在设置页改绑。",
                        item.accelerator
                    ));
                }
            }
        }
        guard.clone()
    }

    /// 改绑指定动作的全局热键：执行格式校验、仓内重复键冲突预检及系统注册原子回滚
    pub fn rebind(
        &self,
        action: ShortcutAction,
        raw_accelerator: &str,
        registrar: &dyn ShortcutRegistrar,
    ) -> Result<Vec<ShortcutBindingVO>, String> {
        let normalized = normalize_accelerator(raw_accelerator)?;
        let mut guard = self.bindings.lock().unwrap_or_else(|p| p.into_inner());

        // 1. 仓内互斥预检：禁止两条动作绑定同一热键
        if let Some(conflict_item) = guard.iter().find(|item| {
            item.action != action && item.accelerator.eq_ignore_ascii_case(&normalized)
        }) {
            return Err(format!(
                "热键 {normalized} 已被「{}」占用，请更换组合键",
                conflict_item.label
            ));
        }

        let Some(target) = guard.iter_mut().find(|item| item.action == action) else {
            return Err("未知快捷键动作".to_string());
        };

        if registrar.is_wayland_unsupported() {
            target.accelerator = normalized;
            target.status = ShortcutStatus::Unsupported;
            target.status_message =
                Some("已保存偏好按键；当前 Linux Wayland 会话不支持全局热键拦截。".to_string());
            return Ok(guard.clone());
        }

        let previous_acc = target.accelerator.clone();
        let was_registered = target.status == ShortcutStatus::Registered;
        if was_registered {
            registrar.unregister(&previous_acc);
        }

        match registrar.register(action, &normalized) {
            Ok(()) => {
                target.accelerator = normalized;
                target.status = ShortcutStatus::Registered;
                target.status_message = None;
                Ok(guard.clone())
            }
            Err(reason) => {
                // 冲突失败时尽力回滚旧热键，避免用户丢失原有可用绑定
                if was_registered && registrar.register(action, &previous_acc).is_ok() {
                    target.status = ShortcutStatus::Registered;
                    target.status_message = None;
                } else {
                    target.status = ShortcutStatus::Conflict;
                    target.status_message = Some(format!("注册冲突: {reason}"));
                }
                Err(format!(
                    "系统注册热键 {normalized} 冲突（{reason}），已保留原绑定 {previous_acc}"
                ))
            }
        }
    }

    /// 一键恢复全部 3 组热键为默认组合并重新非阻断注册
    pub fn reset_defaults(&self, registrar: &dyn ShortcutRegistrar) -> Vec<ShortcutBindingVO> {
        {
            let mut guard = self.bindings.lock().unwrap_or_else(|p| p.into_inner());
            for item in guard.iter_mut() {
                if item.status == ShortcutStatus::Registered {
                    registrar.unregister(&item.accelerator);
                }
                item.accelerator = item.default_accelerator.clone();
            }
        }
        self.register_all_non_blocking(registrar)
    }
}

/// Web 后台直达快捷书签模型
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebBookmark {
    pub id: String,
    pub title: String,
    pub path: String,
    pub description: String,
    pub builtin: bool,
}

/// 新增或编辑自定义 Web 书签入参
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveWebBookmarkInput {
    pub id: Option<String>,
    pub title: String,
    pub path: String,
    pub description: Option<String>,
}

/// 内置 3 条默认 Web 后台书签（用户与权限 / 在线会话治理 / 个人中心）
pub fn default_web_bookmarks() -> Vec<WebBookmark> {
    vec![
        WebBookmark {
            id: "builtin-system-user".to_string(),
            title: "用户与权限".to_string(),
            path: "/system/user".to_string(),
            description: "前往 Web 管理后台维护组织架构、员工账号与角色权限".to_string(),
            builtin: true,
        },
        WebBookmark {
            id: "builtin-system-online".to_string(),
            title: "在线会话治理".to_string(),
            path: "/system/online".to_string(),
            description: "在 Web 管理后台按端型与设备指纹排查在线终端会话".to_string(),
            builtin: true,
        },
        WebBookmark {
            id: "builtin-profile".to_string(),
            title: "个人中心".to_string(),
            path: "/profile".to_string(),
            description: "在 Web 管理后台编辑个人头像、基础资料与安全绑定".to_string(),
            builtin: true,
        },
    ]
}

/// 校验并规范化书签站内相对路由（严格禁止注入 `satoken-admin` 或危险脚本协议）
pub fn sanitize_bookmark_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.starts_with('/') || trimmed.starts_with("//") {
        return Err("书签路径必须是以 `/` 开头的站内相对路径（如 `/system/user`）".to_string());
    }
    if trimmed.contains("..") || trimmed.contains('\r') || trimmed.contains('\n') {
        return Err("书签路径包含非法跳转或控制字符".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("satoken-admin") || lower.contains("token=") || lower.contains("javascript:")
    {
        return Err("严禁在 Web 后台书签 URL 中拼接认证令牌或脚本参数".to_string());
    }
    Ok(trimmed.to_string())
}

/// 安全拼接 `<webAdminUrl><path>`，保证零令牌泄露且协议仅限 http/https
pub fn build_safe_web_admin_url(
    web_admin_base: &str,
    relative_path: &str,
) -> Result<String, String> {
    let safe_path = sanitize_bookmark_path(relative_path)?;
    let trimmed_base = web_admin_base.trim().trim_end_matches('/');
    let parsed_base =
        Url::parse(trimmed_base).map_err(|err| format!("配套 Web 后台地址格式无效: {err}"))?;
    if !matches!(parsed_base.scheme(), "http" | "https") {
        return Err("仅允许使用 http/https 协议打开配套 Web 后台".to_string());
    }
    let full = format!("{trimmed_base}{safe_path}");
    let parsed = Url::parse(&full).map_err(|err| format!("拼接书签 URL 失败: {err}"))?;
    if parsed
        .query()
        .is_some_and(|q| q.to_ascii_lowercase().contains("satoken-admin"))
    {
        return Err("严禁在书签 URL 携带 satoken-admin 令牌".to_string());
    }
    Ok(parsed.to_string())
}

/// 进程级 Web 后台书签存储（内置 3 项 + 员工自定义增删改）
pub struct WebBookmarkStore {
    custom: Mutex<Vec<WebBookmark>>,
}

impl WebBookmarkStore {
    pub fn from_persisted(custom_items: Vec<WebBookmark>) -> Self {
        let sanitized = custom_items
            .into_iter()
            .filter(|b| !b.builtin && sanitize_bookmark_path(&b.path).is_ok())
            .collect();
        Self {
            custom: Mutex::new(sanitized),
        }
    }

    pub fn list_all(&self) -> Vec<WebBookmark> {
        let mut out = default_web_bookmarks();
        let guard = self.custom.lock().unwrap_or_else(|p| p.into_inner());
        out.extend(guard.iter().cloned());
        out
    }

    pub fn custom_snapshot(&self) -> Vec<WebBookmark> {
        self.custom
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    pub fn upsert(&self, input: SaveWebBookmarkInput) -> Result<Vec<WebBookmark>, String> {
        let title = input.title.trim();
        if title.is_empty() || title.chars().count() > 40 {
            return Err("书签名称不能为空且不超过 40 个字符".to_string());
        }
        let path = sanitize_bookmark_path(&input.path)?;
        let description = input
            .description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("自定义 Web 管理后台快捷入口")
            .to_string();

        let mut guard = self.custom.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(id) = input.id.as_deref().filter(|s| !s.trim().is_empty()) {
            if id.starts_with("builtin-") {
                return Err("内置默认书签不可修改或删除".to_string());
            }
            if let Some(existing) = guard.iter_mut().find(|item| item.id == id) {
                existing.title = title.to_string();
                existing.path = path;
                existing.description = description;
            } else {
                guard.push(WebBookmark {
                    id: id.to_string(),
                    title: title.to_string(),
                    path,
                    description,
                    builtin: false,
                });
            }
        } else {
            guard.push(WebBookmark {
                id: format!("bm-{}", Uuid::new_v4().simple()),
                title: title.to_string(),
                path,
                description,
                builtin: false,
            });
        }
        drop(guard);
        Ok(self.list_all())
    }

    pub fn delete(&self, id: &str) -> Result<Vec<WebBookmark>, String> {
        if id.starts_with("builtin-") {
            return Err("内置默认书签不可删除".to_string());
        }
        let mut guard = self.custom.lock().unwrap_or_else(|p| p.into_inner());
        guard.retain(|item| item.id != id);
        drop(guard);
        Ok(self.list_all())
    }
}

/// 单实例安全深度链接解析结果
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeepLinkTarget {
    /// 打开并聚焦主窗路由（如 `/main/home`、`/main/clipboard`、`/main/settings?tab=security`）
    NavigateMain { route: String },
    /// 呼出 Spotlight 命令面板
    OpenSpotlight,
    /// 触发全局截屏标注
    StartCapture,
    /// 预留 `solid-desktop://auth/...` 认证中继槽位
    AuthReserved { path: String },
}

/// 安全解析 `solid-desktop://` 自定义深度链接（仅白名单视图放行）
pub fn parse_deep_link_route(raw_uri: &str) -> Result<DeepLinkTarget, String> {
    let parsed = Url::parse(raw_uri.trim()).map_err(|err| format!("深度链接格式无效: {err}"))?;
    if !parsed.scheme().eq_ignore_ascii_case(URL_SCHEME) {
        return Err(format!("不支持的协议头: {}", parsed.scheme()));
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    match host.as_str() {
        "open" => {
            let mut view = "home".to_string();
            let mut tab: Option<String> = None;
            for (k, v) in parsed.query_pairs() {
                if k == "view" {
                    view = v.trim().to_ascii_lowercase();
                } else if k == "tab" {
                    let clean = v.trim().to_ascii_lowercase();
                    if matches!(
                        clean.as_str(),
                        "general" | "account" | "security" | "shortcuts" | "diagnostics"
                    ) {
                        tab = Some(clean);
                    }
                }
            }
            match view.as_str() {
                "home" => Ok(DeepLinkTarget::NavigateMain {
                    route: "/main/home".to_string(),
                }),
                "clipboard" => Ok(DeepLinkTarget::NavigateMain {
                    route: "/main/clipboard".to_string(),
                }),
                "settings" => {
                    let route = match tab {
                        Some(t) => format!("/main/settings?tab={t}"),
                        None => "/main/settings".to_string(),
                    };
                    Ok(DeepLinkTarget::NavigateMain { route })
                }
                "spotlight" => Ok(DeepLinkTarget::OpenSpotlight),
                "capture" => Ok(DeepLinkTarget::StartCapture),
                other => Err(format!("未授权的深链目标视图: {other}")),
            }
        }
        "auth" => Ok(DeepLinkTarget::AuthReserved {
            path: parsed.path().to_string(),
        }),
        other => Err(format!("未支持的深链域: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::sync::Mutex;

    use super::*;

    struct MockShortcutRegistrar {
        wayland: bool,
        busy_keys: HashSet<String>,
        active: Mutex<HashSet<String>>,
    }

    impl MockShortcutRegistrar {
        fn new(wayland: bool, busy: &[&str]) -> Self {
            Self {
                wayland,
                busy_keys: busy.iter().map(|s| s.to_string()).collect(),
                active: Mutex::new(HashSet::new()),
            }
        }
    }

    impl ShortcutRegistrar for MockShortcutRegistrar {
        fn is_wayland_unsupported(&self) -> bool {
            self.wayland
        }

        fn register(&self, _action: ShortcutAction, accelerator: &str) -> Result<(), String> {
            if self.busy_keys.contains(accelerator) {
                return Err("OS busy".to_string());
            }
            self.active
                .lock()
                .expect("lock")
                .insert(accelerator.to_string());
            Ok(())
        }

        fn unregister(&self, accelerator: &str) {
            self.active.lock().expect("lock").remove(accelerator);
        }
    }

    #[test]
    fn shortcuts_register_non_blocking_handle_conflicts_rebind_and_reset() {
        let registry = GlobalShortcutRegistry::from_persisted(&PersistedShortcutConfig::default());
        let registrar = MockShortcutRegistrar::new(false, &["Alt+Space"]);

        let list = registry.register_all_non_blocking(&registrar);
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].status, ShortcutStatus::Conflict);
        assert_eq!(list[1].status, ShortcutStatus::Registered);
        assert_eq!(list[2].status, ShortcutStatus::Registered);

        // 仓内互斥拦截：尝试将 Spotlight 改为已被 Capture 占用的 Alt+Shift+A
        let dup_err = registry
            .rebind(ShortcutAction::Spotlight, "alt+shift+a", &registrar)
            .expect_err("must reject duplicate");
        assert!(dup_err.contains("占用"));

        // 合法改绑 Alt+K 成功切换为 Registered
        let rebound = registry
            .rebind(ShortcutAction::Spotlight, "option+k", &registrar)
            .expect("rebind to Alt+K");
        assert_eq!(rebound[0].accelerator, "Alt+K");
        assert_eq!(rebound[0].status, ShortcutStatus::Registered);

        // 一键恢复默认
        let reset = registry.reset_defaults(&registrar);
        assert_eq!(reset[0].accelerator, "Alt+Space");
        assert_eq!(reset[0].status, ShortcutStatus::Conflict);
    }

    #[test]
    fn wayland_marks_all_shortcuts_unsupported_without_blocking() {
        let registry = GlobalShortcutRegistry::from_persisted(&PersistedShortcutConfig::default());
        let registrar = MockShortcutRegistrar::new(true, &[]);
        let list = registry.register_all_non_blocking(&registrar);
        assert!(list.iter().all(|s| s.status == ShortcutStatus::Unsupported));
    }

    #[test]
    fn web_bookmarks_crud_and_safe_url_never_carry_satoken() {
        let store = WebBookmarkStore::from_persisted(vec![]);
        assert_eq!(store.list_all().len(), 3);

        // 禁止在路径中拼入 satoken-admin
        let bad = store.upsert(SaveWebBookmarkInput {
            id: None,
            title: "越权书签".into(),
            path: "/system/user?satoken-admin=secret".into(),
            description: None,
        });
        assert!(bad.is_err());

        let added = store
            .upsert(SaveWebBookmarkInput {
                id: None,
                title: "审计日志".into(),
                path: "/system/oper-log".into(),
                description: Some("直达审计日志页".into()),
            })
            .expect("add custom bookmark");
        assert_eq!(added.len(), 4);
        let custom_id = added[3].id.clone();

        let url = build_safe_web_admin_url("https://admin.example.com/", &added[3].path)
            .expect("safe url");
        assert_eq!(url, "https://admin.example.com/system/oper-log");
        assert!(!url.contains("satoken-admin"));

        assert!(store.delete("builtin-profile").is_err());
        let after_del = store.delete(&custom_id).expect("delete custom");
        assert_eq!(after_del.len(), 3);
    }

    #[test]
    fn deep_link_parser_allows_whitelisted_views_and_reserves_auth() {
        let lower_scheme = URL_SCHEME.to_ascii_lowercase();
        let upper_scheme = URL_SCHEME.to_ascii_uppercase();
        assert_eq!(
            parse_deep_link_route(&format!("{lower_scheme}://open?view=clipboard"))
                .expect("clipboard"),
            DeepLinkTarget::NavigateMain {
                route: "/main/clipboard".to_string()
            }
        );
        assert_eq!(
            parse_deep_link_route(&format!(
                "{upper_scheme}://open?view=settings&tab=shortcuts"
            ))
            .expect("settings"),
            DeepLinkTarget::NavigateMain {
                route: "/main/settings?tab=shortcuts".to_string()
            }
        );
        assert_eq!(
            parse_deep_link_route(&format!("{lower_scheme}://auth/callback")).expect("auth slot"),
            DeepLinkTarget::AuthReserved {
                path: "/callback".to_string()
            }
        );
        assert!(parse_deep_link_route("https://evil.example/open?view=home").is_err());
        assert!(parse_deep_link_route(&format!("{lower_scheme}://open?view=evil")).is_err());
    }
}
