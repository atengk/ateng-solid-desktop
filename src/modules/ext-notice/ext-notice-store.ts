import { create } from 'zustand';
import {
  DEFAULT_NOTICE_PREFERENCES,
  getExtNoticeSnapshot,
  getNoticePreferences,
  getNoticeUnreadCount,
  isTauriRuntime,
  listRecentNotices,
  saveNoticePreferences,
  startExtNoticeStream,
  stopExtNoticeStream,
  syncExtNoticeNow,
  type ExtensionTrayFeedItem,
  type NoticeInboxVO,
  type NoticeRuntimeSnapshot,
  type NoticeStreamMode,
  type NoticeUserPrefUpdateRequest,
  type NoticeUserPrefVO,
} from '@/bridge';
import { useShellStore } from '@/core/state/shell-store';

/**
 * `ext-notice` 前端轻量运行态镜像 Store。
 *
 * 统一镜像 Rust 单点 SSE 通道态（`disconnected` / `connecting` / `connected` / `polling_fallback`）、
 * 未读数、最近收件箱摘要与跨端专注免打扰偏好，并维护递增 `refreshSeq` 驱动收件箱页面与首页聚焦卡无感刷新。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface ExtNoticeStoreState {
  streamMode: NoticeStreamMode;
  unreadCount: number;
  preferences: NoticeUserPrefVO;
  recentItems: NoticeInboxVO[];
  lastSyncAt: number;
  lastError: string | null;
  refreshSeq: number;
  savingPreferences: boolean;

  applyRuntimeSnapshot: (snapshot: NoticeRuntimeSnapshot) => void;
  hydrateRuntime: () => Promise<void>;
  startStream: () => Promise<void>;
  stopStream: () => Promise<void>;
  syncNow: () => Promise<void>;
  refreshRecent: () => Promise<void>;
  loadPreferences: () => Promise<NoticeUserPrefVO>;
  updatePreferences: (payload: NoticeUserPrefUpdateRequest) => Promise<NoticeUserPrefVO>;
  bumpRefresh: (nextUnreadCount?: number) => void;
  reset: () => void;
}

function toBrowserTrayFeedItems(items: NoticeInboxVO[]): ExtensionTrayFeedItem[] {
  return items
    .filter((item) => (item.isHidden ?? 0) === 0)
    .slice(0, 5)
    .map((item) => ({
      id: item.id,
      extensionId: 'notice',
      title: item.title,
      subtitle: item.publishTime ?? null,
      badge:
        item.isRead === 0 ? (item.level === 'URGENT' ? '紧急未读' : '未读') : '已读',
      bizUrl: item.bizUrl?.trim() ? item.bizUrl : `/ext/notice?noticeId=${item.id}`,
      timestamp: null,
    }));
}

function syncBrowserShellHub(unreadCount: number, recent: NoticeInboxVO[]): void {
  const shell = useShellStore.getState();
  const nextBadges = { ...shell.extensionBadges };
  if (unreadCount > 0) {
    nextBadges.notice = unreadCount;
  } else {
    delete nextBadges.notice;
  }
  const nextFeeds = { ...shell.extensionTrayFeeds };
  const feedItems = toBrowserTrayFeedItems(recent);
  if (feedItems.length > 0) {
    nextFeeds.notice = feedItems;
  } else {
    delete nextFeeds.notice;
  }
  shell.applyExtensionHubSnapshot({
    badges: nextBadges,
    trayFeeds: nextFeeds,
    updatedAt: Math.floor(Date.now() / 1000),
  });
}

export const useExtNoticeStore = create<ExtNoticeStoreState>((set, get) => ({
  streamMode: 'disconnected',
  unreadCount: 0,
  preferences: { ...DEFAULT_NOTICE_PREFERENCES },
  recentItems: [],
  lastSyncAt: 0,
  lastError: null,
  refreshSeq: 0,
  savingPreferences: false,

  applyRuntimeSnapshot: (snapshot) => {
    set({
      streamMode: snapshot.streamMode,
      unreadCount: snapshot.unreadCount,
      preferences: snapshot.preferences ?? get().preferences,
      lastSyncAt: snapshot.lastSyncAt ?? get().lastSyncAt,
      lastError: snapshot.lastError ?? null,
    });
  },

  hydrateRuntime: async () => {
    const snap = await getExtNoticeSnapshot();
    get().applyRuntimeSnapshot(snap);
  },

  startStream: async () => {
    if (isTauriRuntime()) {
      const snap = await startExtNoticeStream();
      get().applyRuntimeSnapshot(snap);
      await Promise.all([
        get().refreshRecent().catch(() => {}),
        get().loadPreferences().catch(() => {}),
      ]);
      return;
    }

    // 纯浏览器 28003 预览态：无原生 SSE 守护，主动拉取未读数、近期摘要与免打扰偏好
    const [unread, recent, pref] = await Promise.all([
      getNoticeUnreadCount().catch(() => 0),
      listRecentNotices(5).catch(() => []),
      getNoticePreferences().catch(() => ({ ...DEFAULT_NOTICE_PREFERENCES })),
    ]);
    set({
      streamMode: 'disconnected',
      unreadCount: unread,
      recentItems: recent,
      preferences: pref,
      lastSyncAt: Math.floor(Date.now() / 1000),
      lastError: null,
    });
    syncBrowserShellHub(unread, recent);
  },

  stopStream: async () => {
    if (isTauriRuntime()) {
      const snap = await stopExtNoticeStream().catch(() => null);
      if (snap) {
        get().applyRuntimeSnapshot(snap);
      }
    }
    set({
      streamMode: 'disconnected',
      unreadCount: 0,
      recentItems: [],
      lastError: null,
    });
  },

  syncNow: async () => {
    if (isTauriRuntime()) {
      const snap = await syncExtNoticeNow();
      get().applyRuntimeSnapshot(snap);
      await get().refreshRecent().catch(() => {});
      set((state) => ({ refreshSeq: state.refreshSeq + 1 }));
      return;
    }

    const [unread, recent] = await Promise.all([
      getNoticeUnreadCount(),
      listRecentNotices(5).catch(() => []),
    ]);
    set((state) => ({
      unreadCount: unread,
      recentItems: recent,
      lastSyncAt: Math.floor(Date.now() / 1000),
      refreshSeq: state.refreshSeq + 1,
    }));
    syncBrowserShellHub(unread, recent);
  },

  refreshRecent: async () => {
    const recent = await listRecentNotices(5);
    set({ recentItems: recent });
    if (!isTauriRuntime()) {
      syncBrowserShellHub(get().unreadCount, recent);
    }
  },

  loadPreferences: async () => {
    const pref = await getNoticePreferences();
    set({ preferences: pref });
    return pref;
  },

  updatePreferences: async (payload) => {
    set({ savingPreferences: true });
    try {
      const saved = await saveNoticePreferences(payload);
      set({ preferences: saved });
      return saved;
    } finally {
      set({ savingPreferences: false });
    }
  },

  bumpRefresh: (nextUnreadCount) => {
    set((state) => ({
      unreadCount: nextUnreadCount !== undefined ? nextUnreadCount : state.unreadCount,
      refreshSeq: state.refreshSeq + 1,
    }));
  },

  reset: () => {
    set({
      streamMode: 'disconnected',
      unreadCount: 0,
      preferences: { ...DEFAULT_NOTICE_PREFERENCES },
      recentItems: [],
      lastSyncAt: 0,
      lastError: null,
      refreshSeq: 0,
      savingPreferences: false,
    });
  },
}));
