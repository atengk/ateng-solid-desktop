# 贡献指南 (Contributing Guide)

感谢你参与 `ateng-solid-desktop` 跨平台企业员工桌面效率工作台（Tauri v2 + React 19）的研发与贡献！

---

## 1. 分支与开发模型

本仓库统一遵循 **`main`（稳定发布只读）+ `dev`（活跃开发）双分支** 模型：

1. 激活本地 Git Hooks（含 `commit-msg`、`pre-commit` 与 `pre-push`）并基于 `dev` 拉取分支：
   ```bash
   git config core.hooksPath .githooks
   git checkout dev
   git pull origin dev
   git checkout -b feat/your-feature-name
   ```
2. 开发前请阅读 [`AGENTS.md`](./AGENTS.md)、[`CONTEXT.md`](./CONTEXT.md) 与 [`docs/agents/contracts.md`](./docs/agents/contracts.md)；
3. 推送前执行离线质量门禁：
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
4. 向本仓库 `dev` 分支发起 **Pull Request**。

---

## 2. Commit 提交规范

统一遵循 Conventional Commits：`<type>(<scope>): <清晰中文描述>`（推荐 `scope`：`init`、`shell`、`bridge`、`auth`、`vault`、`clipboard`、`capture`、`spotlight`、`tray`、`settings`、`ext`、`ci`、`docs`）。

```bash
git add <file-path>
bash scripts/commit.sh -t feat -s shell -m "落地最小原生主窗壳与主题双语基线" -y
```

---

## 3. Pull Request 与安全红线

- 严禁引入 `@atengk/*`、`radix-ui`、`tauri-plugin-sql`、`tauri-plugin-stronghold`、`printers`、`tauri-plugin-printer`、`tauri-driver`、`@wdio/tauri-service`、`tauri-plugin-wdio-webdriver`；
- 严禁提交 `.env.local`、`src-tauri/tauri.local.conf.json`、`*.key`、`*.pem`、`*.p12`、`*.pfx` 等私有配置或签名凭据；
- 严禁在业务组件中绕过 `src/bridge/` 直接导入 `@tauri-apps/api` 或原生插件 `invoke`/`listen`；
- 严禁向 WebView JS 内存暴露明文 `satoken-admin` 令牌；
- PR 标题须符合 Conventional Commits，推荐 **Squash and merge** 合入 `dev`。

---

## 4. 发版流程

仅允许在干净同步的 `main` 分支通过 `bash scripts/release.sh` 发起发版（自动同步 `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 三源版本号，不向容器镜像仓库发版）。
