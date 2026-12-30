# ateng-solid-desktop

> **ateng-solid** 全端开源生态的官方 B 端跨平台企业员工桌面效率工作台（**Tauri v2 Rust 原生壳 + React 19**；Windows x64 + macOS Apple Silicon / Intel 双一等公民，Linux 源码兼容与 CI 可构建；依据根仓 `ADR-0015` 永久豁免 `ateng-ui` 与 `yalc` 门禁，零生产 Docker 镜像）。

依赖版本真源见 [`package.json`](./package.json) 与 [`src-tauri/Cargo.toml`](./src-tauri/Cargo.toml)；领域词汇表见 [`CONTEXT.md`](./CONTEXT.md)；子仓架构决策见 [`docs/adr/README.md`](./docs/adr/README.md)。

---

## 0. 对外契约与能力全景速查矩阵

### 0.1 四类原生窗口、前端路由与主视图

| 窗口标签 (`label`) | Hash 路由 (`path`) | 核心视图 / 能力 | 权限清单 (`capabilities/`) | 锚定离线测试 (`test/core/`) |
| :--- | :--- | :--- | :--- | :--- |
| `main`（主工作台） | `/main/home` | `CoreHomeView`（员工问候、原生动作卡、Web 书签 CRUD、`focusCards` 扩展槽） | `core-main.json` | `shell-smoke.test.tsx` · `tray-spotlight-shortcuts-extensions.test.tsx` |
| `main`（主工作台） | `/main/clipboard` | `CoreClipboardView`（虚拟列表、中文 FTS5/短词检索、图片缩略图、置顶、隐私暂停与清空确认） | `core-main.json` | `clipboard-history.test.tsx` |
| `main`（主工作台） | `/main/settings` | `CoreSettingsView`（常规与外观 / 账号与设备 / 安全与锁屏 / 全局快捷键 / 诊断与关于 + `settingsSections`） | `core-main.json` | `pin-security-diagnostics.test.tsx` · `tray-spotlight-shortcuts-extensions.test.tsx` |
| `main`（未登录态） | `/main/*` | `LoginView`（多环境首启探活、账密+验证码+`101004`、`ext-auth-otp`+`112005`、`ext-auth-mfa` 首绑离线二维码与 8 组恢复码） | `core-main.json` | `auth-and-profile.test.tsx` |
| `spotlight`（预热浮窗） | `/spotlight` | `SpotlightView`（零 Radix ARIA 命令面板：原生动作、环境切换、Web 书签、剪贴板历史与 `spotlightProviders`） | `core-spotlight.json` | `tray-spotlight-shortcuts-extensions.test.tsx` |
| `tray-popover`（预热弹层） | `/tray-popover` | `TrayPopoverView`（在线/离线状态、快捷动作与 `trayFeeds` 扩展未读动态） | `core-tray.json` | `tray-spotlight-shortcuts-extensions.test.tsx` |
| `capture-overlay`（按需建毁） | `/capture-overlay` | `CaptureOverlayView`（二进制帧直传、选区裁剪、4 工具 Canvas、撤销/重做、复制/另存 PNG 与 `captureActions`） | `capture-overlay.json` | `capture-overlay.test.tsx` |

### 0.2 Rust 原生模块与 Tauri Command 全景

