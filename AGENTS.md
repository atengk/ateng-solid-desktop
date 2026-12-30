# ateng-solid-desktop 跨平台桌面效率工作台工程规范 (AGENTS.md)

`ateng-solid-desktop` 是 `ateng-solid` 生态下基于 **Tauri v2（Rust 原生壳）+ React 19** 构建的官方 B 端企业员工桌面效率工作台独立子仓（Windows x64 + macOS Apple Silicon / Intel 双一等公民，Linux 源码兼容与 CI 可构建；开发端口 `28003`）。依赖版本真源见根目录 [`package.json`](./package.json) 与 [`src-tauri/Cargo.toml`](./src-tauri/Cargo.toml)。

---

## 1. 生态隔离、底座豁免与无环分层硬红线

- **前端底座门禁显式豁免**：依据根仓 `ADR-0015`，本仓永久不引入 `ateng-ui`（`@atengk/*`），显式豁免前端 `ateng-ui` 试金石与 `yalc` 门禁，严禁与其他前端子仓抽取私有共享源码包。
- **渲染栈与原语唯一锁定**：采用 React 19 + Vite 8 + React Compiler + `typescript ~6.0.3` + Tailwind CSS v4（独立变量前缀 `--solid-desktop-*`）+ `shadcn/ui` v4（**唯一锁定 `@base-ui/react`，严禁混用 `radix-ui`**）。
- **禁用包黑名单（全分支由 `.githooks` 与 CI 守卫）**：严禁引入 `@atengk/*`、`radix-ui`、`tauri-plugin-sql`、`tauri-plugin-stronghold`、`printers`、`tauri-plugin-printer`、`tauri-driver`、`@wdio/tauri-service`、`tauri-plugin-wdio-webdriver`。
- **Rust 托管网关与凭据零入 WebView**：所有 `/admin/**` 与 `/public/**` 业务请求均由前端传站内相对路径交由 Rust 单例 `reqwest::Client` 发出；**严禁任何 Command 向 WebView JS 内存返回明文 `satoken-admin`**，严禁在 Tauri Capability 放开通配 `http(s)://**` URL 作用域。
- **前后端对称无环分层**：
  - 前端：`src/bridge/`（唯一 IPC / HTTP / 事件适配层，内置防 `React.StrictMode` 双挂载泄漏的 `useTauriEvent` Hook；ESLint `no-restricted-imports` 严禁业务层裸调 `@tauri-apps/api` 或插件）➔ `src/core/` ➔ `src/modules/ext-<id>/`（7 项扩展零横向耦合）➔ `src/app/extension-wiring.ts`；
  - Rust：`src-tauri/src/core/` ➔ `src-tauri/src/modules/`；Tauri Capabilities 按「窗口 × 扩展」拆分为 `capabilities/core-*.json` 与 `capabilities/ext-<id>.json`。
- **10 类零假占位扩展槽位与 `EXT:*` 双态真裁剪围栏**：所有扩展挂载统一收口于 `src/app/extension-wiring.ts`、`src/bridge/index.ts` 及 Rust 侧 `EXT:<ID>` 对称围栏，叠加运行态 `enabledExtensions` 与可选 `requiredPermissions`（支持 `*:*:*`）三重门控，并由 `pnpm check:ext-prune` 临时副本物理实剪守护；未开启扩展时零假占位页，导航轨干净收敛为 3 项常驻入口（聚焦 / 剪贴板历史 / 设置）。
- **WebView 兼容性策略（Browser Support）**：本仓运行于系统原生 Evergreen WebView（Windows Edge WebView2 / macOS WKWebView / Linux WebKit2GTK 4.1），优先采用 Baseline Widely Available 现代 Web 能力（`color-scheme`、`light-dark()`、`scrollbar-color` 等），对 Newly Available 特性保留 `<= 20` 行零依赖 CSS/JS 渐进回退。

---

## 2. 安全、多窗口与零凭据底线

- **四域无冲突默认工程坐标**：仓库与二进制名 `ateng-solid-desktop`、Bundle `identifier` `io.github.atengk.solid.desktop`、Rust Library 名 `ateng_solid_desktop_lib`、存储前缀与自定义 URL Scheme 统一锁定 **`solid-desktop`**。
- **单实例锁首位注册**：`tauri-plugin-single-instance`（含 `deep-link` feature）必须作为 Rust `tauri::Builder` 首个 `.plugin(...)` 注册。
- **四类窗口与 Rust 单一状态真源**：单前端 Bundle 多入口 Hash 路由驱动 `main`（`visible: false` 恢复几何防白闪）、`spotlight`（预热 Hide/Show）、`tray-popover`（预热 Hide/Show）与 `capture-overlay`（按需建毁）；跨窗口共享状态统一以 Rust `tauri::State` 为唯一真源，经 `solid://state-changed` 广播同步。
- **零明文凭据**：严禁提交 `.env.local`、`.env.*.local`、`src-tauri/tauri.local.conf.json`、`*.key`、`*.pem`、`*.p12`、`*.pfx`；`main`/`release/*`/`v*` 分支严禁 `Cargo.toml` 残留 `path = "../"` 本地路径依赖。
- **双分支与提交**：`main` 只读发布、`dev` 日常开发；未获明确指令不提交或推送，暂存显式指定路径（禁 `git add .`/`-A`），遵循 Conventional Commits（`bash scripts/commit.sh`）。

---

## 3. 离线门禁与双速 CI

- **推送前全量离线门禁**：
  ```bash
  pnpm typecheck
  pnpm lint
  pnpm test
  pnpm build
  node scripts/check-ext-prune.mjs
  cargo fmt --manifest-path src-tauri/Cargo.toml --check
  cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
  cargo test --manifest-path src-tauri/Cargo.toml
  ```
- **双速 CI**：`.github/workflows/ci.yml`（每次 Push / PR，`ubuntu-22.04` 1× 成本跑前端四合一、围栏校验、禁用依赖与 Rust 静态/单测）；`.github/workflows/build-native.yml`（仅 `main` / `v*` / PR 改 `src-tauri/**` / 手动触发三端打包与三档自动分级签名）。

---

## 4. 按需必读文档

| 触发场景 | 文档路径 |
| :--- | :--- |
| 核对 `/admin/**`、多设备请求头、错误码与雪花 `string` 契约 | [`docs/agents/contracts.md`](./docs/agents/contracts.md) |
| 拆分模块、编写注释或做 Code Review | [`docs/agents/coding-standards.md`](./docs/agents/coding-standards.md) |
| 完成后沉淀 `README.md` / Specs / `CONTEXT.md` / `llms.txt` | [`docs/agents/documentation-specification.md`](./docs/agents/documentation-specification.md) |
| 索引、领域词典与子仓架构决策 | [`llms.txt`](./llms.txt) · [`CONTEXT.md`](./CONTEXT.md) · [`docs/adr/README.md`](./docs/adr/README.md) · [`docs/specs/README.md`](./docs/specs/README.md) |

## Agent skills

- **Issue tracker**: GitHub Issues（统一收口 `-R atengk/ateng-solid`，`[desktop]` 前缀）— [`docs/agents/issue-tracker.md`](./docs/agents/issue-tracker.md)
- **Triage labels**: [`docs/agents/triage-labels.md`](./docs/agents/triage-labels.md)
- **Domain docs**: 单上下文（根 `CONTEXT.md` + `docs/adr/`）— [`docs/agents/domain.md`](./docs/agents/domain.md)
