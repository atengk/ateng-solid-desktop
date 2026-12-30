# Issue 跟踪器与工单协作规范 (GitHub Issues)

本仓库（`ateng-solid-desktop`）的规划、规格与编码工单统一集中维护于根仓库 **`atengk/ateng-solid`** 的 GitHub Issues，代码归属前缀统一使用 **`[desktop]`**（跨仓联调或根仓治理任务使用 **`[fullstack]`**），标签映射见 [`triage-labels.md`](./triage-labels.md)。

> 在本子仓目录执行 `gh` 工单读写命令时，**必须显式附加 `-R atengk/ateng-solid`**，避免误建或查错目标仓库。

- **创建工单**：`gh issue create -R atengk/ateng-solid --title "[desktop] <标题>" --label "ready-for-agent" -F <body-file>`（长文本强制经临时文件 `-F <file>` 传入，禁止污染工作区）
- **查看与认领**：`gh issue view <n> -R atengk/ateng-solid`、`gh issue edit <n> -R atengk/ateng-solid --add-assignee "@me"`
- **评论与关单**：先通过 `-F <file>` 评论交付说明，再在获得授权后执行 `gh issue close <n> -R atengk/ateng-solid`
- **Git 两级授权**：未收到明确“提交/commit”或“推送/push”指令前改动留工作区；暂存逐路径指定（严禁 `.` / `-A` / `-u`）