| 能力域 | Rust 核心模块 (`src-tauri/src/core/`) | 暴露 Tauri Commands | 对应前端桥接 (`src/bridge/`) | Rust 单元测试模块 |
| :--- | :--- | :--- | :--- | :--- |
| **主壳与偏好真源** | `state.rs` · `brand.rs` · `device.rs` | `shell_get_snapshot` · `shell_set_theme` · `shell_set_locale` · `shell_set_close_behavior` · `shell_set_idle_lock_minutes` · `shell_show_main_window` · `device_reset_id` | `shell.ts` · `security.ts` · `gateway.ts` | `state::tests` · `device::tests` |
| **连接配置与托管网关** | `profile.rs` · `gateway.rs` · `secrets.rs` · `vault.rs` | `profile_list` · `profile_save` · `profile_delete` · `profile_probe` · `profile_switch` · `gateway_request` · `auth_login` · `auth_hydrate_info` · `auth_bootstrap_session` · `auth_update_password` · `auth_logout` · `auth_save_recovery_codes_txt` | `gateway.ts` · `security.ts` | `profile::tests` · `gateway::tests` · `secrets::tests` · `vault::tests` |
| **6 位离线 PIN 与诊断** | `pin_lock.rs` · `diagnostics.rs` | `pin_configure` · `pin_disable` · `pin_lock_now` · `pin_unlock` · `pin_forgot_reset` · `diagnostics_export_zip` | `security.ts` | `pin_lock::tests` · `diagnostics::tests` |
| **纯本地零上云剪贴板** | `clipboard_guard.rs` · `clipboard_history.rs` | `clipboard_write_sensitive` · `clipboard_list` · `clipboard_toggle_pin` · `clipboard_delete_item` · `clipboard_clear_all` · `clipboard_set_paused` · `clipboard_write_item` · `clipboard_read_image_data_url` | `clipboard.ts` · `gateway.ts` | `clipboard_guard::tests` · `clipboard_history::tests` |
| **全局截屏与选区标注** | `capture.rs` | `capture_start` · `capture_get_session` · `capture_get_frame_bytes`（二进制 `Response`）· `capture_copy_png` · `capture_save_png` · `capture_cancel` · `capture_open_screen_recording_settings` | `capture.ts` | `capture::tests` |
| **托盘、热键、书签与深链** | `tray.rs` · `shortcuts.rs` | `window_focus_main` · `window_toggle_spotlight` · `window_hide_spotlight` · `window_hide_tray_popover` · `shortcuts_list` · `shortcuts_rebind` · `shortcuts_reset_defaults` · `bookmarks_list` · `bookmarks_save` · `bookmarks_delete` · `app_quit` | `desktop.ts` | `shortcuts::tests` |

### 0.3 后端 `/admin/**` 11 项 1:1 消费契约与 8 类扩展声明槽位

- **已对接 `/admin/**` 端点（零修改服务端/管理端）**：`GET /admin/auth/login-config`、`GET /admin/auth/captcha`、`POST /admin/ext/auth-otp/send`、`POST /admin/auth/login`、`POST /admin/ext/auth-mfa/setup/init`、`GET /admin/auth/info`、`POST /admin/auth/logout`、`GET /admin/auth/profile`、`PUT /admin/auth/password`、`GET /admin/auth/profile/sessions`、`DELETE /admin/auth/profile/sessions/{sessionId}`。
- **8 类零假占位扩展槽位（[`src/app/extension-wiring.ts`](./src/app/extension-wiring.ts)）**：`navItems`、`focusCards`、`spotlightProviders`、`trayFeeds`、`topBarWidgets`（含 `drawerWidgets`）、`captureActions`、`settingsSections`、`lifecycleHooks`（配合 7 组 `EXT:<ID>` 裁剪围栏与运行态 `enabledExtensions` 双重门控）。

---

## 1. 模块定位与对称无环分层

- **差异化定位**：面向企业内部员工（`sys_user`），复用 `/admin/**` + `satoken-admin`（借 `X-Client-Device=DESKTOP` + `X-Device-Id` 隔离桌面独立长会话），不做第三套管理后台 CRUD，纯内核无扩展时收敛为 3 项常驻入口（聚焦 / 剪贴板 / 设置）+ Web 后台直达书签。
- **四域默认工程标识**：仓库与主二进制名 `ateng-solid-desktop`、Bundle `identifier` `io.github.atengk.solid.desktop`、Rust Library 名 `ateng_solid_desktop_lib`、存储前缀与自定义 URL Scheme 统一为 **`solid-desktop`**（`solid-desktop://`）、Vite 开发端口 **`28003`**。
- **对称无环依赖方向**：
  - 前端：`src/bridge/`（唯一允许导入 `@tauri-apps/api` 与原生插件，内建 `React.StrictMode` 安全的 `useTauriEvent` 与浏览器 `28003` 降级探针）➔ `src/core/` ➔ `src/modules/ext-<id>/`（零横向耦合）➔ `src/app/extension-wiring.ts`。
  - Rust：`src-tauri/src/core/` ➔ `src-tauri/src/modules/`；Capability 按「窗口 × 扩展」拆分为 `core-main.json`、`core-spotlight.json`、`core-tray.json`、`capture-overlay.json` 与未来 `ext-<id>.json`。

