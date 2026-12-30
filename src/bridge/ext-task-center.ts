import { invoke } from '@tauri-apps/api/core';
import { gatewayRequest } from './gateway';
import { isTauriRuntime } from './runtime';
import { normalizeDesktopApiError } from './types';

/**
 * `ext-task-center` 桌面异步导入导出任务跟踪、取消/重跑、产物安全下载定位与跨窗徽标同步桥接层。
 *
 * 严格约束：
 * - 与 `ext-file`、`ext-notice` 等其他扩展零横向耦合；
 * - Tauri 原生壳下「下载并定位」由 Rust 托管网关现签短链并落盘至 `$DOWNLOAD` 后调 `reveal_item_in_dir`，
 *   严禁向 WebView 暴露 `satoken-admin`；
 * - 纯浏览器 28003 预览态下所有查询、筛选、详情、取消、重跑均直连 Vite `/admin` 代理真实可用，
 *   产物下载优雅返回现签短链供浏览器触发下载。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export type AsyncTaskStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'SUCCESS'
  | 'PARTIAL_SUCCESS'
  | 'FAILED'
  | 'CANCELLED'
  | string;

/** 个人异步任务项（与后端 `TaskItemVO` 1:1 对齐） */
export interface TaskItemVO {
  id: string;
  taskCode?: string | null;
  taskType: string;
  taskTypeLabel?: string | null;
  bizModule?: string | null;
  title: string;
  status: AsyncTaskStatus;
  statusLabel?: string | null;
  progress: number;
  stageMessage?: string | null;
  totalCount?: number | null;
  processedCount?: number | null;
  successCount?: number | null;
  failCount?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  hasArtifact: boolean;
  artifactCleaned: boolean;
  artifactFilename?: string | null;
  artifactFileSize?: number | null;
  artifactExpireTime?: string | null;
  canCancel: boolean;
  canDownload: boolean;
  canRerun: boolean;
  createTime?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
}

/** 异步任务详情（与后端 `TaskDetailVO` 1:1 对齐） */
export interface TaskDetailVO extends TaskItemVO {
  resultSummary?: string | null;
  traceId?: string | null;
}

/** 最近任务概览（与后端 `TaskRecentOverviewVO` 1:1 对齐） */
export interface TaskRecentOverviewVO {
  runningCount: number;
  items: TaskItemVO[];
}

/** 重跑返回结果（与后端 `TaskCreateVO` 1:1 对齐） */
export interface TaskCreateVO {
  taskId: string;
  taskCode?: string | null;
  status: AsyncTaskStatus;
  message?: string | null;
}

/** 产物现签下载短链（与后端 `TaskDownloadUrlVO` 1:1 对齐） */
export interface TaskDownloadUrlVO {
  taskId: string;
  url: string;
  filename?: string | null;
  fileSize?: number | null;
  expireAt?: string | null;
}

/** Rust 侧下载至 `$DOWNLOAD` 并在文件管理器中定位结果 */
export interface TaskArtifactDownloadResult {
  taskId: string;
  filename: string;
  localPath?: string | null;
  byteSize: number;
  revealedInDir: boolean;
  browserDownloadUrl?: string | null;
}

export interface TaskPageResult<T> {
  records: T[];
  total: number;
  size: number;
  current: number;
  pages: number;
}

export interface MyTaskPageQuery {
  current?: number;
  size?: number;
  status?: string;
  taskType?: string;
  keyword?: string;
}

const TASK_CENTER_MY_BASE = '/admin/ext/task-center/my/tasks';

function normalizeTaskItem(raw: TaskItemVO): TaskItemVO {
  return {
    ...raw,
    id: String(raw.id ?? ''),
    progress: Math.max(0, Math.min(100, Number(raw.progress ?? 0))),
    hasArtifact: Boolean(raw.hasArtifact),
    artifactCleaned: Boolean(raw.artifactCleaned),
    canCancel: Boolean(raw.canCancel),
    canDownload: Boolean(raw.canDownload),
    canRerun: Boolean(raw.canRerun),
    artifactFileSize: raw.artifactFileSize != null ? Number(raw.artifactFileSize) : null,
  };
}

export async function getMyRecentTasks(limit = 20): Promise<TaskRecentOverviewVO> {
  const safeLimit = Math.max(1, Math.min(50, Math.round(limit)));
  const raw = await gatewayRequest<Partial<TaskRecentOverviewVO>>(
    'GET',
    `${TASK_CENTER_MY_BASE}/recent?limit=${safeLimit}`,
  );
  return {
    runningCount: Number(raw?.runningCount ?? 0),
    items: Array.isArray(raw?.items) ? raw.items.map(normalizeTaskItem) : [],
  };
}

