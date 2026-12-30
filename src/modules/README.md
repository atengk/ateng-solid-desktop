# 桌面端可选扩展切片目录 (`src/modules/`)

本目录承载 7 项与后端可插拔业务域一一对应的桌面端官方扩展切片（Spec 13D 起逐步落位）：

- `ext-desktop/` — 桌面治理感知（心跳/远程锁定/擦除/定向公告/在线更新）
- `ext-workspace/` — 我的工作台与待办
- `ext-notice/` — 消息与通知中心
- `ext-workflow/` — 我的流程与快捷审批
- `ext-file/` — 个人文件与截屏快传
- `ext-document/` — 文档查看与文档下载
- `ext-task-center/` — 任务与导出中心

## 硬架构边界

1. **零横向依赖**：任意 `ext-*` 扩展切片之间严禁相互 `import`，仅可依赖 `src/core/` 与 `src/bridge/`。
2. **单点装配**：所有扩展必须经由 `src/app/extension-wiring.ts` 对应 `// === EXT:<ID>:START/END ===` 围栏注册，接受「编译期围栏」与「运行态 `enabledExtensions`」双重门控。
3. **纯内核自洽**：删除本目录下全部 `ext-*` 切片及围栏块后，纯内核仍可通过全量编译、单测并正常运行。
