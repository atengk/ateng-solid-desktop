import { invoke } from '@tauri-apps/api/core';
import { gatewayRequest } from './gateway';
import { isTauriRuntime } from './runtime';
import { normalizeDesktopApiError } from './types';

/**
 * `ext-workspace` 官方桌面扩展前后端桥接层（1:1 对齐后端 `/admin/ext/workspace/**` 与 Rust Local-First 隔离库）。
 *
 * 运行态双轨路由：
 * - Tauri 原生壳：便签 / 待办 / 片段的读写、FTS5/LIKE 检索与 `push ➔ pull` 增量同步全部走 Rust `ScopedLocalVault`；
 *   脱敏同事通讯录与 Spotlight 6 源服务端聚合检索经受控 `gatewayRequest` 走 Rust 托管网关；
 * - 纯浏览器 `28003` 预览态：便签 / 待办 / 片段自动启用在线 `sync/pull` + `sync/push` 内存镜像（完整支持长文本冲突副本、
 *   LWW 墓碑收敛与离线本地检索），脱敏通讯录与 6 源全局检索直连 Vite 同源 `/admin` 代理，无 Rust 环境亦可完整走查 UI。
 *
 * @author Ateng
 * @since 2026-12-30
 */

// ==================== 数据模型与后端 VO 1:1 契约 ====================

export type WorkspaceTodoStatus = 'TODO' | 'DOING' | 'DONE';
export type WorkspaceTodoPriority = 'LOW' | 'MEDIUM' | 'HIGH';

export interface WorkspaceNoteRecord {
  clientUid: string;
  serverId?: string | null;
  title: string;
  content: string;
  pinned: boolean;
  tags: string[];
  version: number;
  syncSeq: number;
  clientUpdatedAt: number;
  dirty: boolean;
}

export interface SaveWorkspaceNoteInput {
  clientUid?: string | null;
  title: string;
  content: string;
  pinned?: boolean;
  tags?: string[];
}

export interface WorkspaceTodoRecord {
  clientUid: string;
  serverId?: string | null;
  title: string;
  description?: string | null;
  status: WorkspaceTodoStatus;
  priority: WorkspaceTodoPriority;
  dueTime?: number | null;
  sortOrder: number;
  completedTime?: number | null;
  version: number;
  syncSeq: number;
  clientUpdatedAt: number;
  dirty: boolean;
  remindedAt?: number | null;
}

export interface SaveWorkspaceTodoInput {
  clientUid?: string | null;
  title: string;
  description?: string | null;
  status?: WorkspaceTodoStatus;
  priority?: WorkspaceTodoPriority;
  dueTime?: number | null;
  sortOrder?: number | null;
}

export interface ReorderTodoItemInput {
  clientUid: string;
  status: WorkspaceTodoStatus;
  sortOrder: number;
}

export interface WorkspaceSnippetRecord {
  clientUid: string;
  serverId?: string | null;
  title: string;
  shortcut?: string | null;
  category?: string | null;
  content: string;
  useCount: number;
  version: number;
  syncSeq: number;
  clientUpdatedAt: number;
  dirty: boolean;
}

export interface SaveWorkspaceSnippetInput {
  clientUid?: string | null;
  title: string;
  shortcut?: string | null;
  category?: string | null;
  content: string;
}

export interface WorkspaceSyncStateSnapshot {
  cursor: number;
  dirtyCount: number;
  lastSyncAt: number;
  syncing: boolean;
  lastError?: string | null;
  noteCount: number;
  todoOpenCount: number;
  snippetCount: number;
}

export interface WorkspaceConflictCopyNotice {
  originalClientUid: string;
  copyClientUid: string;
  originalTitle: string;
  copyTitle: string;
  reason: string;
}

export interface WorkspaceSyncRejectedItem {
  clientUid: string;
  entityType: string;
  errorCode?: number | null;
  errorMessage: string;
}

export interface WorkspaceSyncOutcome {
  state: WorkspaceSyncStateSnapshot;
  pushedApplied: number;
  pushedStale: number;
  pulledChanges: number;
  conflictCopies: WorkspaceConflictCopyNotice[];
  rejectedItems: WorkspaceSyncRejectedItem[];
}

export interface WorkspaceLocalSearchHit {
  entityType: 'NOTE' | 'TODO' | 'SNIPPET' | string;
  clientUid: string;
  serverId?: string | null;
  title: string;
  subtitle?: string | null;
  badge: string;
  bizUrl: string;
  snippetContent?: string | null;
}

export interface WorkspaceDueReminderPayload {
  todoClientUid: string;
  title: string;
  body: string;
  bizUrl?: string | null;
  redactedForLockscreen: boolean;
  osNotified: boolean;
}

/** 对应后端 `RecipientDeptOptionDTO`（`GET /admin/ext/workspace/directory/depts`） */
export interface WorkspaceDeptOptionVO {
  id: string;
  parentId: string;
  deptName: string;
  sort?: number | null;
  leaderUserId?: string | null;
  children: WorkspaceDeptOptionVO[];
}

