import { ArrowDownUp, FolderUp } from 'lucide-react';
import { useNavigate } from 'react-router';
import { useShellStore } from '@/core/state/shell-store';
import { isActiveUploadStatus, useExtFileStore } from './ext-file-store';

/**
 * 挂载于今日聚焦首页的 `ext-file` 摘要卡片：
 * 展示正在传输 / 已暂停可续传的任务计数，提供直达「快传与外链」与右侧传输队列的快捷入口。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export function ExtFileFocusCard() {
  const navigate = useNavigate();
  const openDrawer = useShellStore((s) => s.openDrawer);
  const uploadTasks = useExtFileStore((s) => s.uploadTasks);

  const activeCount = uploadTasks.filter((t) => isActiveUploadStatus(t.status)).length;
  const pausedCount = uploadTasks.filter((t) => t.status === 'PAUSED').length;

  return (
    <div
      data-testid="ext-file-focus-card"
      className="flex flex-col justify-between rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-[var(--solid-desktop-radius-md)] bg-brand-soft text-brand">
            <FolderUp className="h-4 w-4" aria-hidden="true" />
          </div>
          <div>
            <h3 className="text-xs font-semibold text-ink">快传与外链</h3>
            <p className="text-[11px] text-ink-secondary">500 MB 断点快传与截屏出链</p>
          </div>
        </div>
      </div>

      <div className="my-3 grid grid-cols-2 gap-2">
        <div className="rounded-[var(--solid-desktop-radius-md)] bg-canvas px-2.5 py-2">
          <p className="text-[10px] text-ink-secondary">传输中</p>
          <p className="mt-0.5 font-mono text-base font-semibold text-brand tabular-nums">
            {activeCount}
          </p>
        </div>
        <div className="rounded-[var(--solid-desktop-radius-md)] bg-canvas px-2.5 py-2">
          <p className="text-[10px] text-ink-secondary">暂停待续传</p>
          <p className="mt-0.5 font-mono text-base font-semibold text-ink tabular-nums">
            {pausedCount}
          </p>
        </div>
      </div>

      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => void navigate('/main/file')}
          className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-brand hover:underline"
        >
          <span>进入快传中心</span>
        </button>
        <button
          type="button"
          onClick={() => openDrawer('file', null)}
          className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-canvas px-2 py-1 text-[11px] font-medium text-ink-secondary hover:bg-subtle hover:text-ink"
        >
          <ArrowDownUp className="h-3 w-3" aria-hidden="true" />
          <span>打开传输队列</span>
        </button>
      </div>
    </div>
  );
}
