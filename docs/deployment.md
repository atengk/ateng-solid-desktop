# ateng-solid-desktop 三端构建、签名发布与真机签收手册

本手册面向将 `ateng-solid-desktop`（Tauri v2 Rust 原生壳 + React 19 企业员工桌面效率工作台）推进到三端原生编译、三档渐进式签名发布、签名热更新分发与真机人工签收的研发与发布人员。所有版本与依赖真源均以 [`../package.json`](../package.json) 与 [`../src-tauri/Cargo.toml`](../src-tauri/Cargo.toml) 为准；本仓严守零明文凭据红线，文中示例值均使用大写语义占位符。

---

## 1. 三端本地构建前置环境

| 目标平台 | 前置依赖与说明 |
| :--- | :--- |
| **公共工具链** | Node.js `>= 22.0.0`、pnpm `>= 11.0.0`、Rust stable（`rustup` 安装并包含 `rustfmt` 与 `clippy`）；依赖版本详见 [`../package.json`](../package.json) 与 [`../src-tauri/Cargo.toml`](../src-tauri/Cargo.toml) |
| **Windows（x64 一等公民）** | 1. **Visual Studio C++ Build Tools**（勾选 **使用 C++ 的桌面开发 / Desktop development with C++**，确保提供 MSVC `link.exe` 链接器与 Windows SDK）；<br>2. **WebView2 Runtime**（Windows 11 默认内置，Windows 10 按需安装 Evergreen Runtime）；<br>3. 若宿主机未安装 MSVC，仍可执行 `pnpm dev`（纯浏览器 `28003` 预览）与前端五步门禁（或在根工作区运行 `bash scripts/solid.sh build desktop --frontend-only`） |
| **macOS（Apple Silicon + Intel 双一等公民）** | 1. Xcode Command Line Tools（`xcode-select --install`）；<br>2. 按需添加交叉目标：`rustup target add aarch64-apple-darwin x86_64-apple-darwin`；<br>3. 真机验证全局截屏时需在「系统设置 -> 隐私与安全性 -> 屏幕录制」授权本应用 |
| **Linux（Ubuntu 22.04+ 源码兼容与 CI 构建）** | 安装 WebKit2GTK 4.1、系统托盘、`xcap`（X11/PipeWire/Wayland）与 OpenSSL 开发库（与 [`.github/workflows/build-native.yml`](../.github/workflows/build-native.yml) 1:1 对齐，见下方命令） |

### 1.1 Linux（Ubuntu 22.04+ / Debian）系统库安装命令

```bash
sudo apt-get update
sudo apt-get install -y \
  pkg-config \
  libclang-dev \
  libxcb1-dev \
  libxrandr-dev \
  libdbus-1-dev \
  libpipewire-0.3-dev \
  libwayland-dev \
  libwebkit2gtk-4.1-dev \
  libappindicator3-dev \
  librsvg2-dev \
  patchelf \
  libssl-dev \
  libgtk-3-dev \
  xdg-utils
```

---

## 2. 本地未跟踪配置文件与零密钥入库红线

以下本地覆写与签名凭据文件均已被 [`.gitignore`](../.gitignore) 忽略且受 [`.githooks/pre-commit`](../.githooks/pre-commit) / [`.githooks/pre-push`](../.githooks/pre-push) 钩子硬拦截，**严禁提交至 Git 仓库**：

| 文件路径 / 模式 | 用途 | 获取 / 维护方式 |
| :--- | :--- | :--- |
| `.env.local` | 本地 Vite 代理目标（`VITE_PROXY_TARGET`）、默认后端基址与标题覆写 | `cp .env.example .env.local` 后按本机环境填写 |
| `src-tauri/tauri.local.conf.json` | 本地临时 Tauri 打包覆写（如本机签名证书标识、测试公钥） | 按需手工创建，通过 `pnpm tauri build --config src-tauri/tauri.local.conf.json` 合并加载 |
| `*.key`、`*.pem`、`*.p12`、`*.pfx` | Tauri Updater Ed25519 私钥、Apple / Windows 代码签名证书与私钥 | 仅存放于仓库目录之外的受保护路径或 GitHub Actions Secrets |

### 2.1 `.env.local` 常用覆写模板

```ini
VITE_PROXY_TARGET=http://127.0.0.1:28100
VITE_DEFAULT_API_BASE_URL=https://YOUR_API_DOMAIN
VITE_DEFAULT_WEB_ADMIN_URL=https://YOUR_WEB_ADMIN_DOMAIN
VITE_APP_TITLE=YOUR_DESKTOP_PRODUCT_NAME
```

- 生产打包若留空 `VITE_DEFAULT_API_BASE_URL`，首次启动将自动进入多环境「连接配置」引导卡，不会静默连向开发端口。
- 无桌面密钥环服务的 Linux 开发机测试时，可临时通过环境变量 `SOLID_DESKTOP_DEV_MEMORY_KEYRING=1`（仅 Debug 构型生效）启用纯进程内存密钥环桩，退出后自动清空。

---

## 3. 本地八步离线门禁与原生打包命令

