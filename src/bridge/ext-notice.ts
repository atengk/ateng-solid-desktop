import { invoke } from '@tauri-apps/api/core';
import { gatewayRequest } from './gateway';
import { isTauriRuntime } from './runtime';
import { normalizeDesktopApiError } from './types';

/**
 * `ext-notice` 桌面实时收件箱、单点 SSE 通道控制与跨端专注免打扰偏好桥接层。
 *
 * 严格约束：
 * - Tauri 原生壳由 Rust 单点维护 `/admin/ext/notice/stream` 长连接、隔离库游标、OS 系统通知气泡、
 *   专注免打扰与本机 PIN 锁屏防窥脱敏，前端仅订阅事件与触发受控指令；
 * - 纯浏览器 28003 预览态直连 Vite 同源 `/admin` 代理，保证收件箱分页、详情自动标已读、全部已读、
 *   隐藏与免打扰偏好读写均可完整联调，SSE 通道优雅呈现为浏览器预览态。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export type NoticeStreamMode =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'polling_fallback';

export type NoticeType = 'ANNOUNCEMENT' | 'MESSAGE' | string;

export type NoticeLevel = 'NORMAL' | 'IMPORTANT' | 'URGENT' | string;

/** 跨端专注免打扰偏好（与后端 `NoticeUserPrefVO` 1:1 对齐） */
export interface NoticeUserPrefVO {
  dndEnabled: boolean;
  dndStartTime?: string | null;
  dndEndTime?: string | null;
  mutedTypes: string[];
  allowUrgentBreakthrough: boolean;
  updateTime?: string | null;
}

/** 更新专注免打扰偏好入参（与后端 `NoticeUserPrefUpdateRequest` 1:1 对齐） */
export interface NoticeUserPrefUpdateRequest {
  dndEnabled: boolean;
  dndStartTime?: string | null;
  dndEndTime?: string | null;
  mutedTypes: string[];
  allowUrgentBreakthrough: boolean;
}

/** 站内收件箱通知条目（与后端 `NoticeInboxVO` 1:1 对齐） */
export interface NoticeInboxVO {
  id: string;
  noticeType: NoticeType;
  level: NoticeLevel;
  title: string;
  content?: string | null;
  targetType?: string | null;
  bizUrl?: string | null;
  publishTime?: string | null;
  isRead: number;
  readTime?: string | null;
  isHidden?: number;
}

/** 收件箱分页返回（与公共契约 `PageResult<NoticeInboxVO>` 对齐） */
export interface NoticeInboxPageResult {
  records: NoticeInboxVO[];
  total: number;
  size: number;
  current: number;
  pages: number;
}

/** 收件箱分页查询条件（与后端 `NoticeInboxQueryRequest` 对齐） */
export interface NoticeInboxQuery {
  current?: number;
  size?: number;
  title?: string;
  noticeType?: string;
  level?: string;
  isRead?: 0 | 1 | null;
  sincePublishTime?: string;
}

/** Rust `ext-notice` 单点实时通道运行态快照 */
export interface NoticeRuntimeSnapshot {
  streamMode: NoticeStreamMode;
  unreadCount: number;
  preferences: NoticeUserPrefVO;
  lastSyncAt: number;
  lastError?: string | null;
}

/** Rust 广播的通知收件箱变更 / 系统通知点击载荷 */
export interface NoticeUpdatedEvent {
  reason: 'sse_push' | 'poll_sync' | 'manual_sync' | 'notification_clicked' | string;
  unreadCount: number;
  noticeId?: string | null;
  bizUrl?: string | null;
}

export const DEFAULT_NOTICE_PREFERENCES: NoticeUserPrefVO = {
  dndEnabled: false,
  dndStartTime: '22:00',
  dndEndTime: '08:00',
  mutedTypes: [],
  allowUrgentBreakthrough: true,
  updateTime: null,
};

let browserLastUnreadCount = 0;
let browserLastPreferences: NoticeUserPrefVO = { ...DEFAULT_NOTICE_PREFERENCES };

