# ateng-solid-desktop

> **ateng-solid** 全端开源生态的官方 B 端跨平台企业员工桌面效率工作台（**Tauri v2 Rust 原生壳 + React 19**；Windows x64 + macOS Apple Silicon / Intel 双一等公民，Linux 源码兼容与 CI 可构建；依据根仓 `ADR-0015` 永久豁免 `ateng-ui` 与 `yalc` 门禁，零生产 Docker 镜像）。

依赖版本真源见 [`package.json`](./package.json) 与 [`src-tauri/Cargo.toml`](./src-tauri/Cargo.toml)；15 项领域词汇表真源见 [`CONTEXT.md`](./CONTEXT.md)；子仓架构决策见 [`docs/adr/README.md`](./docs/adr/README.md)（[`ADR-0001`](./docs/adr/0001-rust-managed-gateway-scoped-vault-and-multi-window-runtime.md) · [`ADR-0002`](./docs/adr/0002-zero-coupling-extension-runtime-and-native-spooler-printing.md)）。

---

## 界面预览

> 基于 Windows x64 Release 原生包（`ateng-solid-desktop.exe`，`1200×810` 主窗与 `640×440` Spotlight 浮窗）连接单体后端实拍；7 项可选扩展切片的详细运行截图同步收录于 [`src/modules/README.md`](./src/modules/README.md)。

| 今日聚焦（浅色 · 7/7 扩展挂载与 SSE 实时角标） | 今日聚焦（深色 Cobalt · 跨窗口主题广播） |
| :---: | :---: |
| ![今日聚焦首页浅色](./docs/assets/screenshots/home-light.webp) | ![今日聚焦首页深色](./docs/assets/screenshots/home-dark.webp) |

<details>
<summary>展开查看引导登录、剪贴板、设置与 Spotlight 浮窗截图（7 张）</summary>

| 首次连接引导（Release 默认无硬编码环境） | 动态多态登录（账密 / 邮箱验证码 / 多租户） |
| :---: | :---: |
| ![首次连接服务端环境引导](./docs/assets/screenshots/onboarding-light.webp) | ![桌面工作台多态登录](./docs/assets/screenshots/login-light.webp) |
| **本地剪贴板历史（零上云 · FTS5 秒搜）** | **系统设置 · 常规与外观** |
| ![本地剪贴板历史](./docs/assets/screenshots/clipboard-light.webp) | ![系统设置常规与外观](./docs/assets/screenshots/settings-light.webp) |
| **系统设置 · 3 组全局热键注册态** | **Spotlight 全局命令面板（浅色）** |
| ![系统设置全局快捷键](./docs/assets/screenshots/settings-shortcuts.webp) | ![Spotlight 命令面板浅色](./docs/assets/screenshots/spotlight-light.webp) |
| **Spotlight 跨源聚合检索（深色 · `ext-workspace`）** | — |
| ![Spotlight 深色聚合检索](./docs/assets/screenshots/spotlight-dark-search.webp) | — |

</details>

<details>
<summary>展开查看 7 项官方扩展切片实拍预览（9 张，详见 src/modules/README.md）</summary>

| `ext-desktop` · 桌面更新与通道（无公钥降级） | `ext-workspace` · 效率空间待办看板 |
| :---: | :---: |
| ![ext-desktop 桌面更新与通道](./docs/assets/screenshots/ext-desktop.webp) | ![ext-workspace 待办看板](./docs/assets/screenshots/ext-workspace.webp) |
| **`ext-workspace` · Markdown 便签与 FTS5** | **`ext-notice` · Rust 单点 SSE 实时收件箱** |
| ![ext-workspace Markdown 便签](./docs/assets/screenshots/ext-workspace-notes.webp) | ![ext-notice 实时收件箱](./docs/assets/screenshots/ext-notice.webp) |
| **`ext-workflow` · 四页签审批速办与时间线** | **`ext-file` · 500 MB 断点快传与受控外链** |
| ![ext-workflow 审批速办](./docs/assets/screenshots/ext-workflow.webp) | ![ext-file 快传与外链](./docs/assets/screenshots/ext-file.webp) |
| **`ext-document` · 零凭据 PDF 分页预览** | **`ext-document` · 本机原生直打防重弹窗** |
| ![ext-document PDF 分页预览](./docs/assets/screenshots/ext-document.webp) | ![ext-document 原生直打弹窗](./docs/assets/screenshots/ext-document-print.webp) |
| **`ext-task-center` · 统一抽屉异步任务页签** | — |
| ![ext-task-center 异步任务抽屉](./docs/assets/screenshots/ext-task-center.webp) | — |