```bash
# 1. 安装前端依赖并激活本地 Git Hooks
pnpm install
git config core.hooksPath .githooks

# 2. 推送前八步全量离线门禁（前端五步 + Rust 三步）
pnpm typecheck && pnpm lint && pnpm test && pnpm build && pnpm check:ext-prune
cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml

# 3. 本地原生安装包构建（按当前宿主系统生成 NSIS / DMG / DEB / AppImage）
pnpm tauri build
```

- 从聚合根工作区可直接调用统一编排入口：
  - `bash scripts/solid.sh check desktop`：巡检 Node / pnpm / Rust / 端口 `28003` 与 Windows MSVC 链接器状态；
  - `bash scripts/solid.sh start desktop`（默认后台托管纯浏览器 `28003`）或 `bash scripts/solid.sh start desktop --native`（前台拉起 `pnpm tauri dev`）；
  - `bash scripts/solid.sh build desktop`（八步门禁）、`--frontend-only`（仅前五步）或 `--bundle`（八步门禁后执行 `pnpm tauri build`）。

---

## 4. 三档渐进式签名发布与自动更新凭据矩阵

本仓 [`.github/workflows/build-native.yml`](../.github/workflows/build-native.yml) 按已配置的 GitHub Secrets 自动识别三档签名级别（矩阵覆盖 `windows-x64` NSIS、`macos-aarch64`、`macos-x86_64` 与 `linux-x64`），支持从纯开源无证书零成本平滑演进至企业级全签名分发：

| 签名档位 | 所需凭据 | 产出物与运行态行为 |
| :--- | :--- | :--- |
| **一档：纯开源无证书构建（`unsigned`）** | 零额外 Secrets | 正常产出三端未签名安装包（`.exe` / `.dmg` / `.deb` / `.AppImage`）；客户端检测到更新公钥为空时自动平滑降级为安全浏览器下载，零报错阻断 |
| **二档：免费 Ed25519 自签热更新（`updater-signed`）** | 配置 `TAURI_SIGNING_PRIVATE_KEY`（及可选口令）与对应 Ed25519 公钥 | 产出携带 `.sig` 签名的安装包与更新制品；Windows NSIS、macOS `.app.tar.gz` 与 Linux AppImage 在应用内完成真实 Ed25519 验签下载并自重启（Linux `.deb` 按平台边界降级为浏览器下载） |
| **三档：企业级全量 OS 代码签名与公证（`production-signed`）** | 在二档基础上补齐 Apple Developer ID + 公证凭据及/或 Windows 代码签名证书 | 消除 macOS Gatekeeper 与 Windows SmartScreen 未知发布者拦截弹窗，满足企业大规模静默分发要求 |

### 4.1 生成 Ed25519 热更新密钥对与公钥双源读取机制

```bash
# 在仓库目录之外生成 Ed25519 签名密钥对（严禁将私钥保存进仓库目录）
pnpm tauri signer generate -w /path/outside/repo/tauri-updater.key
```

- **私钥去向**：将私钥内容配置为仓库 Secret `TAURI_SIGNING_PRIVATE_KEY`（如有口令同步配置 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`）。
- **公钥双源优先级（[`../src-tauri/src/modules/ext_desktop.rs`](../src-tauri/src/modules/ext_desktop.rs)）**：
  1. **优先读取** [`../src-tauri/tauri.conf.json`](../src-tauri/tauri.conf.json) 中已加载的 `plugins.updater.pubkey`（支持通过脚手架脱壳 `--desktop-updater-pubkey` 直接写入，或在本地覆写文件注入）；
  2. 若 `tauri.conf.json` 中公钥为空，自动**回退读取**编译期环境变量 `SOLID_DESKTOP_UPDATER_PUBKEY`（由 CI Secrets 自动透传）；
  3. 两处均为空时优雅降级为安全浏览器打开下载页。
- **动态更新端点（零静态硬编码）**：本仓不在 `tauri.conf.json` 中固化单一静态更新地址；运行期由 `ext_desktop` 根据当前激活连接配置（Connection Profile）的后端基址动态拼接 `GET /public/ext/desktop/updates/{channel}/{target}/{arch}/{currentVersion}` 与 `/policy`。

### 4.2 GitHub Actions Secrets 完整对照表

以下密钥键名与 [`.github/workflows/build-native.yml`](../.github/workflows/build-native.yml) 保持 1:1 严格对齐：

| 分组 | Secret 键名 | 生效阶段 | 说明 |
| :--- | :--- | :--- | :--- |
| **热更新签名（二档起）** | `TAURI_SIGNING_PRIVATE_KEY` | Release Tag + CI Verification | Tauri Updater Ed25519 私钥文本（或 Base64） |
| **热更新签名（可选）** | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Release Tag + CI Verification | 私钥保护口令（生成无口令私钥时可留空） |
| **热更新公钥（兜底源）** | `SOLID_DESKTOP_UPDATER_PUBKEY` | Release Tag + CI Verification | Ed25519 公钥（`.key.pub` Base64）；仅当 `tauri.conf.json` 未内嵌公钥时生效 |
| **macOS 签名与公证（三档）** | `APPLE_CERTIFICATE`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_SIGNING_IDENTITY` | Release Tag (`v*`) | Developer ID Application 证书（Base64 `.p12`）、导入口令与签名标识 |
| **macOS 公证凭据（三档）** | `APPLE_ID`、`APPLE_PASSWORD`、`APPLE_TEAM_ID` | Release Tag (`v*`) | Apple ID、App 专用密码（App-Specific Password）与团队 Team ID |
| **Windows 代码签名（三档）** | `WINDOWS_CERTIFICATE`、`WINDOWS_CERTIFICATE_PASSWORD` | Release Tag (`v*`) | OV/EV `.pfx` 证书（Base64）与导出密码（使用 Azure Trusted Signing 时按官方文档替换签名配置） |

