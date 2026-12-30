import {
  AlertTriangle,
  CheckCircle2,
  FolderUp,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Trash2,
  UploadCloud,
  XCircle,
  Zap,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import {
  formatFileSize,
  isTauriRuntime,
  normalizeDesktopApiError,
  pickLocalFilesForUpload,
  type FileUploadTaskRecord,
} from '@/bridge';
import { useShellStore } from '@/core/state/shell-store';
import { isActiveUploadStatus, useExtFileStore } from './ext-file-store';

/**
 * 挂载于 Core 统一右侧「传输与任务抽屉」的 `ext-file` 「文件传输」页签。
 * 展示 500 MB 断点快传任务进度、秒传标志、重启续传状态，支持暂停、续传、源文件变更一键重建、取消与清理。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface ExtFileTransferDrawerTabProps {
  focusId?: string | null;
}

function getUploadStatusMeta(task: FileUploadTaskRecord): {
  label: string;
  badgeClass: string;
} {
  if (task.status === 'COMPLETED' && task.instantUploaded) {
    return {
      label: '秒传完成',
      badgeClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
    };
  }
  switch (task.status) {
    case 'QUEUED':
      return { label: '排队中', badgeClass: 'bg-subtle text-ink-secondary' };
    case 'HASHING':
      return { label: '校验 SHA-256', badgeClass: 'bg-brand-soft text-brand' };
    case 'UPLOADING':
      return { label: '上传中', badgeClass: 'bg-brand-soft text-brand' };
    case 'PAUSED':
      return {
        label: '已暂停（可续传）',
        badgeClass: 'bg-warning-soft text-warning',
      };
    case 'COMPLETED':
      return {
        label: '已完成',
        badgeClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
      };
    case 'NEEDS_REBUILD':
      return {
        label: '需重建上传',
        badgeClass: 'bg-danger-soft text-danger',
      };
    case 'FAILED':
      return { label: '上传失败', badgeClass: 'bg-danger-soft text-danger' };
    case 'CANCELLED':
      return { label: '已取消', badgeClass: 'bg-subtle text-ink-secondary' };
    default:
      return { label: task.status, badgeClass: 'bg-subtle text-ink-secondary' };
  }
}

function getUploadModeLabel(mode?: string | null, instant?: boolean): string {
  if (instant || mode === 'INSTANT') return '受控秒传';
  if (mode === 'PRESIGNED_MULTIPART') return '预签名分片直传';
  if (mode === 'PRESIGNED_SINGLE') return '预签名直传';
  if (mode === 'SERVER_PROXY') return '服务端分片代理';
  return '待初始化';
}

export function ExtFileTransferDrawerTab({ focusId }: ExtFileTransferDrawerTabProps) {
  const navigate = useNavigate();
  const closeDrawer = useShellStore((s) => s.closeDrawer);
  const uploadTasks = useExtFileStore((s) => s.uploadTasks);
  const loadingTasks = useExtFileStore((s) => s.loadingTasks);
  const loadUploadTasks = useExtFileStore((s) => s.loadUploadTasks);
  const enqueuePaths = useExtFileStore((s) => s.enqueuePaths);
  const pauseTask = useExtFileStore((s) => s.pauseTask);
  const resumeTask = useExtFileStore((s) => s.resumeTask);
  const rebuildTask = useExtFileStore((s) => s.rebuildTask);
  const cancelTask = useExtFileStore((s) => s.cancelTask);
  const removeTask = useExtFileStore((s) => s.removeTask);

  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const tauriMode = isTauriRuntime();

  useEffect(() => {
    void loadUploadTasks();
  }, [loadUploadTasks]);

  const handlePickAndUpload = async () => {
    if (!tauriMode) {
      toast.info('当前为纯浏览器预览模式，500 MB 本地断点快传需在 Tauri 原生客户端中使用。');
      return;
    }
    try {
      const paths = await pickLocalFilesForUpload();
      if (paths.length === 0) return;
      const created = await enqueuePaths(paths);
      if (created.length > 0) {
        toast.success(`已入队 ${created.length} 个文件至断点快传队列`);
      }
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const runTaskAction = async (taskId: string, action: () => Promise<void>) => {
    setBusyTaskId(taskId);
    try {
      await action();
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setBusyTaskId(null);
    }
  };

  return (
    <div data-testid="ext-file-drawer-tab" className="flex flex-col gap-3">
      {/* 顶部操作栏 */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="ext-file-drawer-pick-btn"
            onClick={() => void handlePickAndUpload()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--solid-desktop-radius-md)] bg-brand px-2.5 py-1.5 text-xs font-medium text-brand-ink transition-opacity hover:opacity-90"
          >
            <UploadCloud className="h-3.5 w-3.5" aria-hidden="true" />
            <span>选择文件快传</span>
          </button>
          <button
            type="button"
            data-testid="ext-file-drawer-refresh-btn"
            disabled={loadingTasks}
            onClick={() => void loadUploadTasks()}
            aria-label="刷新文件传输队列"
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas text-ink-secondary transition-colors hover:bg-subtle hover:text-ink disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loadingTasks ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
          </button>
        </div>

        <button
          type="button"
          data-testid="ext-file-drawer-open-workbench"
          onClick={() => {
            closeDrawer();
            void navigate('/main/file');
          }}
          className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-brand hover:underline"
        >
          <FolderUp className="h-3.5 w-3.5" aria-hidden="true" />
          <span>快传与外链</span>
        </button>
      </div>

      {!tauriMode ? (
        <div
          data-testid="ext-file-drawer-browser-hint"
          className="rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 py-2 text-[11px] leading-relaxed text-ink-secondary"
        >
          纯浏览器 28003 预览态不接管本机文件系统路径；完整 500 MB 流式 SHA-256 秒传与断网续传队列在 Tauri 原生桌面壳内自动激活。
        </div>
      ) : null}

      {uploadTasks.length === 0 ? (
        <div
          data-testid="ext-file-drawer-empty"
          className="flex flex-col items-center justify-center gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-dashed border-border bg-canvas/60 px-4 py-10 text-center"
        >
          <UploadCloud className="h-7 w-7 text-ink-tertiary" aria-hidden="true" />
          <p className="text-xs font-medium text-ink">暂无本地文件传输任务</p>
          <p className="text-[11px] text-ink-secondary">
            最大支持 500 MB 单文件流式校验、2 文件 × 3 分片并发与重启断点续传
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2.5" data-testid="ext-file-drawer-list">
          {uploadTasks.map((task) => {
            const statusMeta = getUploadStatusMeta(task);
            const active = isActiveUploadStatus(task.status);
            const canResume = task.status === 'PAUSED' || task.status === 'FAILED';
            const needsRebuild = task.status === 'NEEDS_REBUILD';
            const canRemove = !active;
            const focused = Boolean(focusId && focusId === task.taskId);
            const busy = busyTaskId === task.taskId;

            return (
              <article
                key={task.taskId}
                data-testid={`ext-file-upload-item-${task.taskId}`}
                className={`rounded-[var(--solid-desktop-radius-lg)] border p-3 transition-colors ${
                  focused
                    ? 'border-brand bg-brand-soft/30 ring-1 ring-brand/40'
                    : 'border-border bg-canvas'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      {task.instantUploaded ? (
                        <Zap className="h-3.5 w-3.5 shrink-0 text-emerald-600" aria-hidden="true" />
                      ) : task.status === 'COMPLETED' ? (
                        <CheckCircle2
                          className="h-3.5 w-3.5 shrink-0 text-emerald-600"
                          aria-hidden="true"
                        />
                      ) : needsRebuild ? (
                        <AlertTriangle
                          className="h-3.5 w-3.5 shrink-0 text-danger"
                          aria-hidden="true"
                        />
                      ) : null}
                      <p className="truncate text-xs font-semibold text-ink" title={task.fileName}>
                        {task.fileName}
                      </p>
                    </div>
                    <p className="mt-0.5 text-[11px] text-ink-secondary tabular-nums">
                      {formatFileSize(task.fileSize)} ·{' '}
                      {getUploadModeLabel(task.uploadMode, task.instantUploaded)} ·{' '}
                      {task.uploadedParts.length}/{task.totalParts} 分片
                    </p>
                  </div>

                  <span
                    data-testid={`ext-file-upload-status-${task.taskId}`}
                    className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${statusMeta.badgeClass}`}
                  >
                    {statusMeta.label}
                  </span>
                </div>

                {/* 进度条 */}
                <div className="mt-2.5 flex items-center gap-2">
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-subtle">
                    <div
                      className={`h-full rounded-full transition-all ${
                        task.status === 'FAILED' || needsRebuild
                          ? 'bg-danger'
                          : task.status === 'COMPLETED'
                            ? 'bg-emerald-500'
                            : 'bg-brand'
                      }`}
                      style={{ width: `${Math.max(0, Math.min(100, task.progressPercent))}%` }}
                    />
                  </div>
                  <span className="w-9 text-right font-mono text-[10px] text-ink-secondary tabular-nums">
                    {task.progressPercent}%
                  </span>
                </div>

                {task.errorMessage ? (
                  <p
                    data-testid={`ext-file-upload-error-${task.taskId}`}
                    className="mt-2 rounded bg-danger-soft/70 px-2 py-1 text-[11px] leading-snug text-danger"
                  >
                    {task.errorMessage}
                  </p>
                ) : null}

                {/* 动作条 */}
                <div className="mt-2.5 flex flex-wrap items-center justify-end gap-1.5">
                  {active ? (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        data-testid={`ext-file-upload-pause-${task.taskId}`}
                        onClick={() =>
                          void runTaskAction(task.taskId, async () => {
                            await pauseTask(task.taskId);
                            toast.info(`已暂停上传：${task.fileName}`);
                          })
                        }
                        className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink hover:bg-subtle disabled:opacity-50"
                      >
                        <Pause className="h-3 w-3" aria-hidden="true" />
                        <span>暂停</span>
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        data-testid={`ext-file-upload-cancel-${task.taskId}`}
                        onClick={() =>
                          void runTaskAction(task.taskId, async () => {
                            await cancelTask(task.taskId);
                            toast.info(`已取消上传：${task.fileName}`);
                          })
                        }
                        className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-surface px-2 py-1 text-[11px] font-medium text-danger hover:bg-danger-soft disabled:opacity-50"
                      >
                        <XCircle className="h-3 w-3" aria-hidden="true" />
                        <span>取消</span>
                      </button>
                    </>
                  ) : null}

                  {canResume ? (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        data-testid={`ext-file-upload-resume-${task.taskId}`}
                        onClick={() =>
                          void runTaskAction(task.taskId, async () => {
                            await resumeTask(task.taskId);
                            toast.success(`已恢复断点续传：${task.fileName}`);
                          })
                        }
                        className="inline-flex cursor-pointer items-center gap-1 rounded bg-brand px-2 py-1 text-[11px] font-medium text-brand-ink hover:opacity-90 disabled:opacity-50"
                      >
                        <Play className="h-3 w-3" aria-hidden="true" />
                        <span>继续上传</span>
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        data-testid={`ext-file-upload-cancel-${task.taskId}`}
                        onClick={() =>
                          void runTaskAction(task.taskId, async () => {
                            await cancelTask(task.taskId);
                            toast.info(`已取消上传：${task.fileName}`);
                          })
                        }
                        className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink-secondary hover:bg-subtle disabled:opacity-50"
                      >
                        <XCircle className="h-3 w-3" aria-hidden="true" />
                        <span>取消</span>
                      </button>
                    </>
                  ) : null}

                  {needsRebuild ? (
                    <button
                      type="button"
                      disabled={busy}
                      data-testid={`ext-file-upload-rebuild-${task.taskId}`}
                      onClick={() =>
                        void runTaskAction(task.taskId, async () => {
                          await rebuildTask(task.taskId);
                          toast.success(`已重建上传任务：${task.fileName}`);
                        })
                      }
                      className="inline-flex cursor-pointer items-center gap-1 rounded bg-brand px-2 py-1 text-[11px] font-medium text-brand-ink hover:opacity-90 disabled:opacity-50"
                    >
                      <RotateCcw className="h-3 w-3" aria-hidden="true" />
                      <span>一键重建</span>
                    </button>
                  ) : null}

                  {canRemove ? (
                    <button
                      type="button"
                      disabled={busy}
                      data-testid={`ext-file-upload-remove-${task.taskId}`}
                      onClick={() =>
                        void runTaskAction(task.taskId, async () => {
                          await removeTask(task.taskId);
                        })
                      }
                      className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink-secondary hover:bg-danger-soft hover:text-danger disabled:opacity-50"
                    >
                      <Trash2 className="h-3 w-3" aria-hidden="true" />
                      <span>移除</span>
                    </button>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
