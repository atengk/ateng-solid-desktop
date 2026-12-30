# ADR-0002: 零耦合跨窗扩展运行时、双轨更新擦除闭环与零外挂本机原生直打架构

- **状态**：`Accepted`
- **日期**：`2026-12-30`
- **作者**：`Ateng`

---

## 1. 背景与决策概要

在完成纯内核常驻底盘（[`ADR-0001`](./0001-rust-managed-gateway-scoped-vault-and-multi-window-runtime.md)）后，`ateng-solid-desktop` 须一次装配 7 项相互独立、允许任意组合物理裁剪的官方桌面扩展（`desktop`、`workspace`、`notice`、`workflow`、`file`、`document`、`task-center`）。装配过程中存在三项难以逆转、直接决定多窗口一致性、安全合规与跨平台交付形态的仓内架构权衡。

我们锁定以下三项仓内不变量：

1. **零耦合跨窗扩展运行时与命名空间隔离库迁移**：
   - 在 Rust `tauri::State` 建立统一 `ExtensionRuntimeHub` 维护按扩展索引的角标计数与托盘摘要，变更经 `solid://ext-badges-changed` 广播至所有存活窗口（主窗导航轨、顶栏抽屉按钮、托盘贴靠弹层与系统托盘提示），解决多 WebView 独立 JS 堆无法实时共享计数的问题；
   - `Scoped Local Vault` 引入按扩展分命名空间的迁移表 `vault_ext_migrations(ext_id, version, name, applied_at)`，各 Rust 扩展模块的 SQLite 建表完全内聚于自身模块内，核心库不反向依赖任何扩展 Schema；
   - 前端 `extension-wiring` 升级为「编译期 `EXT:<ID>` 围栏 × 运行期 `enabledExtensions` × 可选 `requiredPermissions`」三重门控，并由 Core 壳层提供统一右侧「传输与任务抽屉」宿主槽（`ExtensionDrawerTabSlot`），在 `ext-file` 与 `ext-task-center` 零横向导入的前提下实现界面合并与单裁/双裁自适应显隐；Rust 侧同步在 `src-tauri/src/lib.rs` 落地对称围栏、按 `src-tauri/capabilities/ext-<id>.json` 拆分权限，并由临时副本实剪脚本持续守护。
2. **双轨桌面更新与三维隔离防伪远程擦除闭环**：
   - 将更新策略感知（Rust 托管网关调用匿名 `/policy` 与心跳轻量策略，覆盖未登录冷启动、多环境 `ConnectionProfile` 切换与 `FORCE` 强更阻断）与安装执行解耦：内置 `tauri-plugin-updater` 仅在嵌入有效非占位 Ed25519 公钥且当前分发格式支持自更新时，运行期动态绑定激活连接配置与通道执行验签更新并重启；无公钥开源包或 Linux `.deb` 自动降级为经安全校验的浏览器下载链接，杜绝更新死胡同；
   - 设备防伪凭据在 Keyring 中按 `(profileId, ownerTenantId, userId)` 三维隔离存储 `{ deviceRecordId, deviceSecret }`，并在 `401` 单飞钩子中完整透传三元组，消除共享工位机多账号串擦风险；触发 `129010` 擦除时精准物理粉碎对应隔离库与该账号敏感凭据，并保留待补发 `wipe-ack` 队列确保弱网下仍可闭环审计回执（同时保留本机 `X-Device-Id` 兼容管理员恢复信任）。
3. **零外挂本机 PDF 原生直打与前置打印额度准入**：
   - 通过统一 `NativePrinterBackend` 抽象按平台分派：macOS / Linux 薄封装系统内置 CUPS CLI（`lpstat` / `lp`，严格使用参数数组调用严禁 Shell 拼接与命令注入），Windows 仅在 Windows 目标依赖下引入微软官方 `windows` crate 最小特性集，经 WinRT `Windows.Data.Pdf.PdfDocument` 光栅化与 Win32 GDI `StartDocW` / `StartPage` / `StretchDIBits` 直送打印机 Spooler，兼顾零外部 Ghostscript 安装要求与零 Pdfium 动态库体积税；
   - 本机直打采用「先调用 `POST /admin/ext/document/records/{id}/print-audit` 校验并原子扣减打印额度、通过后再投递 OS 打印队列」的前置准入时序，杜绝先出纸后断网或并发超限绕过模板 `maxPrintCount` 硬上限。

---

## 2. 备选方案与权衡

| 备选方案 | 放弃原因 |
| :--- | :--- |
| **将扩展 SQLite 表直接硬编码进 `core/vault.rs`，或由前端多窗口各自轮询刷新角标** | 硬编码表结构会导致脱壳物理裁剪单个扩展后遗留死表或编译耦合；多窗口各自轮询制造冗余请求且托盘弹层与主窗计数易漂移 |
| **在 `tauri.conf.json` 写死单一更新端点，或沿用单维 `profileId` 存储设备防伪密钥** | 静态端点无法适配多套企业环境 `ConnectionProfile` 与 `stable`/`beta` 通道切换；单维 `profileId` 存储会在共享工位机切换同事账号时覆盖前序账号防伪凭据导致误擦或失联 |
| **随包捆绑 `pdfium-render` 动态库，或引入依赖 Ghostscript 的第三方打印 Crate** | 捆绑 Pdfium 带来三端 5~8 MB 安装包体积税与上游预编译库同步维护负担；要求企业员工终端预装 Ghostscript 在真实 B 端交付中不可接受 |
| **先投递 OS 打印机出纸、成功后再回调 `print-audit` 上报计数** | 断网、进程崩溃或并发点击会在出纸后跳过服务端 `maxPrintCount` 硬上限校验，破坏单据防重与限次打印合规边界 |

---

## 3. 下游影响

- 所有扩展的 Rust 插件注册、初始化钩子、Tauri Command、Cargo 依赖与 Capability 必须严密落入对称 `EXT:<ID>` 围栏与独立 `capabilities/ext-<id>.json`，并经 `pnpm check:ext-prune` 临时副本实剪校验通过；
- `ext-document` 打印版式毫米-磅/DPI 换算、CUPS 参数数组构造与前置准入状态机抽离为平台无关纯 Rust 模块纳入 Linux 快车道 CI 必跑单测，Windows WinRT + GDI 与 macOS 原生编译链接通过按需触发原生构建工作流验真；
- `ext-notice` Rust 单点 SSE 长连接、专注免打扰（含跨午夜时段）与锁屏通知脱敏、`ext-workspace` 本地 SQLite + FTS5 同步引擎以及 `ext-file` Rust 500 MB 三模断点续传引擎均统一复用本架构边界落地。