### 4.3 发版触发与后台版本登记

1. 在 `main` 主干分支执行 `bash scripts/release.sh <semver>` 同步更新 `package.json`、`src-tauri/Cargo.toml` 与 `src-tauri/tauri.conf.json` 三处版本号，生成变更日志并推送 `v*` 标签触发 `Build Native Installers` 流水线。
2. 构建完成后，在 GitHub Draft Release 获取三端安装包 HTTPS 下载地址及 `.sig` 签名文本，前往管理端「桌面版本发布（`/ext/desktop/releases`）」登记对应平台记录并切换发布态，客户端即按 `UP_TO_DATE` / `OPTIONAL` / `FORCE` 策略响应更新。

---

## 5. 多分辨率原生图标刷新指引

为保持脚手架脱壳引擎纯 Node 22 零位图缩放依赖红线，本仓通过 Tauri 官方 CLI 刷新跨平台原生图标资产（`.ico` / `.icns` / 多尺寸 PNG）：

- 若通过脚手架白标脱壳传入 `--logo <svg/png/webp>`，脱壳引擎已自动将应用内图标拷贝至 `src/assets/brand/logo.<ext>`（切换 `markMode: 'custom'`），并在 `src-tauri/icons/source-logo.<ext>` 预置原生图标源图。
- 在业务仓执行以下命令即可一键重生全部平台原生图标（建议使用 `1024x1024` 透明底 PNG 或矢量 SVG）：

```bash
pnpm tauri icon src-tauri/icons/source-logo.png
```

---

## 6. 真机、三档签名与原生体验人工签收清单（非阻塞人工验收）

自动化离线门禁与全栈协议 E2E 回归闭环后，依赖真实图形桌面、开发者签名证书与物理外设的项目按以下清单人工签收（不阻塞工程代码合并与工单关闭）：

- [ ] **三档渐进式签名打包与自动更新自重启**：验证一档（纯开源无证书构建降级浏览器下载）、二档（配置 `TAURI_SIGNING_PRIVATE_KEY` + 公钥产出带 `.sig` 签名包并完成真实 Ed25519 验签下载与自重启）及三档（macOS Developer ID + Notarization 公证、Windows Azure Trusted Signing / OV-EV 签名零系统拦截弹窗）。
- [ ] **Windows & macOS 安装卸载、托盘与多屏高 DPI**：验证 Windows NSIS `.exe`、macOS `.dmg`（Apple Silicon + Intel）与 Linux `.AppImage`/`.deb` 安装卸载；核验主窗关闭收至托盘、42px 无边框标题栏与 macOS Overlay 真交通灯、多屏不同缩放比下主窗位置恢复防白闪与 `Spotlight`/`tray-popover` 锚点定位。
- [ ] **系统级全局热键、截屏标注与 macOS 权限引导**：验证默认全局热键（`Alt/Option+Space`、`+Shift+A`、`+Shift+V`）与自定义重绑冲突提示；验证 Windows `wgc` 高 DPI 截屏与 macOS「屏幕录制」权限引导跳转及标注复制/另存/一键快传出链。
- [ ] **本机原生 PDF 直打与真实出纸核验**：在真实本机打印机（或系统虚拟 PDF 打印机）上验证 macOS/Linux CUPS `lpstat`/`lp` 与 Windows WinRT `Windows.Data.Pdf` + GDI 零外挂出纸、纸张/方向/份数预设生效及 `maxPrintCount` 硬上限防超打。
- [ ] **钥匙串持久化、离线 PIN 锁屏防窥与远程擦除实机复核**：验证重启后 OS Keyring 自动恢复会话与 6 位 PIN 离线解锁、锁屏态系统通知标题正文脱敏、以及管理员在 Web 后台触发远程擦除后客户端自动销毁离线隔离库并退回登录页。

---

## 7. 相关入口

- 工程全景与八步离线门禁：[`../README.md`](../README.md)
- 开发规范与生态红线：[`../AGENTS.md`](../AGENTS.md)
- AI 检索索引：[`../llms.txt`](../llms.txt)
- 领域术语表：[`../CONTEXT.md`](../CONTEXT.md)
- 扩展切片目录说明：[`../src/modules/README.md`](../src/modules/README.md)