</details>

---

## 0. 对外契约与能力全景速查矩阵

### 0.1 四类原生窗口、核心常驻路由与 7 项扩展视图

| 窗口 / 入口 | Hash 路由 (`path`) | 归属与权限门控 | 核心能力 | 权限清单 (`capabilities/`) | 锚定离线测试 (`test/`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `main`（纯内核） | `/main/home` | 纯内核常驻 | 员工问候、原生快捷动作、Web 书签 CRUD、`focusCards` 扩展聚合卡 | `core-main.json` | `core/shell-smoke.test.tsx` |
| `main`（纯内核） | `/main/clipboard` | 纯内核常驻 | 虚拟列表、中文 FTS5/短词检索、图片缩略图、置顶、隐私暂停与清空确认（零上云） | `core-main.json` | `core/clipboard-history.test.tsx` |
| `main`（纯内核） | `/main/settings` | 纯内核常驻 + `settingsSections` | 常规外观 / 账号与设备 / 安全锁屏 / 全局热键 / 诊断包 + `ext-desktop` 设备与更新 / `ext-notice` 免打扰 | `core-main.json` | `core/pin-security-diagnostics.test.tsx` |
| `main`（未登录） | `/main/*` | 纯内核常驻 + `globalOverlays` | 多环境探活、账密 + OTP + MFA 首绑恢复码 + `ext-desktop` 强更阻断与擦除告知守卫 | `core-main.json` | `core/auth-and-profile.test.tsx` |
| `main`（扩展） | `/main/inbox` | `ext-notice`（`@SaCheckLogin`） | Rust 单点 SSE 收件箱、游标补拉、`111009` 轮询降级、跨午夜专注免打扰与锁屏防窥脱敏 | `ext-notice.json` | `modules/ext-notice.test.tsx` |
| `main`（扩展） | `/main/workflow` | `ext-workflow`（`ext:workflow:{approve,start}`） | 四页签双栏审批速办、最多 20 条快捷批量同意、常用审批语、标准表单与隔离库附件直开 | `ext-workflow.json` | `modules/ext-workflow.test.tsx` |
| `main`（扩展） | `/main/workspace` | `ext-workspace`（`@SaCheckLogin`） | Local-First 便签（Tiptap Markdown + FTS5 + 冲突副本）、Pragmatic DnD 待办看板 + 60s 到期提醒、常用片段与脱敏同事通讯录 | `ext-workspace.json` | `modules/ext-workspace.test.tsx` |
| `main`（扩展） | `/main/file` | `ext-file`（`@SaCheckLogin`） | 我的快传（原生拖拽 500 MB 断点快传、下载/删除、建受控外链）与我的外链（提取码显隐、复制、撤销） | `ext-file.json` | `modules/ext-file.test.tsx` |
| `main`（扩展） | `/main/document` | `ext-document`（`ext:document:{record:query,template:render,govern:execute}`） | 生成记录与 `pdfjs-dist` 零凭据分页预览、零外挂本机原生直打（防重确认 + 前置 `print-audit` 准入）、模板单条套打与快速水印盖章 | `ext-document.json` | `modules/ext-document.test.tsx` |
| `main`（右侧抽屉） | 统一「传输与任务抽屉」 | `ext-file` + `ext-task-center`（零耦合双开/单裁/双裁自适应） | 「文件传输」断点队列（暂停/续传/重建/取消）与「异步任务」6 态筛选、取消、重跑、「下载并定位」与 `dispatchBizUrl` 高亮 | `ext-file.json` · `ext-task-center.json` | `modules/ext-file.test.tsx` · `modules/ext-task-center.test.tsx` |
| `spotlight`（浮窗） | `/spotlight` | 纯内核 + `ext-workspace` 6 源聚合 | 零 Radix 命令面板：原生动作、环境切换、Web 书签、剪贴板与在线 6 源 / 离线 FTS5 检索 | `core-spotlight.json` | `core/tray-spotlight-shortcuts-extensions.test.tsx` |
| `tray-popover`（弹层） | `/tray-popover` | 纯内核 + `ExtensionRuntimeHub` | 在线/离线状态、快捷动作与跨窗实时同步的扩展未读动态 | `core-tray.json` | `modules/all-extensions-integration.test.tsx` |
| `capture-overlay` | `/capture-overlay` | 纯内核 + `ext-file` `captureActions` | 二进制帧直传、选区裁剪、4 工具 Canvas、复制/另存 PNG 与「快传并复制外链」一键 7 天出链 | `core-capture.json` · `ext-file.json` | `core/capture-overlay.test.tsx` |

### 0.2 Rust 原生内核与 7 项扩展模块 Tauri Command 全景

| 能力域 | Rust 模块 (`src-tauri/src/`) | 暴露 Tauri Commands | 对应前端桥接 (`src/bridge/`) | Rust 离线测试模块 |
| :--- | :--- | :--- | :--- | :--- |
| **主壳、偏好与跨窗中心** | `core/{state,brand,device,extension_hub}.rs` | `shell_get_snapshot` · `shell_set_theme` · `shell_set_locale` · `shell_set_close_behavior` · `shell_set_idle_lock_minutes` · `shell_show_main_window` · `device_reset_id` · `ext_hub_get_snapshot` · `ext_hub_set_badge` · `ext_hub_set_tray_feed` | `shell.ts` · `desktop.ts` · `gateway.ts` | `core::state::tests` · `core::device::tests` · `core::extension_hub::tests` |
| **连接配置、网关与隔离库** | `core/{profile,gateway,secrets,vault}.rs` | `profile_list` · `profile_save` · `profile_delete` · `profile_probe` · `profile_switch` · `gateway_request` · `auth_login` · `auth_hydrate_info` · `auth_bootstrap_session` · `auth_update_password` · `auth_logout` · `auth_save_recovery_codes_txt` | `gateway.ts` · `security.ts` | `core::profile::tests` · `core::gateway::tests` · `core::secrets::tests` · `core::vault::tests` |
| **6 位离线 PIN 与诊断包** | `core/{pin_lock,diagnostics}.rs` | `pin_configure` · `pin_disable` · `pin_lock_now` · `pin_unlock` · `pin_forgot_reset` · `diagnostics_export_zip` | `security.ts` | `core::pin_lock::tests` · `core::diagnostics::tests` |
| **本地剪贴板与全局截屏** | `core/{clipboard_guard,clipboard_history,capture}.rs` | `clipboard_write_sensitive` · `clipboard_list` · `clipboard_toggle_pin` · `clipboard_delete_item` · `clipboard_clear_all` · `clipboard_set_paused` · `clipboard_write_item` · `clipboard_read_image_data_url` · `capture_start` · `capture_get_session` · `capture_get_frame_bytes` · `capture_copy_png` · `capture_save_png` · `capture_cancel` · `capture_open_screen_recording_settings` | `clipboard.ts` · `capture.ts` | `core::clipboard_guard::tests` · `core::clipboard_history::tests` · `core::capture::tests` |
| **托盘、热键、书签与抽屉** | `core/{tray,shortcuts}.rs` | `window_focus_main` · `window_toggle_spotlight` · `window_hide_spotlight` · `window_hide_tray_popover` · `window_open_drawer` · `shortcuts_list` · `shortcuts_rebind` · `shortcuts_reset_defaults` · `bookmarks_list` · `bookmarks_save` · `bookmarks_delete` · `app_quit` | `desktop.ts` | `core::shortcuts::tests` |
| **扩展 ① `ext-desktop`** | `modules/ext_desktop.rs`（`EXT:DESKTOP`） | `ext_desktop_get_snapshot` · `ext_desktop_clear_security_notice` · `ext_desktop_set_channel` · `ext_desktop_check_update_policy` · `ext_desktop_heartbeat` · `ext_desktop_flush_pending_wipe_acks` · `ext_desktop_install_update` · `ext_desktop_relaunch_app` | `ext-desktop.ts` | `modules::ext_desktop::tests` |
| **扩展 ② `ext-workspace`** | `modules/ext_workspace.rs`（`EXT:WORKSPACE`） | `ext_workspace_get_state` · `ext_workspace_set_tz_offset` · `ext_workspace_list_notes` · `ext_workspace_save_note` · `ext_workspace_delete_note` · `ext_workspace_list_todos` · `ext_workspace_save_todo` · `ext_workspace_reorder_todos` · `ext_workspace_delete_todo` · `ext_workspace_list_snippets` · `ext_workspace_save_snippet` · `ext_workspace_use_snippet` · `ext_workspace_delete_snippet` · `ext_workspace_search_local` · `ext_workspace_sync_now` | `ext-workspace.ts` | `modules::ext_workspace::tests` |
| **扩展 ③ `ext-notice`** | `modules/ext_notice.rs`（`EXT:NOTICE`） | `ext_notice_get_snapshot` · `ext_notice_start_stream` · `ext_notice_stop_stream` · `ext_notice_sync_now` · `ext_notice_update_cached_preferences` | `ext-notice.ts` | `modules::ext_notice::tests` |
| **扩展 ④ `ext-workflow`** | `modules/ext_workflow.rs`（`EXT:WORKFLOW`） | `ext_workflow_open_attachment` · `ext_workflow_sync_hub` | `ext-workflow.ts` | `modules::ext_workflow::tests` |
| **扩展 ⑤ `ext-file`** | `modules/ext_file.rs`（`EXT:FILE`） | `ext_file_list_upload_tasks` · `ext_file_enqueue_uploads` · `ext_file_pause_upload` · `ext_file_resume_upload` · `ext_file_rebuild_upload` · `ext_file_cancel_upload` · `ext_file_remove_upload_task` · `ext_file_capture_quick_share` · `ext_file_download_personal` | `ext-file.ts` | `modules::ext_file::tests` |
| **扩展 ⑥ `ext-document`** | `modules/ext_document.rs`（`EXT:DOCUMENT`） | `ext_document_list_printers` · `ext_document_fetch_preview_pdf`（二进制 `Response`）· `ext_document_native_print` · `ext_document_open_in_reader` · `ext_document_upload_local_pdf` | `ext-document.ts` | `modules::ext_document::tests` |
| **扩展 ⑦ `ext-task-center`** | `modules/ext_task_center.rs`（`EXT:TASK_CENTER`） | `ext_task_center_download_and_reveal` · `ext_task_center_sync_badge` | `ext-task-center.ts` | `modules::ext_task_center::tests` |

### 0.3 声明式扩展槽位与 7 组对称裁剪围栏

- **10 类零假占位扩展槽位（[`src/app/extension-wiring.ts`](./src/app/extension-wiring.ts)）**：`navItems`、`focusCards`、`spotlightProviders`、`trayFeeds`、`topBarWidgets`（含 `drawerWidgets`）、`drawerTabs`（统一右侧「传输与任务抽屉」宿主槽）、`captureActions`、`settingsSections`（含 `account-inline`）、`lifecycleHooks`、`globalOverlays`，受「编译期 `EXT:<ID>` 围栏 × 运行态 `enabledExtensions` × 可选 `requiredPermissions`（支持 `*:*:*`）」三重门控。
- **5 处围栏载体 + 7 份独立扩展 Capability**：`src/app/extension-wiring.ts`、`src/bridge/index.ts`、`src-tauri/Cargo.toml`、`src-tauri/src/modules/mod.rs`、`src-tauri/src/lib.rs` 以及 `src-tauri/capabilities/ext-{desktop,workspace,notice,workflow,file,document,task-center}.json`，由 `pnpm check:ext-prune` 在系统临时目录副本中真实物理剥离全量 7 扩展与单扩展组合并实跑 `tsc --noEmit` 持续守卫。

---

## 1. 模块定位与对称无环分层

- **差异化定位**：面向企业内部员工（`sys_user`），复用 `/admin/**` + `satoken-admin`（借 `X-Client-Device=DESKTOP` + `X-Device-Id` 隔离桌面独立长会话），不做第三套管理后台 CRUD；纯内核无扩展时收敛为 3 项常驻入口（聚焦 / 剪贴板 / 设置）+ Web 后台直达书签；按需装配全部 7 项官方扩展切片，且任意扩展间零横向导入。
- **四域默认工程标识**：仓库与主二进制名 `ateng-solid-desktop`、Bundle `identifier` `io.github.atengk.solid.desktop`、Rust Library 名 `ateng_solid_desktop_lib`、存储前缀与自定义 URL Scheme 统一为 **`solid-desktop`**（`solid-desktop://`）、Vite 开发端口 **`28003`**。
- **对称无环依赖方向**：
  - 前端：`src/bridge/`（唯一允许导入 `@tauri-apps/*` 原生插件，内建 `React.StrictMode` 安全的 `useTauriEvent` 与浏览器 `28003` 降级探针）➔ `src/core/`（含 `dispatchBizUrl` 统一站内路由器与右侧统一抽屉宿主）➔ `src/modules/ext-<id>/`（7 项零横向耦合切片）➔ `src/app/extension-wiring.ts`。
  - Rust：`src-tauri/src/core/`（含 `ExtensionRuntimeHub`、`vault_ext_migrations` 与二进制/流式/零令牌预签名网关）➔ `src-tauri/src/modules/ext_<id>.rs`（7 项零横向耦合运行时）。

---

## 2. 核心架构、三层隔离存储与零外挂原生直打

1. **层 ① 高敏凭据（OS Keyring + Fail-Closed 纯进程内存降级）**：`keyring` 绑定 `APP_IDENTIFIER`，按 `profileId` 隔离 `satoken-admin`、按 `(profileId, ownerTenantId, userId)` 三维隔离 6 位 PIN PBKDF2-HMAC-SHA256 哈希与 `ext-desktop` 设备防伪凭据 `{ deviceRecordId, deviceSecret }`（`401` 单飞与登出绝不误删）；Linux 缺失 Secret Service 时自动 Fail-Closed 降级纯进程内存态并禁用持久化 PIN。
2. **层 ② 离线隔离库（`Scoped Local Vault` + 命名空间扩展迁移）**：按 `sha256(profileId + "\0" + ownerTenantId + "\0" + userId)[..16]` 物理分目录隔离 `vault.db`（`rusqlite` `bundled` + WAL + `trigram` FTS5 + `vault_ext_migrations`）、`clipboard_blobs/<sha256>.png` 与 `temp/`；`ext-workspace`（4 表 + FTS5）与 `ext-file`（`file_upload_tasks` 仅索引源路径与分片进度）各自内聚迁移，支持断网离线工作态与 `129010` 精准物理粉碎。
3. **层 ③ 非敏偏好存储（`tauri-plugin-store`）**：仅存三态 Cobalt 主题、双语、关闭行为、闲置自动锁屏时长、持久 `X-Device-Id`、多环境连接配置、全局热键偏好与 Web 后台自定义书签。
4. **零外挂跨平台本机原生 PDF 直打（`ext-document`）**：macOS / Linux 薄封装系统内置 CUPS CLI（`lpstat` / `lp` 严格参数数组零 Shell 拼接防注入），Windows 仅在 Windows 目标且归入 `EXT:DOCUMENT` 围栏下引入微软官方 `windows` crate 最小特性集（WinRT `Windows.Data.Pdf.PdfDocument` 光栅化 + Win32 GDI `StartDocW` / `StartPage` / `StretchDIBits` 直送 Spooler），强制先调用 `POST /admin/ext/document/records/{id}/print-audit` 原子校验扣减额度（`124024` / `124021` 硬阻断不出纸），零 Ghostscript / 零 Pdfium。

---

## 3. 安全红线、纯浏览器 28003 降级与双速 CI

- **凭据零入 WebView 与预签名零令牌隔离**：所有 `/admin/**` 与 `/public/**` 业务请求由前端传站内相对路径交由 Rust 单例 `reqwest::Client`（启 `rustls-tls-native-roots` + `system-proxy`）发出；对象存储预签名上传/下载走独立零凭据 `presigned_client` 强制剥离 `satoken-admin` / `Cookie` / `Authorization`；Web 后台外链严禁拼接令牌。
- **隐私、防窥与内存安全**：剪贴板历史纯本地零上云；PIN 锁屏态下系统通知与待办到期提醒强脱敏（绝不暴露标题正文）；全局截屏冻结帧与 `ext-document` 归档预览流均经 `tauri::ipc::Response` 零 Base64 二进制直传；截屏一键快传临时 PNG 完成后立删。
- **纯浏览器 `28003` 走查与双速 CI**：全部 7 项扩展的 HTTP 消费视图在 `http://localhost:28003` 均经 Vite 同源 `/admin` 代理真实可用，原生专属能力友好中文降级；`.githooks/` 与 `.github/workflows/ci.yml`（`ubuntu-22.04`）持续守卫禁用黑名单、零凭据入库、双态临时副本真裁剪、前端四合一与 Rust 静态/单测；`.github/workflows/build-native.yml` 按需触发三端原生打包与三档自动分级签名。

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

# 4. 推送前八步全量离线质量门禁（含自适应扩展临时副本双态真裁剪验证）
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm check:ext-prune
cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

### 4.1 聚合根工作区联动与单仓白标脱壳（`v1.5`）

- **全栈工作区运行时编排（根仓 `scripts/solid.sh`）**：
  - `bash scripts/solid.sh check desktop`：巡检 Node / pnpm / Rust / 端口 `28003` 与 Windows MSVC 链接器状态；
  - `bash scripts/solid.sh start desktop`（默认后台托管纯浏览器 `28003`）或 `bash scripts/solid.sh start desktop --native`（前台运行 `pnpm tauri dev`）；
  - `bash scripts/solid.sh build desktop [--frontend-only|--bundle]`：默认执行八步离线门禁，支持纯前端五步降级或追加原生打包。
- **单仓独立白标脱壳（`scripts/customize.sh`）**：支持独立检出本仓后一步完成四域改名、品牌换色/换标与任意桌面扩展裁剪（允许 `--extensions none` 纯内核常驻态或任意扩展子集；单仓无后端 `javaPackage` 时须显式传入 `--desktop-id`）：

```bash
# 示例：单仓脱壳为自定义品牌并仅保留 ext-file（或 --extensions none 裁回纯内核）
bash scripts/customize.sh \
  --mode full --topology single \
  --slug acme-desk --brand "Acme Desk" \
  --desktop-id com.acme.desk.desktop \
  --desktop-scheme acme-desk \
  --extensions file --primary-color "#0f766e" \
  --dry-run --json
```

> 若脱壳时传入 `--logo <svg/png/webp>`，工具会同步预置 `src-tauri/icons/source-logo.<ext>`，按需执行 `pnpm tauri icon src-tauri/icons/source-logo.<ext>` 刷新跨平台原生多分辨率图标；完整三端编译、三档渐进式签名与真机签收手册见 [`docs/deployment.md`](./docs/deployment.md)。

---

## 5. 许可证与文档导航

- **开源协议**：[Apache License 2.0](./LICENSE)（`Copyright 2026 Ateng (atengk)`）
- **工程与 AI 文档**：[`docs/deployment.md`](./docs/deployment.md) · [`AGENTS.md`](./AGENTS.md) · [`CONTEXT.md`](./CONTEXT.md) · [`llms.txt`](./llms.txt) · [`src/modules/README.md`](./src/modules/README.md) · [`docs/adr/README.md`](./docs/adr/README.md) · [`docs/specs/README.md`](./docs/specs/README.md) · [`CONTRIBUTING.md`](./CONTRIBUTING.md) · [`SECURITY.md`](./SECURITY.md)
