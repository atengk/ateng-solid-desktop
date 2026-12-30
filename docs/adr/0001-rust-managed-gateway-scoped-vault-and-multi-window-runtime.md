# ADR-0001: Rust 全托管 HTTP 网关、三维哈希离线隔离库与单 Bundle 四窗单一状态真源架构

- **状态**：`Accepted`
- **日期**：`2026-12-30`
- **作者**：`Ateng`

---

## 1. 背景与决策概要

在根仓 `ADR-0015` 确立 Tauri v2 + React 19 技术选型后，`ateng-solid-desktop` 仓内仍存在三项难以逆转、直接决定安全防线与多窗口稳定性的运行时架构抉择：前端如何安全访问任意用户配置的企业后端地址、多环境/多租户/多账号本地数据如何物理隔离与降级、以及四类原生窗口之间如何低内存同步共享状态。

我们锁定以下三项仓内不变量：

1. **Rust 全托管 HTTP 网关与凭据零入 WebView**：所有 `/admin/**` 与 `/public/**` 业务请求均由前端仅传站内相对路径（禁 `//`、`..` 与绝对外部 URL）交由 Rust 单例 `reqwest::Client`（启 `rustls-tls-native-roots` + `system-proxy`）校验并拼接当前激活连接配置基址发出，由 Rust 自动注入 `satoken-admin` 及桌面多设备头；**前端 WebView JS 内存永远不接触明文 `satoken-admin`**，`capabilities` 零通配 `http(s)://**` URL 放行。
2. **三维哈希 `Scoped Local Vault` 与 Keyring Fail-Closed 降级**：每个登录态按 `$APPDATA/vaults/<sha256(profileId + "\0" + ownerTenantId + "\0" + userId)[..16]>/` 物理分目录隔离 `rusqlite`（WAL + FTS5）、`clipboard_blobs/` 与 `temp/`，远程擦除时关闭连接并删除整目录即可 100% 物理粉碎；Linux 缺失 Secret Service 守护进程时 `keyring` Fail-Closed 降级为纯进程内存态（严禁明文落盘），仅在 `debug_assertions` 开发编译态允许显式环境变量开启内存桩缓解 macOS 未签名重编弹窗。
3. **单 Bundle 多入口四窗生命周期与 Rust 单一状态真源**：单前端构建产物以 Hash 路由驱动 `main`（`visible: false` 恢复几何防白闪；macOS 原生 Overlay 真交通灯、Win/Linux 自定义 42px 标题栏）、`spotlight`（预热 Hide/Show）、`tray-popover`（预热 Hide/Show）与 `capture-overlay`（按需建毁）；全部跨窗共享态以 Rust `tauri::State` 为唯一真源，变更经 `solid://state-changed` 事件广播同步至全部存活窗口，前端通过唯一 `src/bridge/` 与含 `cancelled` 守卫的 `useTauriEvent` 根治 `React.StrictMode` 双挂载重复监听。

---

## 2. 备选方案与权衡

| 备选方案 | 放弃原因 |
| :--- | :--- |
| **前端直接调用 `@tauri-apps/plugin-http` `fetch` 并在 JS 状态库持有 `satoken-admin`** | 因员工可自由配置内网/公网连接配置地址，插件 `fetch` 迫使 `capabilities` 放开通配 `http(s)://**` 权限；且明文 7 天长会话暴露在 WebView JS 堆中并在多窗口间复制，显著扩大 XSS 与多窗漂移风险 |
| **单库加 `tenant_id`/`user_id` 列共享本地 SQLite 或使用 `tauri-plugin-sql`** | 远程擦除（`129010`）难以在 WAL/FTS5 索引页中保证物理粉碎，单库锁竞争高且前端直拼 SQL 不受控；三维哈希分目录彻底消除串库并支持一键目录级粉碎 |
| **每个窗口独立 Vite 多页 Bundle 或用前端 `localStorage` 跨窗同步** | 多 Bundle 重复打包增加安装体积与构建耗时；Tauri 多 WebView 各自维护独立 JS 堆且 `localStorage` 无法承载敏感态与 Rust 后台事件同步 |
| **macOS 同样使用 `decorations: false` 由前端自绘假交通灯** | 假交通灯无法享有 macOS 原生悬停绿灯分屏菜单、原生窗口圆角阴影与全屏动画；采用 `titleBarStyle: "Overlay"` 保留原生真交通灯同时兼容自定义顶栏布局 |

---

## 3. 下游影响

- 全部业务代码严禁直接导入 `@tauri-apps/api` 或原生插件（由 ESLint `no-restricted-imports` 强制拦截），必须经 `src/bridge/` 访问；
- 纯浏览器 `http://localhost:28003` 开发预览态由 `src/bridge/` 自动识别无 `__TAURI_INTERNALS__` 并优雅降级至 Vite 同源 `/admin` 代理 `fetch` 与原生能力提示态，保证无 Rust/MSVC 宿主机仍可正常研发前端界面；
- 后续 `Spec 13D` 的 `ext-notice` SSE 长连接、500MB 分片上传与 `ext-desktop` `129010` 擦除直接复用同一 Rust 托管网关、三维隔离库销毁原语与 `401` 单飞 `on_unauthorized_hook`。

---

## 4. 实施期实证校准注记 (`2026-12-30` · Spec 13C)

1. **Spotlight 零 Radix 原语实现**：实测上游 `cmdk` 强传递依赖 `@radix-ui/react-dialog` 等 16 个 `@radix-ui/*` 子包，违反本仓 `.githooks` / CI `boundary-guard` 锁文件零 `radix-ui` 红线；`SpotlightView` 改用自研零依赖原生 ARIA `combobox` + `listbox` 命令面板，完整支持键盘导航与中文 IME 防误触，同时保持依赖树 100% 锁定 `@base-ui/react`。
2. **托盘模板图标与 Linux Wayland 全局热键安全降级**：Tauri 2.13 已将 `TrayIconBuilder::icon_as_template` 标记为弃用，改用无告警替代 API `TrayIconBuilder::icon_templated` 自动适配 macOS 浅深色菜单栏；Linux Wayland 会话启动期跳过加载 X11 全局热键后端并将 3 组全局热键标注为 `unsupported`，杜绝无 XWayland 环境下启动失败。
