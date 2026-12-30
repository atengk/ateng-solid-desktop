# ateng-solid-desktop

**ateng-solid** 全端开源生态的官方 B 端跨平台企业员工桌面效率工作台（**Tauri v2 Rust 原生壳 + React 19**；Windows x64 + macOS Apple Silicon / Intel 双一等公民，Linux 源码兼容与 CI 可构建；显式豁免 `ateng-ui` 与 `yalc` 门禁，零生产 Docker 镜像）。

> 依赖版本真源见 [`package.json`](./package.json) 与 [`src-tauri/Cargo.toml`](./src-tauri/Cargo.toml)；领域词汇表见 [`CONTEXT.md`](./CONTEXT.md)；子仓架构决策见 [`docs/adr/`](./docs/adr/README.md)。

---

## 1. 核心定位与架构边界

- **差异化定位**：面向内部员工（`sys_user`），复用 `/admin/**` + `satoken-admin`（借 `X-Client-Device=DESKTOP` + `X-Device-Id` 隔离桌面独立长会话），不做第三套管理后台 CRUD，聚焦系统托盘、全局 `Spotlight` 命令面板、本地零上云剪贴板历史、全局截屏标注、离线 6 位 PIN 锁屏与零耦合企业扩展切片。
- **对称无环分层**：
  - 前端：`src/bridge/`（唯一 IPC / HTTP / 事件封装 + 纯浏览器 `28003` 降级探针）➔ `src/core/`（品牌单源、Cobalt 双态令牌、`@base-ui/react` 原语、主题与静态双语、最小主窗壳）➔ `src/modules/ext-<id>/`（零横向依赖扩展切片）➔ `src/app/extension-wiring.ts`（8 类声明槽位与 `EXT:*` 围栏）。
  - Rust：`src-tauri/src/core/` ➔ `src-tauri/src/modules/`；Capability 按「窗口 × 扩展」拆分为 `src-tauri/capabilities/core-*.json` 与 `ext-*.json`。
- **四域默认工程标识**：仓库与二进制名 `ateng-solid-desktop`、Bundle `identifier` `io.github.atengk.solid.desktop`、Rust Library 名 `ateng_solid_desktop_lib`、存储前缀与自定义 URL Scheme 统一为 **`solid-desktop`**（`solid-desktop://`）、开发端口 **`28003`**。

---

## 2. 本地开发与常用命令

> **前置环境**：Node.js 22+、pnpm 11+、Rust stable（Windows 本地编译/运行 Tauri 原生窗口另需安装 Visual Studio C++ Build Tools 提供 `link.exe`；无 Rust/MSVC 环境仍可启动纯浏览器 Vite `28003` 预览与前端全量静态检查）。

```bash
# 1. 安装前端依赖并激活本地 Git Hooks
pnpm install
git config core.hooksPath .githooks

# 2. 纯浏览器前端预览（http://localhost:28003，自动代理 /admin -> http://127.0.0.1:28100）
pnpm dev

# 3. 拉起 Tauri 原生桌面开发窗口
pnpm tauri dev

# 4. 推送前离线质量门禁
pnpm typecheck
pnpm lint
pnpm test
pnpm build
node scripts/check-ext-prune.mjs
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

---

## 3. 工程目录导航

```text
ateng-solid-desktop/
├── .github/workflows/           # 双速 CI：ci.yml (Linux 快速门禁) + build-native.yml (三端打包与三档签名)
├── .githooks/                   # commit-msg / pre-commit / pre-push 对称守卫
├── docs/                        # adr/ (子仓 ADR)、agents/ (根仓单向同步规约)、specs/
├── scripts/                     # commit.sh、release.sh (Node 22+ 三源同步)、check-ext-prune.mjs
├── src/
│   ├── app/                     # App 入口、HashRouter、extension-wiring.ts (8 类零假占位槽位)
│   ├── bridge/                  # 唯一 IPC / 事件 Hook (useTauriEvent) / 运行时探针与浏览器降级
│   ├── core/                    # brand、theme、i18n、state、ui (@base-ui/react)、shell、views
│   ├── modules/                 # 7 项零横向依赖扩展切片目录 (Spec 13D 按需装配)
│   └── styles/                  # tokens.css (--solid-desktop-*) 与 Tailwind v4 入口
├── src-tauri/
│   ├── capabilities/            # core-{main,spotlight,tray,capture}.json + 未来 ext-<id>.json
│   ├── icons/                   # 跨平台应用图标集
│   ├── src/core/                # Rust 品牌单源、状态真源广播、窗口壳命令与离线单测
│   └── src/modules/             # 预留扩展 Rust 模块挂点
└── test/                        # Vitest + happy-dom + @tauri-apps/api/mocks 离线测试
```

---

## 4. 许可证与文档入口

- **开源协议**：[Apache License 2.0](./LICENSE)（`Copyright 2026 Ateng (atengk)`）
- **AI 与工程文档**：[`AGENTS.md`](./AGENTS.md) · [`CONTEXT.md`](./CONTEXT.md) · [`llms.txt`](./llms.txt) · [`CONTRIBUTING.md`](./CONTRIBUTING.md) · [`SECURITY.md`](./SECURITY.md)