/** 对应后端 `ColleagueCardDTO`（`GET /admin/ext/workspace/directory/colleagues/**`） */
export interface WorkspaceColleagueCardVO {
  userId: string;
  username: string;
  nickname: string;
  avatar?: string | null;
  gender?: string | null;
  deptId?: string | null;
  deptName?: string | null;
  postNames: string[];
  /** 已在服务端强制脱敏的手机号，零明文 PII */
  phone?: string | null;
  /** 已在服务端强制脱敏的电子邮箱，零明文 PII */
  email?: string | null;
}

export interface WorkspaceColleaguePageResult {
  records: WorkspaceColleagueCardVO[];
  total: number;
  size: number;
  current: number;
  pages: number;
}

export interface WorkspaceColleaguePageQuery {
  deptId?: string | null;
  keyword?: string | null;
  current?: number;
  size?: number;
}

/** 对应后端 `SolidGlobalSearchHit`（`GET /admin/ext/workspace/search`） */
export interface WorkspaceGlobalSearchHitVO {
  category: string;
  id: string;
  title: string;
  subtitle?: string | null;
  badge?: string | null;
  bizUrl?: string | null;
  updatedAt?: string | null;
}

/** 对应后端 `WorkspaceSearchGroupVO` */
export interface WorkspaceSearchGroupVO {
  category: string;
  order: number;
  hits: WorkspaceGlobalSearchHitVO[];
}

/** 对应后端 `WorkspaceGlobalSearchVO` */
export interface WorkspaceGlobalSearchVO {
  keyword: string;
  totalHits: number;
  groups: WorkspaceSearchGroupVO[];
  degradedCategories: string[];
}

// ==================== 纯浏览器 28003 预览态在线内存镜像 ====================

interface BrowserSyncNote extends WorkspaceNoteRecord {
  deletedLocal: boolean;
}
interface BrowserSyncTodo extends WorkspaceTodoRecord {
  deletedLocal: boolean;
}
interface BrowserSyncSnippet extends WorkspaceSnippetRecord {
  deletedLocal: boolean;
}

interface BrowserMirrorState {
  cursor: number;
  lastSyncAt: number;
  lastError: string | null;
  notes: Map<string, BrowserSyncNote>;
  todos: Map<string, BrowserSyncTodo>;
  snippets: Map<string, BrowserSyncSnippet>;
}

const browserMirror: BrowserMirrorState = {
  cursor: 0,
  lastSyncAt: 0,
  lastError: null,
  notes: new Map(),
  todos: new Map(),
  snippets: new Map(),
};

/** 复位纯浏览器预览态内存镜像（供登出、切环境与单测使用） */
export function resetBrowserWorkspaceMirror(): void {
  browserMirror.cursor = 0;
  browserMirror.lastSyncAt = 0;
  browserMirror.lastError = null;
  browserMirror.notes.clear();
  browserMirror.todos.clear();
  browserMirror.snippets.clear();
}

