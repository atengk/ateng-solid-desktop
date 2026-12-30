import { create } from 'zustand';
import {
  cancelMyAsyncTask,
  downloadAndRevealTaskArtifact,
  getMyAsyncTaskDetail,
  getMyRecentTasks,
  isTauriRuntime,
  pageMyAsyncTasks,
  rerunMyAsyncTask,
  syncTaskCenterBadge,
  type TaskArtifactDownloadResult,
  type TaskCreateVO,
  type TaskDetailVO,
  type TaskItemVO,
} from '@/bridge';
import { useShellStore } from '@/core/state/shell-store';

/**
 * `ext-task-center` 异步导入导出任务状态仓库。
 * 严格独立于 `ext-file` 与 `ext-notice`，通过 `syncTaskCenterBadge` 与 Core `ExtensionRuntimeHub` 联动驱动统一抽屉角标。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface ExtTaskCenterStoreState {
  runningCount: number;
  tasks: TaskItemVO[];
  total: number;
  currentPage: number;
  pages: number;
  statusFilter: string;
  focusedDetail: TaskDetailVO | null;
  loading: boolean;

  setStatusFilter: (status: string) => void;
  refreshRecent: () => Promise<void>;
  loadPage: (page?: number, statusOverride?: string) => Promise<void>;
  loadFocusedTask: (taskId: string) => Promise<TaskDetailVO | null>;
  clearFocusedTask: () => void;
  cancelTask: (taskId: string) => Promise<void>;
  rerunTask: (taskId: string) => Promise<TaskCreateVO>;
  downloadArtifact: (task: TaskItemVO) => Promise<TaskArtifactDownloadResult>;
  reset: () => void;
}

function pushBadgeToShell(runningCount: number): void {
  const safe = Math.max(0, Math.floor(runningCount));
  void syncTaskCenterBadge(safe);
  if (!isTauriRuntime()) {
    useShellStore.setState((state) => ({
      extensionBadges: {
        ...state.extensionBadges,
        'task-center': safe,
      },
    }));
  }
}

export const useExtTaskCenterStore = create<ExtTaskCenterStoreState>((set, get) => ({
  runningCount: 0,
  tasks: [],
  total: 0,
  currentPage: 1,
  pages: 1,
  statusFilter: 'ALL',
  focusedDetail: null,
  loading: false,

  setStatusFilter: (status) => {
    set({ statusFilter: status, currentPage: 1 });
  },

  refreshRecent: async () => {
    try {
      const overview = await getMyRecentTasks(20);
      set({ runningCount: overview.runningCount });
      pushBadgeToShell(overview.runningCount);
    } catch {
      // 轮询或初始化静默容忍短暂网络抖动
    }
  },

  loadPage: async (page, statusOverride) => {
    const targetPage = page ?? get().currentPage;
    const targetStatus = statusOverride ?? get().statusFilter;
    set({ loading: true });
    try {
      const [pageRes, recentRes] = await Promise.all([
        pageMyAsyncTasks({
          current: targetPage,
          size: 15,
          status: targetStatus === 'ALL' ? undefined : targetStatus,
        }),
        getMyRecentTasks(20).catch(() => null),
      ]);
      const nextRunning =
        recentRes != null
          ? recentRes.runningCount
          : pageRes.records.filter((r) => r.status === 'PENDING' || r.status === 'RUNNING').length;
      set({
        tasks: pageRes.records,
        total: pageRes.total,
        currentPage: pageRes.current,
        pages: pageRes.pages,
        runningCount: nextRunning,
        loading: false,
      });
      pushBadgeToShell(nextRunning);
    } catch (err) {
      set({ loading: false });
      throw err;
    }
  },

  loadFocusedTask: async (taskId) => {
    const cleanId = taskId.trim();
    if (!cleanId) {
      set({ focusedDetail: null });
      return null;
    }
    try {
      const detail = await getMyAsyncTaskDetail(cleanId);
      set({ focusedDetail: detail });
      return detail;
    } catch {
      return null;
    }
  },

  clearFocusedTask: () => set({ focusedDetail: null }),

  cancelTask: async (taskId) => {
    await cancelMyAsyncTask(taskId);
    await get().loadPage(get().currentPage);
    if (get().focusedDetail?.id === taskId) {
      await get().loadFocusedTask(taskId);
    }
  },

  rerunTask: async (taskId) => {
    const created = await rerunMyAsyncTask(taskId);
    await get().loadPage(1);
    return created;
  },

  downloadArtifact: async (task) => {
    return downloadAndRevealTaskArtifact(task.id, task.artifactFilename ?? null);
  },

  reset: () => {
    set({
      runningCount: 0,
      tasks: [],
      total: 0,
      currentPage: 1,
      pages: 1,
      statusFilter: 'ALL',
      focusedDetail: null,
      loading: false,
    });
  },
}));
