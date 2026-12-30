import { create } from 'zustand';
import {
  cancelFileUpload,
  enqueueFileUploads,
  isTauriRuntime,
  listFileUploadTasks,
  pauseFileUpload,
  rebuildFileUpload,
  removeFileUploadTask,
  resumeFileUpload,
  type FileUploadTaskRecord,
} from '@/bridge';
import { useShellStore } from '@/core/state/shell-store';

/**
 * `ext-file` 本地 500 MB 断点快传队列状态仓库。
 * 与 `ext-task-center` 等其他扩展严格零横向耦合，通过 Rust 事件 `solid://ext-file-upload-updated` 实时同步状态机快照。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface ExtFileStoreState {
  uploadTasks: FileUploadTaskRecord[];
  loadingTasks: boolean;
  /** 每次有本地快传任务进入 `COMPLETED` 终态时递增，通知「我的快传」列表自动刷新 */
  completedRevision: number;

  loadUploadTasks: () => Promise<void>;
  enqueuePaths: (paths: string[]) => Promise<FileUploadTaskRecord[]>;
  pauseTask: (taskId: string) => Promise<FileUploadTaskRecord>;
  resumeTask: (taskId: string) => Promise<FileUploadTaskRecord>;
  rebuildTask: (taskId: string) => Promise<FileUploadTaskRecord>;
  cancelTask: (taskId: string) => Promise<FileUploadTaskRecord>;
  removeTask: (taskId: string) => Promise<boolean>;
  applyTaskUpdate: (record: FileUploadTaskRecord) => void;
  reset: () => void;
}

export function isActiveUploadStatus(status: string): boolean {
  return status === 'QUEUED' || status === 'HASHING' || status === 'UPLOADING';
}

function sortTasksByUpdatedDesc(tasks: FileUploadTaskRecord[]): FileUploadTaskRecord[] {
  return [...tasks].sort((a, b) => b.updatedAt - a.updatedAt);
}

function syncBrowserFallbackBadge(tasks: FileUploadTaskRecord[]): void {
  if (isTauriRuntime()) {
    return;
  }
  const activeCount = tasks.filter((t) => isActiveUploadStatus(t.status)).length;
  useShellStore.setState((state) => ({
    extensionBadges: {
      ...state.extensionBadges,
      file: activeCount,
    },
  }));
}

export const useExtFileStore = create<ExtFileStoreState>((set, get) => ({
  uploadTasks: [],
  loadingTasks: false,
  completedRevision: 0,

  loadUploadTasks: async () => {
    set({ loadingTasks: true });
    try {
      const tasks = sortTasksByUpdatedDesc(await listFileUploadTasks());
      set({ uploadTasks: tasks, loadingTasks: false });
      syncBrowserFallbackBadge(tasks);
    } catch {
      set({ loadingTasks: false });
    }
  },

  enqueuePaths: async (paths) => {
    const created = await enqueueFileUploads(paths);
    if (created.length > 0) {
      set((state) => {
        const map = new Map<string, FileUploadTaskRecord>();
        for (const item of state.uploadTasks) {
          map.set(item.taskId, item);
        }
        for (const item of created) {
          map.set(item.taskId, item);
        }
        const merged = sortTasksByUpdatedDesc(Array.from(map.values()));
        syncBrowserFallbackBadge(merged);
        return { uploadTasks: merged };
      });
    }
    return created;
  },

  pauseTask: async (taskId) => {
    const updated = await pauseFileUpload(taskId);
    get().applyTaskUpdate(updated);
    return updated;
  },

  resumeTask: async (taskId) => {
    const updated = await resumeFileUpload(taskId);
    get().applyTaskUpdate(updated);
    return updated;
  },

  rebuildTask: async (taskId) => {
    const created = await rebuildFileUpload(taskId);
    set((state) => {
      const remaining = state.uploadTasks.filter(
        (item) => item.taskId !== taskId && item.taskId !== created.taskId,
      );
      const next = sortTasksByUpdatedDesc([created, ...remaining]);
      syncBrowserFallbackBadge(next);
      return { uploadTasks: next };
    });
    return created;
  },

  cancelTask: async (taskId) => {
    const updated = await cancelFileUpload(taskId);
    get().applyTaskUpdate(updated);
    return updated;
  },

  removeTask: async (taskId) => {
    const removed = await removeFileUploadTask(taskId);
    if (removed) {
      set((state) => {
        const next = state.uploadTasks.filter((item) => item.taskId !== taskId);
        syncBrowserFallbackBadge(next);
        return { uploadTasks: next };
      });
    }
    return removed;
  },

  applyTaskUpdate: (record) => {
    set((state) => {
      const prev = state.uploadTasks.find((item) => item.taskId === record.taskId);
      const becameCompleted = prev?.status !== 'COMPLETED' && record.status === 'COMPLETED';
      const nextList = sortTasksByUpdatedDesc([
        record,
        ...state.uploadTasks.filter((item) => item.taskId !== record.taskId),
      ]);
      syncBrowserFallbackBadge(nextList);
      return {
        uploadTasks: nextList,
        completedRevision: becameCompleted
          ? state.completedRevision + 1
          : state.completedRevision,
      };
    });
  },

  reset: () => {
    set({
      uploadTasks: [],
      loadingTasks: false,
      completedRevision: 0,
    });
  },
}));