---

## 2. 核心架构与三层物理隔离存储

1. **层 ① 高敏凭据（OS Keyring + Fail-Closed 纯进程内存降级）**：`keyring` 绑定 `APP_IDENTIFIER`，按 `profileId` 隔离 `satoken-admin`、按 `(profileId, ownerTenantId, userId)` 隔离 6 位 PIN PBKDF2-HMAC-SHA256（100,000 轮）哈希，并为 `ext-desktop` 独立预留 `deviceSecret` 槽（`401` 单飞与登出绝不误删）；Linux 缺失 Secret Service 时自动 Fail-Closed 降级纯进程内存态并禁用持久化 PIN。
2. **层 ② 离线隔离库（`Scoped Local Vault`）**：按 `sha256(profileId + "\0" + ownerTenantId + "\0" + userId)[..16]` 物理分目录隔离 `vault.db`（`rusqlite` `bundled` + WAL + FTS5 `trigram` 自动触发器）、`clipboard_blobs/<sha256>.png` 与 `temp/`，支持断网冷启离线受控工作态与一键目录级物理粉碎。
3. **层 ③ 非敏偏好存储（`tauri-plugin-store`）**：仅存三态 Cobalt 主题、双语、关闭行为、闲置自动锁屏时长、持久 `X-Device-Id`、多环境连接配置、全局热键偏好与 Web 后台自定义书签，严禁写入任何令牌或私钥。

---

## 3. 安全红线、非功能边界与双速 CI

- **凭据零入 WebView**：所有 `/admin/**` 与 `/public/**` 业务请求由前端传站内相对路径（禁 `//`、`..` 与绝对 URL）交由 Rust 单例 `reqwest::Client`（启 `rustls-tls-native-roots` + `system-proxy`）发出，`satoken-admin` 永远不返回前端 JS 内存；Web 后台书签外链严禁拼接 `satoken-admin`。
- **隐私与内存安全**：剪贴板历史纯本地零上云，未登录 / PIN 锁屏 / 隐私暂停 / `clipboard_write_sensitive` 敏感豁免时严格跳过采集；全局截屏冻结帧零临时文件落盘，经 `tauri::ipc::Response` 二进制直传并在关闭覆盖窗后即时 `drop` 释放；脱敏诊断包（`.zip`）经强正则彻底剥离令牌、Cookie、密码、MFA 密钥与签名。
- **双速 CI 与本地钩子**：`.githooks/` 与 `.github/workflows/ci.yml`（每次 Push / PR，`ubuntu-22.04`）共同守卫禁用依赖黑名单、零凭据入库、扩展围栏平衡、前端四合一与 Rust 静态/单测；`.github/workflows/build-native.yml` 按条件触发三端原生打包与三档自动分级签名。

---

## 4. 本地开发与验证命令

> **前置环境**：Node.js 22+、pnpm 11+、Rust stable（Windows 本地编译/运行 Tauri 原生窗口另需安装 Visual Studio C++ Build Tools 提供 `link.exe`；无 MSVC 宿主机仍可运行纯浏览器 `28003` 预览与全部前端检查）。

```bash
# 1. 安装前端依赖并激活本地 Git Hooks
pnpm install
git config core.hooksPath .githooks

# 2. 纯浏览器前端预览（http://localhost:28003，自动代理 /admin -> http://127.0.0.1:28100）
pnpm dev

# 3. 拉起 Tauri 原生桌面开发窗口
pnpm tauri dev

# 4. 推送前全量离线质量门禁
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm check:ext-prune
cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

---

## 5. 许可证与文档导航

- **开源协议**：[Apache License 2.0](./LICENSE)（`Copyright 2026 Ateng (atengk)`）
- **工程与 AI 文档**：[`AGENTS.md`](./AGENTS.md) · [`CONTEXT.md`](./CONTEXT.md) · [`llms.txt`](./llms.txt) · [`docs/adr/README.md`](./docs/adr/README.md) · [`docs/specs/README.md`](./docs/specs/README.md) · [`CONTRIBUTING.md`](./CONTRIBUTING.md) · [`SECURITY.md`](./SECURITY.md)
