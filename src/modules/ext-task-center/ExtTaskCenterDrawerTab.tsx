import {
  AlertCircle,
  Ban,
  CheckCircle2,
  Clock,
  FolderOpen,
  ListChecks,
  Loader2,
  RefreshCw,
  RotateCcw,
  XCircle,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  normalizeDesktopApiError,
  openSafeExternalUrl,
  type AsyncTaskStatus,
  type TaskDetailVO,
  type TaskItemVO,
} from '@/bridge';
import { useExtTaskCenterStore } from './ext-task-center-store';

/**
 * 挂载于 Core 统一右侧「传输与任务抽屉」的 `ext-task-center` 「异步任务」页签。
 *
 * 核心能力：
 * 1. 完整呈现异步任务 6 态（`PENDING` / `RUNNING` / `SUCCESS` / `PARTIAL_SUCCESS` / `FAILED` / `CANCELLED`）、
 *    实时进度条、阶段说明、成功/失败条数统计与失败原因；
 * 2. 支持状态筛选、进行中任务取消、失败/终态可重跑任务一键重跑、已完成产物「下载并定位」（落盘 `$DOWNLOAD` 并在文件管理器高亮）；
 * 3. 响应 `dispatchBizUrl('/ext/task-center?taskId=...')` 传入的 `focusId`，自动拉取并高亮定位指定任务。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface ExtTaskCenterDrawerTabProps {
  focusId?: string | null;
}

const STATUS_FILTER_OPTIONS = [
  { value: 'ALL', label: '全部' },
  { value: 'RUNNING', label: '执行中' },
  { value: 'PENDING', label: '排队中' },
  { value: 'SUCCESS', label: '成功' },
  { value: 'PARTIAL_SUCCESS', label: '部分成功' },
  { value: 'FAILED', label: '失败' },
  { value: 'CANCELLED', label: '已取消' },
] as const;

function formatArtifactSize(bytes?: number | null): string {
  const safe = typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe === 0) return '';
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}

function getTaskStatusMeta(status: AsyncTaskStatus, fallbackLabel?: string | null): {
  label: string;
  badgeClass: string;
  barClass: string;
} {
  switch (status) {
    case 'PENDING':
      return {
        label: fallbackLabel || '排队中',
        badgeClass: 'bg-subtle text-ink-secondary',
        barClass: 'bg-ink-tertiary',
      };
    case 'RUNNING':
      return {
        label: fallbackLabel || '执行中',
        badgeClass: 'bg-brand-soft text-brand',
        barClass: 'bg-brand',
      };
    case 'SUCCESS':
      return {
        label: fallbackLabel || '已完成',
        badgeClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
        barClass: 'bg-emerald-500',
      };
    case 'PARTIAL_SUCCESS':
      return {
        label: fallbackLabel || '部分成功',
        badgeClass: 'bg-warning-soft text-warning',
        barClass: 'bg-warning',
      };
    case 'FAILED':
      return {
        label: fallbackLabel || '执行失败',
        badgeClass: 'bg-danger-soft text-danger',
        barClass: 'bg-danger',
      };
    case 'CANCELLED':
      return {
        label: fallbackLabel || '已取消',
        badgeClass: 'bg-subtle text-ink-secondary',
        barClass: 'bg-ink-tertiary',
      };
    default:
      return {
        label: fallbackLabel || status,
        badgeClass: 'bg-subtle text-ink-secondary',
        barClass: 'bg-brand',
      };
  }
}

function renderStatusIcon(status: AsyncTaskStatus) {
  if (status === 'RUNNING') {
    return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-brand" aria-hidden="true" />;
  }
  if (status === 'PENDING') {
    return <Clock className="h-3.5 w-3.5 shrink-0 text-ink-secondary" aria-hidden="true" />;
  }
  if (status === 'SUCCESS') {
    return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" aria-hidden="true" />;
  }
  if (status === 'PARTIAL_SUCCESS') {
    return <AlertCircle className="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />;
  }
  if (status === 'FAILED') {
    return <XCircle className="h-3.5 w-3.5 shrink-0 text-danger" aria-hidden="true" />;
  }
  return <Ban className="h-3.5 w-3.5 shrink-0 text-ink-secondary" aria-hidden="true" />;
}

export function ExtTaskCenterDrawerTab({ focusId }: ExtTaskCenterDrawerTabProps) {
  const tasks = useExtTaskCenterStore((s) => s.tasks);
  const total = useExtTaskCenterStore((s) => s.total);
  const currentPage = useExtTaskCenterStore((s) => s.currentPage);
  const pages = useExtTaskCenterStore((s) => s.pages);
  const statusFilter = useExtTaskCenterStore((s) => s.statusFilter);
  const focusedDetail = useExtTaskCenterStore((s) => s.focusedDetail);
  const loading = useExtTaskCenterStore((s) => s.loading);
  const setStatusFilter = useExtTaskCenterStore((s) => s.setStatusFilter);
  const loadPage = useExtTaskCenterStore((s) => s.loadPage);
  const loadFocusedTask = useExtTaskCenterStore((s) => s.loadFocusedTask);
  const clearFocusedTask = useExtTaskCenterStore((s) => s.clearFocusedTask);
  const cancelTask = useExtTaskCenterStore((s) => s.cancelTask);
  const rerunTask = useExtTaskCenterStore((s) => s.rerunTask);
  const downloadArtifact = useExtTaskCenterStore((s) => s.downloadArtifact);

  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  useEffect(() => {
    void loadPage(1, statusFilter).catch((err) => {
      toast.error(normalizeDesktopApiError(err).msg);
    });
  }, [statusFilter, loadPage]);

  useEffect(() => {
    if (!focusId) {
      clearFocusedTask();
      return;
    }
    void loadFocusedTask(focusId);
  }, [focusId, loadFocusedTask, clearFocusedTask]);

  // 合并置顶聚焦任务（若深链/通知定位的任务不在当前分页中则置顶展示）
  const displayItems: Array<TaskItemVO | TaskDetailVO> = (() => {
    if (!focusId || !focusedDetail || focusedDetail.id !== focusId) {
      return tasks;
    }
    const existsInPage = tasks.some((t) => t.id === focusedDetail.id);
    if (existsInPage) {
      return tasks.map((t) => (t.id === focusedDetail.id ? focusedDetail : t));
    }
    return [focusedDetail, ...tasks];
  })();

  const handleCancel = async (task: TaskItemVO) => {
    setBusyTaskId(task.id);
    try {
      await cancelTask(task.id);
      toast.info(`已取消异步任务：${task.title}`);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleRerun = async (task: TaskItemVO) => {
    setBusyTaskId(task.id);
    try {
      const created = await rerunTask(task.id);
      toast.success(created.message || `已重新提交异步任务（#${created.taskId}）`);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleDownloadAndReveal = async (task: TaskItemVO) => {
    setBusyTaskId(task.id);
    try {
      const result = await downloadArtifact(task);
      if (result.browserDownloadUrl) {
        await openSafeExternalUrl(result.browserDownloadUrl);
        toast.success(`已触发浏览器下载产物：${result.filename}`);
      } else {
        toast.success(`已下载至系统下载目录并高亮定位：${result.filename}`, {
          description: result.localPath ?? undefined,
        });
      }
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setBusyTaskId(null);
    }
  };

  return (
    <div data-testid="ext-task-center-drawer-tab" className="flex flex-col gap-3">
      {/* 状态筛选胶囊与刷新 */}
      <div className="flex items-start justify-between gap-2">
        <div
          role="group"
          aria-label="异步任务状态筛选"
          className="flex flex-wrap items-center gap-1"
        >
          {STATUS_FILTER_OPTIONS.map((opt) => {
            const active = statusFilter === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                data-testid={`ext-task-filter-${opt.value}`}
                onClick={() => setStatusFilter(opt.value)}
                className={`cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors ${
                  active
                    ? 'bg-brand text-brand-ink'
                    : 'border border-border bg-canvas text-ink-secondary hover:bg-subtle hover:text-ink'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          data-testid="ext-task-center-refresh-btn"
          disabled={loading}
          aria-label="刷新异步任务列表"
          onClick={() => {
            void loadPage(currentPage).catch((err) => {
              toast.error(normalizeDesktopApiError(err).msg);
            });
          }}
          className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
        </button>
      </div>

      {displayItems.length === 0 ? (
        <div
          data-testid="ext-task-center-empty"
          className="flex flex-col items-center justify-center gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-dashed border-border bg-canvas/60 px-4 py-10 text-center"
        >
          <ListChecks className="h-7 w-7 text-ink-tertiary" aria-hidden="true" />
          <p className="text-xs font-medium text-ink">
            {loading ? '正在加载异步任务…' : '暂无匹配的异步导入导出任务'}
          </p>
          <p className="text-[11px] text-ink-secondary">
            在管理后台或工作台触发的 Excel 导出、批量导入与对账任务会自动汇总至此
          </p>
        </div>
      ) : (
        <div data-testid="ext-task-center-list" className="flex flex-col gap-2.5">
          {displayItems.map((task) => {
            const meta = getTaskStatusMeta(task.status, task.statusLabel);
            const focused = Boolean(focusId && focusId === task.id);
            const busy = busyTaskId === task.id;
            const detail = 'resultSummary' in task ? task : null;
            const canDownloadNow = task.canDownload && task.hasArtifact && !task.artifactCleaned;
            const sizeText = formatArtifactSize(task.artifactFileSize);

            return (
              <article
                key={task.id}
                data-testid={`ext-task-item-${task.id}`}
                data-focused={focused ? 'true' : 'false'}
                className={`rounded-[var(--solid-desktop-radius-lg)] border p-3 transition-colors ${
                  focused
                    ? 'border-brand bg-brand-soft/35 ring-1 ring-brand/50'
                    : 'border-border bg-canvas'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      {renderStatusIcon(task.status)}
                      <p className="truncate text-xs font-semibold text-ink" title={task.title}>
                        {task.title}
                      </p>
                    </div>
                    <p className="mt-0.5 text-[11px] text-ink-secondary">
                      {task.taskTypeLabel || task.taskType}
                      {task.taskCode ? ` · ${task.taskCode}` : ''}
                    </p>
                  </div>

                  <span
                    data-testid={`ext-task-status-${task.id}`}
                    className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${meta.badgeClass}`}
                  >
                    {meta.label}
                  </span>
                </div>

                {/* 进度条 */}
                <div className="mt-2.5 flex items-center gap-2">
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-subtle">
                    <div
                      className={`h-full rounded-full transition-all ${meta.barClass}`}
                      style={{ width: `${task.progress}%` }}
                    />
                  </div>
                  <span className="w-9 text-right font-mono text-[10px] text-ink-secondary tabular-nums">
                    {task.progress}%
                  </span>
                </div>

                {/* 阶段说明与条数统计 */}
                {task.stageMessage || task.totalCount != null ? (
                  <p className="mt-1.5 text-[11px] text-ink-secondary tabular-nums">
                    {task.stageMessage ? <span>{task.stageMessage}</span> : null}
                    {task.totalCount != null ? (
                      <span>
                        {task.stageMessage ? ' · ' : ''}
                        处理 {task.processedCount ?? 0}/{task.totalCount}
                        {task.successCount != null ? `（成功 ${task.successCount}` : ''}
                        {task.failCount != null && task.failCount > 0
                          ? `，失败 ${task.failCount}）`
                          : task.successCount != null
                            ? '）'
                            : ''}
                      </span>
                    ) : null}
                  </p>
                ) : null}

                {detail?.resultSummary ? (
                  <p
                    data-testid={`ext-task-summary-${task.id}`}
                    className="mt-1.5 rounded bg-surface px-2 py-1 text-[11px] text-ink-regular"
                  >
                    {detail.resultSummary}
                  </p>
                ) : null}

                {task.errorMessage ? (
                  <p
                    data-testid={`ext-task-error-${task.id}`}
                    className="mt-1.5 rounded bg-danger-soft/70 px-2 py-1 text-[11px] leading-snug text-danger"
                  >
                    {task.errorMessage}
                  </p>
                ) : null}

                {task.artifactCleaned ? (
                  <p className="mt-1.5 text-[11px] text-ink-tertiary">
                    任务产物已过期清理，如需再次获取请重跑或重新导出
                  </p>
                ) : task.artifactFilename ? (
                  <p className="mt-1.5 truncate text-[11px] text-ink-secondary">
                    产物：{task.artifactFilename}
                    {sizeText ? `（${sizeText}）` : ''}
                  </p>
                ) : null}

                {/* 动作按钮条 */}
                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[10px] text-ink-tertiary tabular-nums">
                    {task.finishedAt || task.createTime || ''}
                  </span>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {task.canCancel ? (
                      <button
                        type="button"
                        disabled={busy}
                        data-testid={`ext-task-cancel-${task.id}`}
                        onClick={() => void handleCancel(task)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-surface px-2 py-1 text-[11px] font-medium text-danger hover:bg-danger-soft disabled:opacity-50"
                      >
                        <Ban className="h-3 w-3" aria-hidden="true" />
                        <span>取消</span>
                      </button>
                    ) : null}

                    {task.canRerun ? (
                      <button
                        type="button"
                        disabled={busy}
                        data-testid={`ext-task-rerun-${task.id}`}
                        onClick={() => void handleRerun(task)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink hover:bg-subtle disabled:opacity-50"
                      >
                        <RotateCcw className="h-3 w-3" aria-hidden="true" />
                        <span>重跑</span>
                      </button>
                    ) : null}

                    {canDownloadNow ? (
                      <button
                        type="button"
                        disabled={busy}
                        data-testid={`ext-task-download-${task.id}`}
                        onClick={() => void handleDownloadAndReveal(task)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded bg-brand px-2.5 py-1 text-[11px] font-medium text-brand-ink hover:opacity-90 disabled:opacity-50"
                      >
                        <FolderOpen className="h-3 w-3" aria-hidden="true" />
                        <span>下载并定位</span>
                      </button>
                    ) : null}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {pages > 1 ? (
        <div className="flex items-center justify-between pt-1 text-[11px] text-ink-secondary">
          <span className="tabular-nums">共 {total} 条任务</span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={currentPage <= 1 || loading}
              onClick={() => void loadPage(currentPage - 1)}
              className="cursor-pointer rounded border border-border bg-canvas px-2 py-0.5 hover:bg-subtle disabled:opacity-40"
            >
              上一页
            </button>
            <span className="tabular-nums">
              {currentPage}/{pages}
            </span>
            <button
              type="button"
              disabled={currentPage >= pages || loading}
              onClick={() => void loadPage(currentPage + 1)}
              className="cursor-pointer rounded border border-border bg-canvas px-2 py-0.5 hover:bg-subtle disabled:opacity-40"
            >
              下一页
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
