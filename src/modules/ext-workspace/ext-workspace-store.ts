import { create } from 'zustand';
import {
  copyWorkspaceSnippet,
  deleteWorkspaceNote,
  deleteWorkspaceSnippet,
  deleteWorkspaceTodo,
  getWorkspaceSyncState,
  listWorkspaceNotes,
  listWorkspaceSnippets,
  listWorkspaceTodos,
  normalizeDesktopApiError,
  reorderWorkspaceTodos,
  resetBrowserWorkspaceMirror,
  saveWorkspaceNote,
  saveWorkspaceSnippet,
  saveWorkspaceTodo,
  syncWorkspaceNow,
  type ReorderTodoItemInput,
  type SaveWorkspaceNoteInput,
  type SaveWorkspaceSnippetInput,
  type SaveWorkspaceTodoInput,
  type WorkspaceConflictCopyNotice,
  type WorkspaceNoteRecord,
  type WorkspaceSnippetRecord,
  type WorkspaceSyncOutcome,
  type WorkspaceSyncRejectedItem,
  type WorkspaceSyncStateSnapshot,
  type WorkspaceTodoRecord,
} from '@/bridge';

/**
 * `ext-workspace` 本地效率空间全局状态与防抖自动同步协调 Store。
 *
 * 核心节奏（1:1 对齐 Spec 13D 第 4.3 节）：
 * - 所有便签、待办、片段变更先即时落 Rust 隔离库（或浏览器内存镜像）并标脏，离线创作零阻塞；
 * - 本地修改后经 `1500ms` 防抖自动触发 `syncNow()`（仅在在线登录态下发网络请求）；
 * - 登录水合、复网 `online` 与 `60s` 定时拉取由 `ExtWorkspaceRuntimeWidget` 统一调度；
 * - 遇到长文本便签 `CONFLICT` 自动缓存 `conflictNotices` 供顶部可一键直达提示条展示，绝不静默丢字。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const DEBOUNCE_PUSH_MS = 1500;

let debouncedSyncTimer: ReturnType<typeof setTimeout> | null = null;

const EMPTY_SYNC_STATE: WorkspaceSyncStateSnapshot = {
  cursor: 0,
  dirtyCount: 0,
  lastSyncAt: 0,
  syncing: false,
  lastError: null,
  noteCount: 0,
  todoOpenCount: 0,
  snippetCount: 0,
};

export interface ExtWorkspaceStoreState {
  notes: WorkspaceNoteRecord[];
  todos: WorkspaceTodoRecord[];
  snippets: WorkspaceSnippetRecord[];
  syncState: WorkspaceSyncStateSnapshot;
  conflictNotices: WorkspaceConflictCopyNotice[];
  rejectedNotices: WorkspaceSyncRejectedItem[];
  loadingLocal: boolean;
  isSyncing: boolean;
  lastSyncError: string | null;

  loadLocalAll: (options?: { noteKeyword?: string; noteTag?: string }) => Promise<void>;
  refreshNotes: (keyword?: string, tag?: string) => Promise<void>;
  refreshTodos: (keyword?: string) => Promise<void>;
  refreshSnippets: (keyword?: string, category?: string) => Promise<void>;
  saveNote: (input: SaveWorkspaceNoteInput, canPushOnline: boolean) => Promise<WorkspaceNoteRecord>;
  removeNote: (clientUid: string, canPushOnline: boolean) => Promise<void>;
  saveTodo: (input: SaveWorkspaceTodoInput, canPushOnline: boolean) => Promise<WorkspaceTodoRecord>;
  reorderTodos: (updates: ReorderTodoItemInput[], canPushOnline: boolean) => Promise<void>;
  removeTodo: (clientUid: string, canPushOnline: boolean) => Promise<void>;
  saveSnippet: (
    input: SaveWorkspaceSnippetInput,
    canPushOnline: boolean,
  ) => Promise<WorkspaceSnippetRecord>;
  copyAndUseSnippet: (clientUid: string, canPushOnline: boolean) => Promise<WorkspaceSnippetRecord>;
  removeSnippet: (clientUid: string, canPushOnline: boolean) => Promise<void>;
  scheduleDebouncedSync: (canPushOnline: boolean) => void;
  cancelDebouncedSync: () => void;
  syncNow: (silent?: boolean) => Promise<WorkspaceSyncOutcome | null>;
  applySyncOutcome: (outcome: WorkspaceSyncOutcome) => void;
  dismissConflictNotice: (copyClientUid: string) => void;
  clearRejectedNotices: () => void;
  reset: () => void;
}

export const useExtWorkspaceStore = create<ExtWorkspaceStoreState>((set, get) => ({
  notes: [],
  todos: [],
  snippets: [],
  syncState: { ...EMPTY_SYNC_STATE },
  conflictNotices: [],
  rejectedNotices: [],
  loadingLocal: false,
  isSyncing: false,
  lastSyncError: null,

  loadLocalAll: async (options) => {
    set({ loadingLocal: true });
    try {
      const [notes, todos, snippets, syncState] = await Promise.all([
        listWorkspaceNotes(options?.noteKeyword, options?.noteTag),
        listWorkspaceTodos(),
        listWorkspaceSnippets(),
        getWorkspaceSyncState(),
      ]);
      set({ notes, todos, snippets, syncState, loadingLocal: false });
    } catch {
      set({ loadingLocal: false });
    }
  },

  refreshNotes: async (keyword, tag) => {
    const [notes, syncState] = await Promise.all([
      listWorkspaceNotes(keyword, tag),
      getWorkspaceSyncState(),
    ]);
    set({ notes, syncState });
  },

  refreshTodos: async (keyword) => {
    const [todos, syncState] = await Promise.all([
      listWorkspaceTodos(keyword),
      getWorkspaceSyncState(),
    ]);
    set({ todos, syncState });
  },

  refreshSnippets: async (keyword, category) => {
    const [snippets, syncState] = await Promise.all([
      listWorkspaceSnippets(keyword, category),
      getWorkspaceSyncState(),
    ]);
    set({ snippets, syncState });
  },

  saveNote: async (input, canPushOnline) => {
    const saved = await saveWorkspaceNote(input);
    await get().refreshNotes();
    get().scheduleDebouncedSync(canPushOnline);
    return saved;
  },

  removeNote: async (clientUid, canPushOnline) => {
    await deleteWorkspaceNote(clientUid);
    await get().refreshNotes();
    get().scheduleDebouncedSync(canPushOnline);
  },

  saveTodo: async (input, canPushOnline) => {
    const saved = await saveWorkspaceTodo(input);
    await get().refreshTodos();
    get().scheduleDebouncedSync(canPushOnline);
    return saved;
  },

  reorderTodos: async (updates, canPushOnline) => {
    await reorderWorkspaceTodos(updates);
    await get().refreshTodos();
    get().scheduleDebouncedSync(canPushOnline);
  },

  removeTodo: async (clientUid, canPushOnline) => {
    await deleteWorkspaceTodo(clientUid);
    await get().refreshTodos();
    get().scheduleDebouncedSync(canPushOnline);
  },

  saveSnippet: async (input, canPushOnline) => {
    const saved = await saveWorkspaceSnippet(input);
    await get().refreshSnippets();
    get().scheduleDebouncedSync(canPushOnline);
    return saved;
  },

  copyAndUseSnippet: async (clientUid, canPushOnline) => {
    const updated = await copyWorkspaceSnippet(clientUid);
    await get().refreshSnippets();
    get().scheduleDebouncedSync(canPushOnline);
    return updated;
  },

  removeSnippet: async (clientUid, canPushOnline) => {
    await deleteWorkspaceSnippet(clientUid);
    await get().refreshSnippets();
    get().scheduleDebouncedSync(canPushOnline);
  },

  scheduleDebouncedSync: (canPushOnline) => {
    if (!canPushOnline) return;
    if (debouncedSyncTimer) {
      clearTimeout(debouncedSyncTimer);
    }
    debouncedSyncTimer = setTimeout(() => {
      debouncedSyncTimer = null;
      void get().syncNow(true);
    }, DEBOUNCE_PUSH_MS);
  },

  cancelDebouncedSync: () => {
    if (debouncedSyncTimer) {
      clearTimeout(debouncedSyncTimer);
      debouncedSyncTimer = null;
    }
  },

  syncNow: async (silent = false) => {
    if (get().isSyncing) return null;
    get().cancelDebouncedSync();
    set({ isSyncing: true, lastSyncError: null });
    try {
      const outcome = await syncWorkspaceNow();
      get().applySyncOutcome(outcome);
      await get().loadLocalAll();
      set({ isSyncing: false });
      return outcome;
    } catch (err) {
      const apiErr = normalizeDesktopApiError(err);
      set({ isSyncing: false, lastSyncError: apiErr.msg });
      if (!silent) {
        throw apiErr;
      }
      return null;
    }
  },

  applySyncOutcome: (outcome) => {
    set((prev) => {
      const mergedConflicts = [...prev.conflictNotices];
      for (const notice of outcome.conflictCopies) {
        if (!mergedConflicts.some((c) => c.copyClientUid === notice.copyClientUid)) {
          mergedConflicts.unshift(notice);
        }
      }
      return {
        syncState: outcome.state,
        conflictNotices: mergedConflicts.slice(0, 10),
        rejectedNotices: outcome.rejectedItems,
        lastSyncError: outcome.state.lastError ?? null,
      };
    });
  },

  dismissConflictNotice: (copyClientUid) => {
    set((prev) => ({
      conflictNotices: prev.conflictNotices.filter((c) => c.copyClientUid !== copyClientUid),
    }));
  },

  clearRejectedNotices: () => set({ rejectedNotices: [] }),

  reset: () => {
    get().cancelDebouncedSync();
    resetBrowserWorkspaceMirror();
    set({
      notes: [],
      todos: [],
      snippets: [],
      syncState: { ...EMPTY_SYNC_STATE },
      conflictNotices: [],
      rejectedNotices: [],
      loadingLocal: false,
      isSyncing: false,
      lastSyncError: null,
    });
  },
}));