function normalizeNoticeItem(raw: NoticeInboxVO): NoticeInboxVO {
  return {
    ...raw,
    id: String(raw.id ?? ''),
    isRead: Number(raw.isRead ?? 0),
    isHidden: raw.isHidden !== undefined ? Number(raw.isHidden) : 0,
  };
}

function normalizePreferences(raw?: Partial<NoticeUserPrefVO> | null): NoticeUserPrefVO {
  return {
    dndEnabled: Boolean(raw?.dndEnabled),
    dndStartTime: raw?.dndStartTime ?? null,
    dndEndTime: raw?.dndEndTime ?? null,
    mutedTypes: Array.isArray(raw?.mutedTypes)
      ? raw.mutedTypes.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [],
    allowUrgentBreakthrough:
      raw?.allowUrgentBreakthrough !== undefined ? Boolean(raw.allowUrgentBreakthrough) : true,
    updateTime: raw?.updateTime ?? null,
  };
}

/** 计算当前浏览器本地时区相对 UTC 的分钟偏移（东八区为 `+480`） */
export function getLocalTzOffsetMinutes(): number {
  return -new Date().getTimezoneOffset();
}

/** 读取 Rust `ext-notice` 实时流状态、未读数与免打扰偏好缓存快照 */
export async function getExtNoticeSnapshot(): Promise<NoticeRuntimeSnapshot> {
  if (!isTauriRuntime()) {
    return {
      streamMode: 'disconnected',
      unreadCount: browserLastUnreadCount,
      preferences: browserLastPreferences,
      lastSyncAt: Math.floor(Date.now() / 1000),
      lastError: null,
    };
  }
  try {
    return await invoke<NoticeRuntimeSnapshot>('ext_notice_get_snapshot');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 启动或重启 Rust 单点 SSE 长连接后台协程（仅在线登录态且启用 `notice` 扩展时调用） */
export async function startExtNoticeStream(): Promise<NoticeRuntimeSnapshot> {
  if (!isTauriRuntime()) {
    return getExtNoticeSnapshot();
  }
  try {
    return await invoke<NoticeRuntimeSnapshot>('ext_notice_start_stream', {
      tzOffsetMinutes: getLocalTzOffsetMinutes(),
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 立即中止 Rust 单点 SSE 长连接并清零跨窗角标与托盘摘要 */
export async function stopExtNoticeStream(): Promise<NoticeRuntimeSnapshot> {
  if (!isTauriRuntime()) {
    browserLastUnreadCount = 0;
    return getExtNoticeSnapshot();
  }
  try {
    return await invoke<NoticeRuntimeSnapshot>('ext_notice_stop_stream');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 主动执行一次游标同步、未读计数与托盘摘要校准（标已读 / 全部已读 / 隐藏 / 手动刷新后调用） */
export async function syncExtNoticeNow(): Promise<NoticeRuntimeSnapshot> {
  if (!isTauriRuntime()) {
    const unreadCount = await getNoticeUnreadCount();
    browserLastUnreadCount = unreadCount;
    return {
      streamMode: 'disconnected',
      unreadCount,
      preferences: browserLastPreferences,
      lastSyncAt: Math.floor(Date.now() / 1000),
      lastError: null,
    };
  }
  try {
    return await invoke<NoticeRuntimeSnapshot>('ext_notice_sync_now');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 将最新保存的专注免打扰偏好实时同步至 Rust 本地判定缓存 */
export async function updateCachedNoticePreferences(
  preferences: NoticeUserPrefVO,
): Promise<NoticeRuntimeSnapshot> {
  const normalized = normalizePreferences(preferences);
  browserLastPreferences = normalized;
  if (!isTauriRuntime()) {
    return getExtNoticeSnapshot();
  }
  try {
    return await invoke<NoticeRuntimeSnapshot>('ext_notice_update_cached_preferences', {
      preferences: normalized,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 分页查询个人站内收件箱（`GET /admin/ext/notice/inbox/page`） */
export async function pageNoticeInbox(
  query: NoticeInboxQuery = {},
): Promise<NoticeInboxPageResult> {
  const params = new URLSearchParams();
  params.set('current', String(query.current ?? 1));
  params.set('size', String(query.size ?? 20));
  if (query.title?.trim()) {
    params.set('title', query.title.trim());
  }
  if (query.noticeType?.trim()) {
    params.set('noticeType', query.noticeType.trim());
  }
  if (query.level?.trim()) {
    params.set('level', query.level.trim());
  }
  if (query.isRead === 0 || query.isRead === 1) {
    params.set('isRead', String(query.isRead));
  }
  if (query.sincePublishTime?.trim()) {
    params.set('sincePublishTime', query.sincePublishTime.trim());
  }

  const raw = await gatewayRequest<Partial<NoticeInboxPageResult>>(
    'GET',
    `/admin/ext/notice/inbox/page?${params.toString()}`,
  );
  const records = Array.isArray(raw?.records) ? raw.records.map(normalizeNoticeItem) : [];
  return {
    records,
    total: Number(raw?.total ?? records.length),
    size: Number(raw?.size ?? query.size ?? 20),
    current: Number(raw?.current ?? query.current ?? 1),
    pages: Number(raw?.pages ?? 1),
  };
}

/** 查询最近 N 条未隐藏收件箱摘要（`GET /admin/ext/notice/inbox/recent?limit=N`） */
export async function listRecentNotices(limit = 5): Promise<NoticeInboxVO[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 20);
  const rows = await gatewayRequest<NoticeInboxVO[]>(
    'GET',
    `/admin/ext/notice/inbox/recent?limit=${safeLimit}`,
  );
  return Array.isArray(rows) ? rows.map(normalizeNoticeItem) : [];
}

/** 查询单条收件箱通知完整详情并自动标记已读（`GET /admin/ext/notice/inbox/{id}`） */
export async function getNoticeInboxDetail(id: string): Promise<NoticeInboxVO> {
  const raw = await gatewayRequest<NoticeInboxVO>(
    'GET',
    `/admin/ext/notice/inbox/${encodeURIComponent(id)}`,
  );
  return normalizeNoticeItem(raw);
}

/** 查询当前员工未读站内通知总数（`GET /admin/ext/notice/unread-count`） */
export async function getNoticeUnreadCount(): Promise<number> {
  const raw = await gatewayRequest<number | string>('GET', '/admin/ext/notice/unread-count');
  const parsed = Number(raw ?? 0);
  const count = Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
  browserLastUnreadCount = count;
  return count;
}

/** 标记单条收件箱通知为已读（`PUT /admin/ext/notice/inbox/{id}/read`） */
export async function markNoticeRead(id: string): Promise<void> {
  await gatewayRequest<void>('PUT', `/admin/ext/notice/inbox/${encodeURIComponent(id)}/read`);
}

/** 全部未读通知一键标记已读（`PUT /admin/ext/notice/inbox/read-all`） */
export async function markAllNoticesRead(): Promise<void> {
  await gatewayRequest<void>('PUT', '/admin/ext/notice/inbox/read-all');
}

/** 从个人收件箱逻辑隐藏单条通知（`PUT /admin/ext/notice/inbox/{id}/hide`） */
export async function hideNoticeItem(id: string): Promise<void> {
  await gatewayRequest<void>('PUT', `/admin/ext/notice/inbox/${encodeURIComponent(id)}/hide`);
}

/** 查询当前员工跨端专注免打扰偏好（`GET /admin/ext/notice/preferences`） */
export async function getNoticePreferences(): Promise<NoticeUserPrefVO> {
  const raw = await gatewayRequest<NoticeUserPrefVO>('GET', '/admin/ext/notice/preferences');
  const pref = normalizePreferences(raw);
  browserLastPreferences = pref;
  return pref;
}

/** 保存当前员工跨端专注免打扰偏好并同步更新 Rust 本地判定缓存（`PUT /admin/ext/notice/preferences`） */
export async function saveNoticePreferences(
  payload: NoticeUserPrefUpdateRequest,
): Promise<NoticeUserPrefVO> {
  const raw = await gatewayRequest<NoticeUserPrefVO>('PUT', '/admin/ext/notice/preferences', {
    body: payload,
  });
  const saved = normalizePreferences(raw ?? payload);
  await updateCachedNoticePreferences(saved).catch(() => {});
  return saved;
}