export async function pageMyAsyncTasks(
  query: MyTaskPageQuery = {},
): Promise<TaskPageResult<TaskItemVO>> {
  const current = query.current ?? 1;
  const size = query.size ?? 20;
  const params = new URLSearchParams({
    current: String(current),
    size: String(size),
  });
  if (query.status?.trim() && query.status !== 'ALL') {
    params.set('status', query.status.trim());
  }
  if (query.taskType?.trim()) {
    params.set('taskType', query.taskType.trim());
  }
  if (query.keyword?.trim()) {
    params.set('keyword', query.keyword.trim());
  }

  const raw = await gatewayRequest<Partial<TaskPageResult<TaskItemVO>>>(
    'GET',
    `${TASK_CENTER_MY_BASE}/page?${params.toString()}`,
  );
  const records = Array.isArray(raw?.records) ? raw.records.map(normalizeTaskItem) : [];
  return {
    records,
    total: Number(raw?.total ?? records.length),
    size: Number(raw?.size ?? size),
    current: Number(raw?.current ?? current),
    pages: Math.max(1, Number(raw?.pages ?? 1)),
  };
}

export async function getMyAsyncTaskDetail(taskId: string): Promise<TaskDetailVO> {
  const raw = await gatewayRequest<TaskDetailVO>(
    'GET',
    `${TASK_CENTER_MY_BASE}/${encodeURIComponent(taskId.trim())}`,
  );
  return {
    ...normalizeTaskItem(raw),
    resultSummary: raw.resultSummary ?? null,
    traceId: raw.traceId ?? null,
  };
}

export async function cancelMyAsyncTask(taskId: string): Promise<void> {
  await gatewayRequest<void>(
    'POST',
    `${TASK_CENTER_MY_BASE}/${encodeURIComponent(taskId.trim())}/cancel`,
  );
}

export async function rerunMyAsyncTask(taskId: string): Promise<TaskCreateVO> {
  const raw = await gatewayRequest<TaskCreateVO>(
    'POST',
    `${TASK_CENTER_MY_BASE}/${encodeURIComponent(taskId.trim())}/rerun`,
  );
  return {
    ...raw,
    taskId: String(raw.taskId ?? ''),
  };
}

export async function getMyAsyncTaskDownloadUrl(taskId: string): Promise<TaskDownloadUrlVO> {
  const raw = await gatewayRequest<TaskDownloadUrlVO>(
    'GET',
    `${TASK_CENTER_MY_BASE}/${encodeURIComponent(taskId.trim())}/download-url`,
  );
  return {
    ...raw,
    taskId: String(raw.taskId ?? taskId),
    fileSize: raw.fileSize != null ? Number(raw.fileSize) : null,
  };
}

/**
 * 下载已完成异步任务产物至系统 `$DOWNLOAD` 目录并在资源管理器 / Finder 中高亮定位。
 * 纯浏览器 28003 预览态优雅回退为获取现签短链供浏览器安全下载。
 */
export async function downloadAndRevealTaskArtifact(
  taskId: string,
  filename?: string | null,
): Promise<TaskArtifactDownloadResult> {
  if (!isTauriRuntime()) {
    const meta = await getMyAsyncTaskDownloadUrl(taskId);
    return {
      taskId: meta.taskId,
      filename: meta.filename || filename || `task-${taskId}-artifact.bin`,
      localPath: null,
      byteSize: Number(meta.fileSize ?? 0),
      revealedInDir: false,
      browserDownloadUrl: meta.url,
    };
  }
  try {
    return await invoke<TaskArtifactDownloadResult>('ext_task_center_download_and_reveal', {
      taskId: taskId.trim(),
      filename: filename?.trim() || null,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/**
 * 同步当前进行中异步任务计数至 Rust `ExtensionRuntimeHub`（键 `task-center`），自动驱动顶栏总徽标与抽屉 Tab 角标。
 */
export async function syncTaskCenterBadge(runningCount: number): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    await invoke<void>('ext_task_center_sync_badge', {
      runningCount: Math.max(0, Math.floor(runningCount)),
    });
  } catch {
    // 静默容忍 Hub 同步非致命异常
  }
}
