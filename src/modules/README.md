# 桌面端可选扩展切片目录 (`src/modules/`)

本目录承载 7 项与后端可插拔业务域一一对应的桌面端官方扩展切片（`Spec 13D` 全量装配完成，支持任意组合零残留物理裁剪）：

- `ext-desktop/` — 终端信任心跳、`129009`/`129010`/`129011` 防伪远程擦除闭环、历史设备自助擦除与双轨 Ed25519 签名热更新（无公钥/Linux `.deb` 优雅降级安全浏览器下载）
- `ext-workspace/` — Local-First 效率空间（Tiptap 规范 Markdown 便签 + FTS5 + 冲突副本、Pragmatic DnD 待办看板 + Rust 60s 到期提醒、常用文本片段、脱敏同事通讯录）与 `Spotlight` 唯一 6 源防抖聚合检索
- `ext-notice/` — Rust 单点 SSE 实时收件箱、断线游标补拉、`111009`/`403` 自动降级 60s 轮询、跨午夜专注免打扰、紧急穿透与锁屏态通知防窥脱敏
- `ext-workflow/` — 四页签审批速办双栏（待办/已办/抄送/我发起的）、最多 20 条快捷批量同意、个人常用审批语、动态标准表单与隔离库附件系统默认软件直开（受 `ext:workflow:{approve,start}` RBAC 门控）
- `ext-file/` — Rust 500 MB 流式 SHA-256 秒传与 2 文件 × 3 分片断点续传队列（预签名直传零 `satoken-admin`）、截屏标注一键快传并复制 7 天受控外链、个人快传与外链全生命周期管理，挂载右侧统一抽屉「文件传输」页签
- `ext-document/` — 模板单条套打、`pdfjs-dist` 零凭据分页高清预览、轻量文字水印与加盖可用视觉印章治理、零外挂跨平台本机原生直打（CUPS 参数数组防注入 / Windows WinRT `Windows.Data.Pdf` + GDI）与前置 `print-audit` 额度准入（受 `ext:document:{record:query,template:render,govern:execute}` RBAC 门控）
- `ext-task-center/` — 挂载右侧统一抽屉「异步任务」页签，支持 6 态筛选、按需轻量轮询同步跨窗徽标、取消、重跑、`dispatchBizUrl` 定位高亮与 Rust 代理下载产物至 `$DOWNLOAD` 并在文件管理器高亮定位

## 硬架构边界

1. **零横向依赖**：任意 `ext-*` 扩展切片之间严禁相互 `import`，仅可依赖 `src/core/` 与 `src/bridge/`；跨扩展共享统一抽屉与路由分发全部经 Core 宿主槽与 `dispatchBizUrl` 解耦。
2. **三重门控单点装配**：所有扩展必须经由 `src/app/extension-wiring.ts` 与 `src/bridge/index.ts` 对应 `// === EXT:<ID>:START/END ===` 围栏注册，接受「编译期围栏 × 运行态 `enabledExtensions` × 可选 `requiredPermissions`（支持 `*:*:*`）」三重门控。
3. **双态真裁剪守卫**：执行 `pnpm check:ext-prune` 会在系统临时目录副本中真实物理剥离全量 7 项扩展（0 扩展纯内核态）与单扩展留存组合并实跑 `tsc --noEmit`，确保零死引用、零污染工作区。
