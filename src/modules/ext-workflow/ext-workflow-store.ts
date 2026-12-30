import { create } from 'zustand';
import { hasRequiredPermissions } from '@/app/extension-wiring';
import {
  createWorkflowApprovalPhrase,
  deleteWorkflowApprovalPhrase,
  isTauriRuntime,
  listWorkflowApprovalPhrases,
  pageWorkflowTodoTasks,
  syncWorkflowExtensionHub,
  updateWorkflowApprovalPhrase,
  type ExtensionTrayFeedItem,
  type WorkflowApprovalPhraseListVO,
  type WorkflowTaskVO,
  type WorkflowWorkbenchCountsVO,
} from '@/bridge';
import { useShellStore } from '@/core/state/shell-store';

/**
 * `ext-workflow` 前端轻量运行态镜像 Store。
 *
 * 托管工作台统计计数（待办 / 未读抄送 / 退回待重提）、最近待办摘要与个人常用审批语列表，
 * 并在纯浏览器 28003 预览态镜像写入 `useShellStore` 的 `workflow` 角标与托盘摘要保持体验一致。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface ExtWorkflowStoreState {
  counts: WorkflowWorkbenchCountsVO;
  recentTodoItems: WorkflowTaskVO[];
  phrases: WorkflowApprovalPhraseListVO;
  phrasesLoaded: boolean;
  syncingHub: boolean;
  refreshSeq: number;

  syncHub: () => Promise<WorkflowWorkbenchCountsVO>;
  loadPhrases: () => Promise<WorkflowApprovalPhraseListVO>;
  addPhrase: (content: string, sort?: number) => Promise<void>;
  editPhrase: (id: string, content: string, sort?: number) => Promise<void>;
  removePhrase: (id: string) => Promise<void>;
  bumpRefresh: () => void;
  reset: () => void;
}

const EMPTY_COUNTS: WorkflowWorkbenchCountsVO = {
  todoCount: 0,
  unreadCcCount: 0,
  returnedCount: 0,
};

const EMPTY_PHRASES: WorkflowApprovalPhraseListVO = {
  builtInPhrases: [],
  customPhrases: [],
};

function toBrowserTrayFeedItems(rows: WorkflowTaskVO[]): ExtensionTrayFeedItem[] {
  return rows.slice(0, 5).map((row) => ({
    id: row.id,
    extensionId: 'workflow',
    title: row.title?.trim() || '待办审批单',
    subtitle: [row.nodeName, row.starterName].filter(Boolean).join(' · ') || null,
    badge: row.quickApproveAllowed ? '可速批' : '待审批',
    bizUrl: `/ext/workflow?tab=todo&taskId=${row.id}`,
    timestamp: null,
  }));
}

function syncBrowserShellHub(counts: WorkflowWorkbenchCountsVO, todos: WorkflowTaskVO[]): void {
  const shell = useShellStore.getState();
  const totalBadge = counts.todoCount + counts.unreadCcCount;
  const nextBadges = { ...shell.extensionBadges };
  if (totalBadge > 0) {
    nextBadges.workflow = totalBadge;
  } else {
    delete nextBadges.workflow;
  }
  const nextFeeds = { ...shell.extensionTrayFeeds };
  const feedItems = toBrowserTrayFeedItems(todos);
  if (feedItems.length > 0) {
    nextFeeds.workflow = feedItems;
  } else {
    delete nextFeeds.workflow;
  }
  shell.applyExtensionHubSnapshot({
    badges: nextBadges,
    trayFeeds: nextFeeds,
    updatedAt: Math.floor(Date.now() / 1000),
  });
}

export const useExtWorkflowStore = create<ExtWorkflowStoreState>((set, get) => ({
  counts: { ...EMPTY_COUNTS },
  recentTodoItems: [],
  phrases: { ...EMPTY_PHRASES },
  phrasesLoaded: false,
  syncingHub: false,
  refreshSeq: 0,

  syncHub: async () => {
    const perms = useShellStore.getState().userPermissions;
    const canAccess = hasRequiredPermissions(perms, [
      'ext:workflow:approve',
      'ext:workflow:start',
    ]);
    if (!canAccess) {
      return { ...EMPTY_COUNTS };
    }
    const canApprove = hasRequiredPermissions(perms, ['ext:workflow:approve']);

    set({ syncingHub: true });
    try {
      const counts = await syncWorkflowExtensionHub();
      let recentTodos: WorkflowTaskVO[] = [];
      if (canApprove) {
        const page = await pageWorkflowTodoTasks({ current: 1, size: 5 }).catch(() => null);
        recentTodos = page?.records ?? [];
      }
      set({ counts, recentTodoItems: recentTodos });
      if (!isTauriRuntime()) {
        syncBrowserShellHub(counts, recentTodos);
      }
      return counts;
    } finally {
      set({ syncingHub: false });
    }
  },

  loadPhrases: async () => {
    const perms = useShellStore.getState().userPermissions;
    if (!hasRequiredPermissions(perms, ['ext:workflow:approve'])) {
      return { ...EMPTY_PHRASES };
    }
    const data = await listWorkflowApprovalPhrases();
    set({ phrases: data, phrasesLoaded: true });
    return data;
  },

  addPhrase: async (content, sort = 0) => {
    await createWorkflowApprovalPhrase(content, sort);
    await get().loadPhrases();
  },

  editPhrase: async (id, content, sort = 0) => {
    await updateWorkflowApprovalPhrase(id, content, sort);
    await get().loadPhrases();
  },

  removePhrase: async (id) => {
    await deleteWorkflowApprovalPhrase(id);
    await get().loadPhrases();
  },

  bumpRefresh: () => {
    set((state) => ({ refreshSeq: state.refreshSeq + 1 }));
  },

  reset: () => {
    set({
      counts: { ...EMPTY_COUNTS },
      recentTodoItems: [],
      phrases: { ...EMPTY_PHRASES },
      phrasesLoaded: false,
      syncingHub: false,
      refreshSeq: 0,
    });
  },
}));
