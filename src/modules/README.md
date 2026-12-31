# 桌面端可选扩展切片目录 (`src/modules/`)

本目录承载 7 项与后端可插拔业务域一一对应的桌面端官方扩展切片（`Spec 13D` 全量装配完成，支持任意组合零残留物理裁剪）：

- `ext-desktop/` — 终端信任心跳、`129009`/`129010`/`129011` 防伪远程擦除闭环、历史设备自助擦除与双轨 Ed25519 签名热更新（无公钥/Linux `.deb` 优雅降级安全浏览器下载）
- `ext-workspace/` — Local-First 效率空间（Tiptap 规范 Markdown 便签 + FTS5 + 冲突副本、Pragmatic DnD 待办看板 + Rust 60s 到期提醒、常用文本片段、脱敏同事通讯录）与 `Spotlight` 唯一 6 源防抖聚合检索
- `ext-notice/` — Rust 单点 SSE 实时收件箱、断线游标补拉、`111009`/`403` 自动降级 60s 轮询、跨午夜专注免打扰、紧急穿透与锁屏态通知防窥脱敏
- `ext-workflow/` — 四页签审批速办双栏（待办/已办/抄送/我发起的）、最多 20 条快捷批量同意、个人常用审批语、动态标准表单与隔离库附件系统默认软件直开（受 `ext:workflow:{approve,start}` RBAC 门控）
- `ext-file/` — Rust 500 MB 流式 SHA-256 秒传与 2 文件 × 3 分片断点续传队列（预签名直传零 `satoken-admin`）、截屏标注一键快传并复制 7 天受控外链、个人快传与外链全生命周期管理，挂载右侧统一抽屉「文件传输」页签
- `ext-document/` — 模板单条套打、`pdfjs-dist` 零凭据分页高清预览、轻量文字水印与加盖可用视觉印章治理、零外挂跨平台本机原生直打（CUPS 参数数组防注入 / Windows WinRT `Windows.Data.Pdf` + GDI）与前置 `print-audit` 额度准入（受 `ext:document:{record:query,template:render,govern:execute}` RBAC 门控）
- `ext-task-center/` — 挂载右侧统一抽屉「异步任务」页签，支持 6 态筛选、按需轻量轮询同步跨窗徽标、取消、重跑、`dispatchBizUrl` 定位高亮与 Rust 代理下载产物至 `$DOWNLOAD` 并在文件管理器高亮定位

## 扩展模块实拍预览

> 基于 Windows x64 Release 原生包（`ateng-solid-desktop.exe`，`1200×810`）连接全扩展开启态单体后端实拍，图片统一维护于 [`../../docs/assets/screenshots/`](../../docs/assets/screenshots/)。

| 模块 | 界面预览 | 核心验收点 |
| :--- | :---: | :--- |
| **`ext-desktop`**<br/>终端信任与更新 | ![ext-desktop 桌面更新与通道](../../docs/assets/screenshots/ext-desktop.webp) | `stable`/`beta` 通道切换；一档开源未嵌入 Ed25519 公钥自动切换「安全浏览器下载降级模式」 |
| **`ext-workspace`**<br/>待办看板 | ![ext-workspace 待办看板](../../docs/assets/screenshots/ext-workspace.webp) | Local-First 三列待办看板、跨列拖拽排序与 Rust 60s 到期提醒（遵守免打扰与锁屏防窥） |
| **`ext-workspace`**<br/>Markdown 便签 | ![ext-workspace Markdown 便签](../../docs/assets/screenshots/ext-workspace-notes.webp) | Tiptap Markdown 编辑、本地 FTS5 检索与离线/在线双向同步状态指示 |
| **`ext-notice`**<br/>实时收件箱 | ![ext-notice 实时收件箱](../../docs/assets/screenshots/ext-notice.webp) | Rust 单点 SSE 实时连接态、导航红点角标、体裁/状态筛选与双栏正文/业务跳转 |
| **`ext-workflow`**<br/>审批速办 | ![ext-workflow 审批速办](../../docs/assets/screenshots/ext-workflow.webp) | 四页签（待我审批/我已审批/抄送给我/我发起的）、动态表单字段回显与审批进度时间线 |
| **`ext-file`**<br/>快传与外链 | ![ext-file 快传与外链](../../docs/assets/screenshots/ext-file.webp) | 个人 500 MB 断点快传拖拽区、预签名直传说明、`我的外链` 页签与右上传输队列联动 |
| **`ext-document`**<br/>PDF 预览 | ![ext-document PDF 分页预览](../../docs/assets/screenshots/ext-document.webp) | `pdfjs-dist` 零凭据二进制流分页高清预览、缩放控制与归档记录检索 |
| **`ext-document`**<br/>本机原生直打 | ![ext-document 本机原生直打弹窗](../../docs/assets/screenshots/ext-document-print.webp) | Windows 原生 Spooler 打印机枚举、防重打印确认门控（未勾选禁点直打）与纸张/边距参数 |
| **`ext-task-center`**<br/>异步任务抽屉 | ![ext-task-center 异步任务抽屉](../../docs/assets/screenshots/ext-task-center.webp) | 右侧统一「传输与任务抽屉」双页签挂载、6 态筛选、进度条与过期任务重跑动作 |

## 硬架构边界

1. **零横向依赖**：任意 `ext-*` 扩展切片之间严禁相互 `import`，仅可依赖 `src/core/` 与 `src/bridge/`；跨扩展共享统一抽屉与路由分发全部经 Core 宿主槽与 `dispatchBizUrl` 解耦。
2. **三重门控单点装配**：所有扩展必须经由 `src/app/extension-wiring.ts` 与 `src/bridge/index.ts` 对应 `// === EXT:<ID>:START/END ===` 围栏注册，接受「编译期围栏 × 运行态 `enabledExtensions` × 可选 `requiredPermissions`（支持 `*:*:*`）」三重门控。
3. **双态真裁剪守卫**：执行 `pnpm check:ext-prune` 会在系统临时目录副本中真实物理剥离全量 7 项扩展（0 扩展纯内核态）与单扩展留存组合并实跑 `tsc --noEmit`，确保零死引用、零污染工作区。