function genBrowserUid(prefix: 'n' | 't' | 's'): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${rand}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 格式化毫秒时间戳为后端 `yyyy-MM-dd HH:mm:ss` 本地时间字符串 */
export function formatLocalDateTime(epochMs: number): string {
  const d = new Date(epochMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 格式化毫秒时间戳为冲突副本后缀 `YYYY-MM-DD HH:mm` */
function formatConflictStamp(epochMs: number): string {
  const d = new Date(epochMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 解析后端 `yyyy-MM-dd HH:mm:ss` 为毫秒时间戳 */
export function parseServerDateTime(raw?: string | null): number | null {
  if (!raw || !raw.trim()) return null;
  const normalized = raw.trim().replace(' ', 'T');
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? null : parsed;
}

function buildBrowserConflictTitle(originalTitle: string, nowMs: number): string {
  const suffix = `（冲突副本 ${formatConflictStamp(nowMs)}）`;
  const maxPrefix = Math.max(1, 200 - suffix.length);
  const base = originalTitle.trim() || '未命名便签';
  return `${base.slice(0, maxPrefix)}${suffix}`;
}

function getBrowserSyncStateSnapshot(syncing = false): WorkspaceSyncStateSnapshot {
  let dirtyCount = 0;
  let noteCount = 0;
  let todoOpenCount = 0;
  let snippetCount = 0;
  for (const n of browserMirror.notes.values()) {
    if (n.dirty) dirtyCount += 1;
    if (!n.deletedLocal) noteCount += 1;
  }
  for (const t of browserMirror.todos.values()) {
    if (t.dirty) dirtyCount += 1;
    if (!t.deletedLocal && t.status !== 'DONE') todoOpenCount += 1;
  }
  for (const s of browserMirror.snippets.values()) {
    if (s.dirty) dirtyCount += 1;
    if (!s.deletedLocal) snippetCount += 1;
  }
  return {
    cursor: browserMirror.cursor,
    dirtyCount,
    lastSyncAt: browserMirror.lastSyncAt,
    syncing,
    lastError: browserMirror.lastError,
    noteCount,
    todoOpenCount,
    snippetCount,
  };
}

interface RawSyncChange {
  entityType: string;
  id?: string | number | null;
  clientUid: string;
  version?: number;
  syncSeq?: number | string;
  deleted?: boolean;
  clientUpdatedAt?: string | null;
  note?: { title?: string; content?: string; pinned?: boolean; tags?: string[] } | null;
  todo?: {
    title?: string;
    description?: string | null;
    status?: string;
    priority?: string;
    dueTime?: string | null;
    sortOrder?: number;
    completedTime?: string | null;
  } | null;
  snippet?: {
    title?: string;
    shortcut?: string | null;
    category?: string | null;
    content?: string;
    useCount?: number;
  } | null;
}

interface RawSyncPushItemResult {
  clientUid?: string;
  entityType?: string;
  status: string;
  errorCode?: number | null;
  errorMessage?: string | null;
  id?: string | number | null;
  version?: number;
  syncSeq?: number | string;
  serverDeleted?: boolean;
  serverRecord?: RawSyncChange | null;
}

function applyRawChangeToBrowserMirror(change: RawSyncChange, respectDirty: boolean): void {
  const entity = (change.entityType || '').toUpperCase();
  const isDeleted = Boolean(change.deleted);
  const serverId = change.id != null ? String(change.id) : null;
  const version = Number(change.version ?? 0);
  const syncSeq = Number(change.syncSeq ?? 0);
  const updatedMs = parseServerDateTime(change.clientUpdatedAt) ?? Date.now();

  if (entity === 'NOTE') {
    const existing = browserMirror.notes.get(change.clientUid);
    if (respectDirty && existing?.dirty) return;
    if (isDeleted) {
      browserMirror.notes.delete(change.clientUid);
      return;
    }
    if (!change.note) return;
    browserMirror.notes.set(change.clientUid, {
      clientUid: change.clientUid,
      serverId,
      title: change.note.title || '未命名便签',
      content: change.note.content ?? '',
      pinned: Boolean(change.note.pinned),
      tags: Array.isArray(change.note.tags) ? change.note.tags : [],
      version,
      syncSeq,
      clientUpdatedAt: updatedMs,
      dirty: false,
      deletedLocal: false,
    });
  } else if (entity === 'TODO') {
    const existing = browserMirror.todos.get(change.clientUid);
    if (isDeleted) {
      browserMirror.todos.delete(change.clientUid);
      return;
    }
    if (respectDirty && existing?.dirty) return;
    if (!change.todo) return;
    browserMirror.todos.set(change.clientUid, {
      clientUid: change.clientUid,
      serverId,
      title: change.todo.title || '未命名待办',
      description: change.todo.description ?? null,
      status: (change.todo.status as WorkspaceTodoStatus) || 'TODO',
      priority: (change.todo.priority as WorkspaceTodoPriority) || 'MEDIUM',
      dueTime: parseServerDateTime(change.todo.dueTime),
      sortOrder: Number(change.todo.sortOrder ?? 0),
      completedTime: parseServerDateTime(change.todo.completedTime),
      version,
      syncSeq,
      clientUpdatedAt: updatedMs,
      dirty: false,
      deletedLocal: false,
      remindedAt: existing?.remindedAt ?? null,
    });
  } else if (entity === 'SNIPPET') {
    const existing = browserMirror.snippets.get(change.clientUid);
    if (isDeleted) {
      browserMirror.snippets.delete(change.clientUid);
      return;
    }
    if (respectDirty && existing?.dirty) return;
    if (!change.snippet) return;
    browserMirror.snippets.set(change.clientUid, {
      clientUid: change.clientUid,
      serverId,
      title: change.snippet.title || '未命名片段',
      shortcut: change.snippet.shortcut ?? null,
      category: change.snippet.category ?? null,
      content: change.snippet.content ?? '',
      useCount: Number(change.snippet.useCount ?? 0),
      version,
      syncSeq,
      clientUpdatedAt: updatedMs,
      dirty: false,
      deletedLocal: false,
    });
  }
}

async function syncBrowserMirrorNow(): Promise<WorkspaceSyncOutcome> {
  const outcome: WorkspaceSyncOutcome = {
    state: getBrowserSyncStateSnapshot(true),
    pushedApplied: 0,
    pushedStale: 0,
    pulledChanges: 0,
    conflictCopies: [],
    rejectedItems: [],
  };

  // 1. 收集全部脏条目并按 <= 100 条分批推送
  const pushItems: Array<Record<string, unknown>> = [];
  for (const note of browserMirror.notes.values()) {
    if (!note.dirty) continue;
    pushItems.push({
      entityType: 'NOTE',
      action: note.deletedLocal ? 'DELETE' : 'UPSERT',
      ...(note.serverId ? { id: note.serverId, baseVersion: note.version } : {}),
      clientUid: note.clientUid,
      clientUpdatedAt: formatLocalDateTime(note.clientUpdatedAt),
      ...(note.deletedLocal
        ? {}
        : { title: note.title, content: note.content, pinned: note.pinned, tags: note.tags }),
    });
  }
  for (const todo of browserMirror.todos.values()) {
    if (!todo.dirty) continue;
    pushItems.push({
      entityType: 'TODO',
      action: todo.deletedLocal ? 'DELETE' : 'UPSERT',
      ...(todo.serverId ? { id: todo.serverId, baseVersion: todo.version } : {}),
      clientUid: todo.clientUid,
      clientUpdatedAt: formatLocalDateTime(todo.clientUpdatedAt),
      ...(todo.deletedLocal
        ? {}
        : {
            title: todo.title,
            description: todo.description ?? undefined,
            status: todo.status,
            priority: todo.priority,
            dueTime: todo.dueTime ? formatLocalDateTime(todo.dueTime) : undefined,
            sortOrder: todo.sortOrder,
            completedTime: todo.completedTime ? formatLocalDateTime(todo.completedTime) : undefined,
          }),
    });
  }
  for (const snip of browserMirror.snippets.values()) {
    if (!snip.dirty) continue;
    pushItems.push({
      entityType: 'SNIPPET',
      action: snip.deletedLocal ? 'DELETE' : 'UPSERT',
      ...(snip.serverId ? { id: snip.serverId, baseVersion: snip.version } : {}),
      clientUid: snip.clientUid,
      clientUpdatedAt: formatLocalDateTime(snip.clientUpdatedAt),
      ...(snip.deletedLocal
        ? {}
        : {
            title: snip.title,
            shortcut: snip.shortcut ?? undefined,
            category: snip.category ?? undefined,
            content: snip.content,
            useCount: snip.useCount,
          }),
    });
  }

  const nowMs = Date.now();
  for (let i = 0; i < pushItems.length; i += 100) {
    const chunk = pushItems.slice(i, i + 100);
    const pushResp = await gatewayRequest<{
      latestCursor?: number | string;
      results?: RawSyncPushItemResult[];
    }>('POST', '/admin/ext/workspace/sync/push', { body: { items: chunk } });

    const results = Array.isArray(pushResp?.results) ? pushResp.results : [];
    for (let idx = 0; idx < results.length; idx += 1) {
      const res = results[idx];
      if (!res) continue;
      const reqItem = chunk[idx];
      const uid = res.clientUid || String(reqItem?.clientUid ?? '');
      const entity = (res.entityType || String(reqItem?.entityType ?? '')).toUpperCase();
      const status = (res.status || '').toUpperCase();
      const wasDelete = Boolean(res.serverDeleted) || reqItem?.action === 'DELETE';

      if (status === 'APPLIED') {
        outcome.pushedApplied += 1;
        if (entity === 'NOTE') {
          if (wasDelete) {
            browserMirror.notes.delete(uid);
          } else {
            const cur = browserMirror.notes.get(uid);
            if (cur) {
              cur.serverId = res.id != null ? String(res.id) : cur.serverId;
              cur.version = Number(res.version ?? cur.version);
              cur.syncSeq = Number(res.syncSeq ?? cur.syncSeq);
              cur.dirty = false;
            }
          }
        } else if (entity === 'TODO') {
          if (wasDelete) {
            browserMirror.todos.delete(uid);
          } else {
            const cur = browserMirror.todos.get(uid);
            if (cur) {
              cur.serverId = res.id != null ? String(res.id) : cur.serverId;
              cur.version = Number(res.version ?? cur.version);
              cur.syncSeq = Number(res.syncSeq ?? cur.syncSeq);
              cur.dirty = false;
            }
          }
        } else if (entity === 'SNIPPET') {
          if (wasDelete) {
            browserMirror.snippets.delete(uid);
          } else {
            const cur = browserMirror.snippets.get(uid);
            if (cur) {
              cur.serverId = res.id != null ? String(res.id) : cur.serverId;
              cur.version = Number(res.version ?? cur.version);
              cur.syncSeq = Number(res.syncSeq ?? cur.syncSeq);
              cur.dirty = false;
            }
          }
        }
      } else if (status === 'STALE_IGNORED') {
        outcome.pushedStale += 1;
        if (res.serverDeleted) {
          if (entity === 'TODO') browserMirror.todos.delete(uid);
          else if (entity === 'SNIPPET') browserMirror.snippets.delete(uid);
          else if (entity === 'NOTE') browserMirror.notes.delete(uid);
        } else if (res.serverRecord) {
          applyRawChangeToBrowserMirror(res.serverRecord, false);
        }
      } else if (status === 'CONFLICT' && entity === 'NOTE') {
        const localBefore = browserMirror.notes.get(uid);
        const serverDeleted = Boolean(res.serverDeleted || res.serverRecord?.deleted);
        if (serverDeleted) {
          browserMirror.notes.delete(uid);
        } else if (res.serverRecord) {
          applyRawChangeToBrowserMirror(res.serverRecord, false);
        }
        if (localBefore && reqItem?.action !== 'DELETE') {
          const copyUid = genBrowserUid('n');
          const copyTitle = buildBrowserConflictTitle(localBefore.title, nowMs);
          browserMirror.notes.set(copyUid, {
            clientUid: copyUid,
            serverId: null,
            title: copyTitle,
            content: localBefore.content,
            pinned: localBefore.pinned,
            tags: [...localBefore.tags],
            version: 0,
            syncSeq: 0,
            clientUpdatedAt: nowMs,
            dirty: true,
            deletedLocal: false,
          });
          outcome.conflictCopies.push({
            originalClientUid: uid,
            copyClientUid: copyUid,
            originalTitle: localBefore.title,
            copyTitle,
            reason:
              res.errorMessage ||
              (serverDeleted
                ? '远端便签已被删除，已为您自动保留本地冲突副本'
                : '检测到多端并发编辑，已自动保留本地冲突副本'),
          });
        }
      } else if (status === 'REJECTED') {
        outcome.rejectedItems.push({
          clientUid: uid,
          entityType: entity,
          errorCode: res.errorCode ?? null,
          errorMessage: res.errorMessage || '服务端拒绝该条同步写入',
        });
      }
    }
  }

  // 2. Pull 循环拉取增量变更直至 hasMore == false
  for (let page = 0; page < 50; page += 1) {
    const pullResp = await gatewayRequest<{
      nextCursor?: number | string;
      hasMore?: boolean;
      changes?: RawSyncChange[];
    }>('POST', '/admin/ext/workspace/sync/pull', {
      body: { cursor: browserMirror.cursor, limit: 100 },
    });
    const changes = Array.isArray(pullResp?.changes) ? pullResp.changes : [];
    for (const change of changes) {
      applyRawChangeToBrowserMirror(change, true);
    }
    outcome.pulledChanges += changes.length;
    const nextCursor = Number(pullResp?.nextCursor ?? browserMirror.cursor);
    if (!Number.isNaN(nextCursor) && nextCursor > browserMirror.cursor) {
      browserMirror.cursor = nextCursor;
    }
    if (!pullResp?.hasMore || changes.length === 0) {
      break;
    }
  }

  browserMirror.lastSyncAt = nowMs;
  browserMirror.lastError = null;
  outcome.state = getBrowserSyncStateSnapshot(false);
  return outcome;
}

// ==================== 本地隔离库（或浏览器内存镜像）API ====================

/** 获取本机当前时区偏移分钟数（与 UTC 的正向差值，如 UTC+8 为 `+480`） */
export function getWorkspaceLocalTzOffsetMinutes(): number {
  return -new Date().getTimezoneOffset();
}

/** 同步本机时区偏移分钟数至 Rust 壳 */
export async function syncWorkspaceTzOffset(): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('ext_workspace_set_tz_offset', {
      tzOffsetMinutes: getWorkspaceLocalTzOffsetMinutes(),
    });
  } catch {
    // 非关键同步忽略错误
  }
}

/** 读取当前隔离库同步状态摘要 */
export async function getWorkspaceSyncState(): Promise<WorkspaceSyncStateSnapshot> {
  if (!isTauriRuntime()) {
    return getBrowserSyncStateSnapshot(false);
  }
  try {
    return await invoke<WorkspaceSyncStateSnapshot>('ext_workspace_get_state');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 执行一次完整 `push ➔ pull` 双向增量同步 */
export async function syncWorkspaceNow(): Promise<WorkspaceSyncOutcome> {
  if (!isTauriRuntime()) {
    return syncBrowserMirrorNow();
  }
  try {
    return await invoke<WorkspaceSyncOutcome>('ext_workspace_sync_now', {
      tzOffsetMinutes: getWorkspaceLocalTzOffsetMinutes(),
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

function toCleanNote(record: BrowserSyncNote): WorkspaceNoteRecord {
  return {
    clientUid: record.clientUid,
    serverId: record.serverId,
    title: record.title,
    content: record.content,
    pinned: record.pinned,
    tags: [...record.tags],
    version: record.version,
    syncSeq: record.syncSeq,
    clientUpdatedAt: record.clientUpdatedAt,
    dirty: record.dirty,
  };
}

function toCleanTodo(record: BrowserSyncTodo): WorkspaceTodoRecord {
  return {
    clientUid: record.clientUid,
    serverId: record.serverId,
    title: record.title,
    description: record.description,
    status: record.status,
    priority: record.priority,
    dueTime: record.dueTime,
    sortOrder: record.sortOrder,
    completedTime: record.completedTime,
    version: record.version,
    syncSeq: record.syncSeq,
    clientUpdatedAt: record.clientUpdatedAt,
    dirty: record.dirty,
    remindedAt: record.remindedAt,
  };
}

function toCleanSnippet(record: BrowserSyncSnippet): WorkspaceSnippetRecord {
  return {
    clientUid: record.clientUid,
    serverId: record.serverId,
    title: record.title,
    shortcut: record.shortcut,
    category: record.category,
    content: record.content,
    useCount: record.useCount,
    version: record.version,
    syncSeq: record.syncSeq,
    clientUpdatedAt: record.clientUpdatedAt,
    dirty: record.dirty,
  };
}

/** 查询本地便签（原生壳自动按 >=3 字符走 FTS5 trigram、1~2 字符走 LIKE） */
export async function listWorkspaceNotes(
  keyword?: string,
  tag?: string,
): Promise<WorkspaceNoteRecord[]> {
  if (!isTauriRuntime()) {
    const q = (keyword ?? '').trim().toLowerCase();
    const tagFilter = (tag ?? '').trim();
    return Array.from(browserMirror.notes.values())
      .filter((n) => !n.deletedLocal)
      .filter((n) => {
        if (q && !`${n.title}\n${n.content}`.toLowerCase().includes(q)) return false;
        if (tagFilter && !n.tags.includes(tagFilter)) return false;
        return true;
      })
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.clientUpdatedAt - a.clientUpdatedAt)
      .map(toCleanNote);
  }
  try {
    return await invoke<WorkspaceNoteRecord[]>('ext_workspace_list_notes', {
      keyword: keyword?.trim() || null,
      tag: tag?.trim() || null,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 保存本地便签并标脏 */
export async function saveWorkspaceNote(
  input: SaveWorkspaceNoteInput,
): Promise<WorkspaceNoteRecord> {
  if (!isTauriRuntime()) {
    const now = Date.now();
    const uid = input.clientUid?.trim() || genBrowserUid('n');
    const existing = browserMirror.notes.get(uid);
    const record: BrowserSyncNote = {
      clientUid: uid,
      serverId: existing?.serverId ?? null,
      title: input.title.trim(),
      content: input.content,
      pinned: Boolean(input.pinned),
      tags: Array.from(new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))).slice(
        0,
        10,
      ),
      version: existing?.version ?? 0,
      syncSeq: existing?.syncSeq ?? 0,
      clientUpdatedAt: now,
      dirty: true,
      deletedLocal: false,
    };
    browserMirror.notes.set(uid, record);
    return toCleanNote(record);
  }
  try {
    return await invoke<WorkspaceNoteRecord>('ext_workspace_save_note', { input });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 删除本地便签 */
export async function deleteWorkspaceNote(clientUid: string): Promise<boolean> {
  if (!isTauriRuntime()) {
    const existing = browserMirror.notes.get(clientUid);
    if (!existing) return false;
    if (!existing.serverId && existing.syncSeq === 0) {
      browserMirror.notes.delete(clientUid);
    } else {
      existing.deletedLocal = true;
      existing.dirty = true;
      existing.clientUpdatedAt = Date.now();
    }
    return true;
  }
  try {
    return await invoke<boolean>('ext_workspace_delete_note', { clientUid });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 查询本地待办列表 */
export async function listWorkspaceTodos(
  keyword?: string,
  status?: WorkspaceTodoStatus,
): Promise<WorkspaceTodoRecord[]> {
  if (!isTauriRuntime()) {
    const q = (keyword ?? '').trim().toLowerCase();
    return Array.from(browserMirror.todos.values())
      .filter((t) => !t.deletedLocal)
      .filter((t) => {
        if (status && t.status !== status) return false;
        if (q && !`${t.title} ${t.description ?? ''}`.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => a.sortOrder - b.sortOrder || b.clientUpdatedAt - a.clientUpdatedAt)
      .map(toCleanTodo);
  }
  try {
    return await invoke<WorkspaceTodoRecord[]>('ext_workspace_list_todos', {
      keyword: keyword?.trim() || null,
      status: status ?? null,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 保存本地待办并标脏 */
export async function saveWorkspaceTodo(
  input: SaveWorkspaceTodoInput,
): Promise<WorkspaceTodoRecord> {
  if (!isTauriRuntime()) {
    const now = Date.now();
    const uid = input.clientUid?.trim() || genBrowserUid('t');
    const existing = browserMirror.todos.get(uid);
    const nextStatus = input.status ?? existing?.status ?? 'TODO';
    const record: BrowserSyncTodo = {
      clientUid: uid,
      serverId: existing?.serverId ?? null,
      title: input.title.trim(),
      description: input.description?.trim() || null,
      status: nextStatus,
      priority: input.priority ?? existing?.priority ?? 'MEDIUM',
      dueTime: input.dueTime !== undefined ? input.dueTime : (existing?.dueTime ?? null),
      sortOrder: input.sortOrder ?? existing?.sortOrder ?? browserMirror.todos.size * 10,
      completedTime:
        nextStatus === 'DONE' ? (existing?.completedTime ?? now) : null,
      version: existing?.version ?? 0,
      syncSeq: existing?.syncSeq ?? 0,
      clientUpdatedAt: now,
      dirty: true,
      deletedLocal: false,
      remindedAt: existing?.dueTime === input.dueTime ? (existing?.remindedAt ?? null) : null,
    };
    browserMirror.todos.set(uid, record);
    return toCleanTodo(record);
  }
  try {
    return await invoke<WorkspaceTodoRecord>('ext_workspace_save_todo', { input });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 批量重排待办列与排序权重 */
export async function reorderWorkspaceTodos(updates: ReorderTodoItemInput[]): Promise<number> {
  if (!isTauriRuntime()) {
    const now = Date.now();
    let affected = 0;
    for (const u of updates) {
      const existing = browserMirror.todos.get(u.clientUid);
      if (!existing || existing.deletedLocal) continue;
      existing.status = u.status;
      existing.sortOrder = u.sortOrder;
      existing.completedTime = u.status === 'DONE' ? (existing.completedTime ?? now) : null;
      existing.clientUpdatedAt = now;
      existing.dirty = true;
      affected += 1;
    }
    return affected;
  }
  try {
    return await invoke<number>('ext_workspace_reorder_todos', { updates });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 删除本地待办 */
export async function deleteWorkspaceTodo(clientUid: string): Promise<boolean> {
  if (!isTauriRuntime()) {
    const existing = browserMirror.todos.get(clientUid);
    if (!existing) return false;
    if (!existing.serverId && existing.syncSeq === 0) {
      browserMirror.todos.delete(clientUid);
    } else {
      existing.deletedLocal = true;
      existing.dirty = true;
      existing.clientUpdatedAt = Date.now();
    }
    return true;
  }
  try {
    return await invoke<boolean>('ext_workspace_delete_todo', { clientUid });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 查询本地常用文本片段列表 */
export async function listWorkspaceSnippets(
  keyword?: string,
  category?: string,
): Promise<WorkspaceSnippetRecord[]> {
  if (!isTauriRuntime()) {
    const q = (keyword ?? '').trim().toLowerCase();
    const cat = (category ?? '').trim();
    return Array.from(browserMirror.snippets.values())
      .filter((s) => !s.deletedLocal)
      .filter((s) => {
        if (cat && s.category !== cat) return false;
        if (q && !`${s.title} ${s.shortcut ?? ''} ${s.content}`.toLowerCase().includes(q)) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.useCount - a.useCount || b.clientUpdatedAt - a.clientUpdatedAt)
      .map(toCleanSnippet);
  }
  try {
    return await invoke<WorkspaceSnippetRecord[]>('ext_workspace_list_snippets', {
      keyword: keyword?.trim() || null,
      category: category?.trim() || null,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 保存本地常用文本片段并标脏 */
export async function saveWorkspaceSnippet(
  input: SaveWorkspaceSnippetInput,
): Promise<WorkspaceSnippetRecord> {
  if (!isTauriRuntime()) {
    const now = Date.now();
    const uid = input.clientUid?.trim() || genBrowserUid('s');
    const existing = browserMirror.snippets.get(uid);
    const record: BrowserSyncSnippet = {
      clientUid: uid,
      serverId: existing?.serverId ?? null,
      title: input.title.trim(),
      shortcut: input.shortcut?.trim() || null,
      category: input.category?.trim() || null,
      content: input.content,
      useCount: existing?.useCount ?? 0,
      version: existing?.version ?? 0,
      syncSeq: existing?.syncSeq ?? 0,
      clientUpdatedAt: now,
      dirty: true,
      deletedLocal: false,
    };
    browserMirror.snippets.set(uid, record);
    return toCleanSnippet(record);
  }
  try {
    return await invoke<WorkspaceSnippetRecord>('ext_workspace_save_snippet', { input });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 复制常用片段到系统剪贴板并累加本地使用次数 */
export async function copyWorkspaceSnippet(clientUid: string): Promise<WorkspaceSnippetRecord> {
  if (!isTauriRuntime()) {
    const existing = browserMirror.snippets.get(clientUid);
    if (!existing || existing.deletedLocal) {
      throw new Error('目标文本片段不存在或已删除');
    }
    existing.useCount += 1;
    existing.clientUpdatedAt = Date.now();
    existing.dirty = true;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(existing.content).catch(() => {});
    }
    return toCleanSnippet(existing);
  }
  try {
    return await invoke<WorkspaceSnippetRecord>('ext_workspace_use_snippet', { clientUid });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 删除本地常用文本片段 */
export async function deleteWorkspaceSnippet(clientUid: string): Promise<boolean> {
  if (!isTauriRuntime()) {
    const existing = browserMirror.snippets.get(clientUid);
    if (!existing) return false;
    if (!existing.serverId && existing.syncSeq === 0) {
      browserMirror.snippets.delete(clientUid);
    } else {
      existing.deletedLocal = true;
      existing.dirty = true;
      existing.clientUpdatedAt = Date.now();
    }
    return true;
  }
  try {
    return await invoke<boolean>('ext_workspace_delete_snippet', { clientUid });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** Spotlight 离线本地隔离库检索（便签 + 待办 + 片段） */
export async function searchLocalWorkspace(
  keyword: string,
  limit = 5,
): Promise<WorkspaceLocalSearchHit[]> {
  const trimmed = keyword.trim();
  if (!trimmed) return [];
  if (!isTauriRuntime()) {
    const [notes, todos, snippets] = await Promise.all([
      listWorkspaceNotes(trimmed),
      listWorkspaceTodos(trimmed),
      listWorkspaceSnippets(trimmed),
    ]);
    const hits: WorkspaceLocalSearchHit[] = [];
    for (const n of notes.slice(0, limit)) {
      hits.push({
        entityType: 'NOTE',
        clientUid: n.clientUid,
        serverId: n.serverId,
        title: n.title,
        subtitle: n.pinned ? '置顶便签' : '本地便签',
        badge: '便签',
        bizUrl: `/ext/workspace?tab=notes&id=${n.serverId ?? n.clientUid}`,
      });
    }
    for (const t of todos.slice(0, limit)) {
      hits.push({
        entityType: 'TODO',
        clientUid: t.clientUid,
        serverId: t.serverId,
        title: t.title,
        subtitle: `${t.status} · ${t.priority}`,
        badge: '待办',
        bizUrl: `/ext/workspace?tab=todos&id=${t.serverId ?? t.clientUid}`,
      });
    }
    for (const s of snippets.slice(0, limit)) {
      hits.push({
        entityType: 'SNIPPET',
        clientUid: s.clientUid,
        serverId: s.serverId,
        title: s.title,
        subtitle: [s.shortcut, s.category, '回车直接复制'].filter(Boolean).join(' · '),
        badge: '片段',
        bizUrl: `/ext/workspace?tab=snippets&id=${s.serverId ?? s.clientUid}`,
        snippetContent: s.content,
      });
    }
    return hits;
  }
  try {
    return await invoke<WorkspaceLocalSearchHit[]>('ext_workspace_search_local', {
      keyword: trimmed,
      limit,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

// ==================== 脱敏同事通讯录 & Spotlight 6 源服务端聚合检索 ====================

/** 拉取归属租户启用部门树轻量选项 `GET /admin/ext/workspace/directory/depts` */
export async function listWorkspaceDirectoryDepts(): Promise<WorkspaceDeptOptionVO[]> {
  const data = await gatewayRequest<WorkspaceDeptOptionVO[]>(
    'GET',
    '/admin/ext/workspace/directory/depts',
  );
  return Array.isArray(data) ? data : [];
}

/** 分页查询归属租户在职未删脱敏同事卡片 `GET /admin/ext/workspace/directory/colleagues/page` */
export async function pageWorkspaceColleagues(
  query: WorkspaceColleaguePageQuery = {},
): Promise<WorkspaceColleaguePageResult> {
  const params = new URLSearchParams();
  if (query.deptId) params.set('deptId', query.deptId);
  if (query.keyword && query.keyword.trim()) params.set('keyword', query.keyword.trim());
  params.set('current', String(query.current ?? 1));
  params.set('size', String(query.size ?? 20));
  const data = await gatewayRequest<WorkspaceColleaguePageResult>(
    'GET',
    `/admin/ext/workspace/directory/colleagues/page?${params.toString()}`,
  );
  return {
    records: Array.isArray(data?.records) ? data.records : [],
    total: Number(data?.total ?? 0),
    size: Number(data?.size ?? query.size ?? 20),
    current: Number(data?.current ?? query.current ?? 1),
    pages: Number(data?.pages ?? 0),
  };
}

/** 查询归属租户单个在职同事脱敏详情 `GET /admin/ext/workspace/directory/colleagues/{userId}` */
export async function getWorkspaceColleagueDetail(
  userId: string,
): Promise<WorkspaceColleagueCardVO> {
  const cleanId = userId.trim();
  if (!/^\d+$/.test(cleanId)) {
    throw new Error('同事编号非法');
  }
  return gatewayRequest<WorkspaceColleagueCardVO>(
    'GET',
    `/admin/ext/workspace/directory/colleagues/${cleanId}`,
  );
}

/** Spotlight 全局 6 源聚合检索 `GET /admin/ext/workspace/search` */
export async function searchWorkspaceGlobal(
  keyword: string,
  options?: { categories?: string[]; limit?: number },
): Promise<WorkspaceGlobalSearchVO> {
  const trimmed = keyword.trim();
  if (!trimmed) {
    return { keyword: '', totalHits: 0, groups: [], degradedCategories: [] };
  }
  const params = new URLSearchParams();
  params.set('keyword', trimmed.slice(0, 100));
  if (options?.categories && options.categories.length > 0) {
    params.set('categories', options.categories.join(','));
  }
  if (options?.limit) {
    params.set('limit', String(Math.max(1, Math.min(10, options.limit))));
  }
  const data = await gatewayRequest<WorkspaceGlobalSearchVO>(
    'GET',
    `/admin/ext/workspace/search?${params.toString()}`,
  );
  return {
    keyword: data?.keyword ?? trimmed,
    totalHits: Number(data?.totalHits ?? 0),
    groups: Array.isArray(data?.groups) ? data.groups : [],
    degradedCategories: Array.isArray(data?.degradedCategories) ? data.degradedCategories : [],
  };
}

/** 将纯文本安全写入系统剪贴板（兼容浏览器预览与原生桌面） */
export async function copyPlainTextToClipboard(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  if (isTauriRuntime()) {
    await invoke('plugin:clipboard-manager|write_text', { text });
  }
}
