import { invoke } from '@tauri-apps/api/core';
import type { UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';
import { gatewayRequest } from './gateway';
import { isTauriRuntime } from './runtime';
import { DesktopApiException, normalizeDesktopApiError } from './types';

/**
 * `ext-file` 桌面 500 MB 断点快传、截屏一键出链、我的快传与受控外链桥接层。
 *
 * 严格约束：
 * 1. 所有 `@tauri-apps/*` 原生调用（文件选择框、原生拖拽路径事件、剪贴板写入与 Rust 传输命令）均收口于本文件；
 * 2. 零明文令牌入 WebView：预签名上传与下载全部由 Rust 隔离客户端执行，前端仅消费任务快照与业务元数据；
 * 3. 纯浏览器 28003 预览态下，我的快传分页、删除、创建/查询/撤销受控外链及现签下载均真实可用，
 *    依赖本地文件系统路径的 500 MB 断点快传与截屏出链给出清晰中文降级引导。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export type FileUploadTaskStatus =
  | 'QUEUED'
  | 'HASHING'
  | 'UPLOADING'
  | 'PAUSED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'NEEDS_REBUILD'
  | string;

/** Rust 隔离库 `file_upload_tasks` 断点上传任务快照 */
export interface FileUploadTaskRecord {
  taskId: string;
  localPath: string;
  fileName: string;
  fileSize: number;
  fileMtime: number;
  contentSha256?: string | null;
  uploadToken?: string | null;
  uploadMode?: string | null;
  chunkSize?: number | null;
  totalParts: number;
  uploadedParts: number[];
  status: FileUploadTaskStatus;
  errorMessage?: string | null;
  resultFileId?: string | null;
  instantUploaded: boolean;
  progressPercent: number;
  createdAt: number;
  updatedAt: number;
}

/** 截屏标注「一键快传并复制外链」返回结果 */
export interface CaptureQuickShareResult {
  fileId: string;
  fileName: string;
  shareId: string;
  shareCode: string;
  shareUrl: string;
  expireTime?: string | null;
}

/** 个人快传文件本机下载并定位/直开结果 */
export interface PersonalFileDownloadResult {
  fileId: string;
  fileName: string;
  localPath?: string | null;
  byteSize: number;
  revealedInDir: boolean;
  browserDownloadUrl?: string | null;
}

/** 个人快传文件列表项（与后端 `ExtFileVO` 1:1 对齐） */
export interface ExtFileVO {
  id: string;
  originalName: string;
  fileExt?: string | null;
  fileCategory?: string | null;
  contentType?: string | null;
  fileSize: number;
  accessLevel?: string | null;
  contentSha256?: string | null;
  bizScope?: string | null;
  createTime?: string | null;
}

/** 文件现签访问地址（与后端 `FileAccessUrlVO` 1:1 对齐） */
export interface FileAccessUrlVO {
  id: string;
  url: string;
  urlType?: string | null;
  disposition?: string | null;
  expireAt?: string | null;
}

/** 我的受控外链视图（与后端 `FileShareVO` 1:1 对齐，创建人本人可见 `extractCode`） */
export interface FileShareVO {
  id: string;
  fileId: string;
  originalName: string;
  fileSize: number;
  fileExt?: string | null;
  bizScope?: string | null;
  fileDeleted: boolean;
  shareCode: string;
  hasExtractCode: boolean;
  extractCode?: string | null;
  expireTime?: string | null;
  maxDownloads?: number | null;
  downloadCount: number;
  status: 'ACTIVE' | 'REVOKED' | string;
  revokedTime?: string | null;
  createTime?: string | null;
}

export interface FilePageResult<T> {
  records: T[];
  total: number;
  size: number;
  current: number;
  pages: number;
}

export interface FilePageQuery {
  current?: number;
  size?: number;
  originalName?: string;
  fileCategory?: string;
  bizScope?: string;
}

export interface FileSharePageQuery {
  current?: number;
  size?: number;
  status?: string;
  originalName?: string;
  shareCode?: string;
}

export interface CreateFileShareInput {
  fileId: string;
  expireDays?: number | null;
  permanent?: boolean;
  extractCode?: string | null;
  maxDownloads?: number | null;
}

const FILE_MY_BASE = '/admin/ext/file/my';

function normalizeExtFile(raw: ExtFileVO): ExtFileVO {
  return {
    ...raw,
    id: String(raw.id ?? ''),
    fileSize: Number(raw.fileSize ?? 0),
  };
}

function normalizeFileShare(raw: FileShareVO): FileShareVO {
  return {
    ...raw,
    id: String(raw.id ?? ''),
    fileId: String(raw.fileId ?? ''),
    fileSize: Number(raw.fileSize ?? 0),
    fileDeleted: Boolean(raw.fileDeleted),
    hasExtractCode: Boolean(raw.hasExtractCode),
    downloadCount: Number(raw.downloadCount ?? 0),
    maxDownloads: raw.maxDownloads != null ? Number(raw.maxDownloads) : null,
  };
}

function normalizePage<T>(
  raw: Partial<FilePageResult<T>> | null | undefined,
  mapper: (row: T) => T,
  fallbackCurrent: number,
  fallbackSize: number,
): FilePageResult<T> {
  const records = Array.isArray(raw?.records) ? raw.records.map(mapper) : [];
  return {
    records,
    total: Number(raw?.total ?? records.length),
    size: Number(raw?.size ?? fallbackSize),
    current: Number(raw?.current ?? fallbackCurrent),
    pages: Math.max(1, Number(raw?.pages ?? 1)),
  };
}

// ==================== 工具函数：公开外链构造、体积格式化与剪贴板 ====================

/**
 * 构造与双轨管理端 1:1 对齐的公开外链提取地址：`<apiBaseUrl>/public/ext/file/share/{shareCode}`。
 */
export function buildPublicFileShareUrl(apiBaseUrl: string, shareCode: string): string {
  const base = apiBaseUrl.trim().replace(/\/+$/, '');
  const code = shareCode.trim();
  if (!base) {
    return `/public/ext/file/share/${code}`;
  }
  return `${base}/public/ext/file/share/${code}`;
}

/** 将字节数格式化为易读体积文本 */
export function formatFileSize(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  if (safe < 1024 * 1024 * 1024) return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
  return `${(safe / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** 将公开外链地址或提取码写入系统剪贴板（独立于其他扩展，兼容纯浏览器预览态） */
export async function copyFileShareText(text: string): Promise<void> {
  if (isTauriRuntime()) {
    await writeText(text);
    return;
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  throw new Error('当前运行环境不支持直接写入系统剪贴板');
}

// ==================== Rust 500 MB 断点快传队列与原生文件选择 / 拖拽 ====================

export async function listFileUploadTasks(): Promise<FileUploadTaskRecord[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  try {
    const rows = await invoke<FileUploadTaskRecord[]>('ext_file_list_upload_tasks');
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

export async function enqueueFileUploads(paths: string[]): Promise<FileUploadTaskRecord[]> {
  const cleaned = paths.map((p) => p.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    return [];
  }
  if (!isTauriRuntime()) {
    throw new DesktopApiException({
      kind: 'Business',
      code: 400,
      msg: '纯浏览器预览模式无法读取本机文件路径，请在 Tauri 原生桌面客户端中使用 500 MB 断点快传。',
    });
  }
  try {
    const rows = await invoke<FileUploadTaskRecord[]>('ext_file_enqueue_uploads', {
      paths: cleaned,
    });
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

export async function pauseFileUpload(taskId: string): Promise<FileUploadTaskRecord> {
  if (!isTauriRuntime()) {
    throw new DesktopApiException({
      kind: 'Business',
      code: 400,
      msg: '当前为浏览器预览态，无本地断点上传任务可暂停。',
    });
  }
  try {
    return await invoke<FileUploadTaskRecord>('ext_file_pause_upload', { taskId });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

export async function resumeFileUpload(taskId: string): Promise<FileUploadTaskRecord> {
  if (!isTauriRuntime()) {
    throw new DesktopApiException({
      kind: 'Business',
      code: 400,
      msg: '当前为浏览器预览态，无本地断点上传任务可续传。',
    });
  }
  try {
    return await invoke<FileUploadTaskRecord>('ext_file_resume_upload', { taskId });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

export async function rebuildFileUpload(taskId: string): Promise<FileUploadTaskRecord> {
  if (!isTauriRuntime()) {
    throw new DesktopApiException({
      kind: 'Business',
      code: 400,
      msg: '当前为浏览器预览态，无本地断点上传任务可重建。',
    });
  }
  try {
    return await invoke<FileUploadTaskRecord>('ext_file_rebuild_upload', { taskId });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

export async function cancelFileUpload(taskId: string): Promise<FileUploadTaskRecord> {
  if (!isTauriRuntime()) {
    throw new DesktopApiException({
      kind: 'Business',
      code: 400,
      msg: '当前为浏览器预览态，无本地断点上传任务可取消。',
    });
  }
  try {
    return await invoke<FileUploadTaskRecord>('ext_file_cancel_upload', { taskId });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

export async function removeFileUploadTask(taskId: string): Promise<boolean> {
  if (!isTauriRuntime()) {
    return false;
  }
  try {
    return await invoke<boolean>('ext_file_remove_upload_task', { taskId });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/**
 * 截屏标注一键快传并复制 7 天无提取码受控外链（Rust 落盘隔离库 `temp/` -> 快传 -> 建外链 -> 写剪贴板 -> 立删临时图）。
 */
export async function captureQuickSharePng(
  pngBytes: Uint8Array,
): Promise<CaptureQuickShareResult> {
  if (!isTauriRuntime()) {
    throw new DesktopApiException({
      kind: 'Business',
      code: 400,
      msg: '截屏一键快传并复制外链仅支持 Tauri 原生桌面客户端。',
    });
  }
  try {
    return await invoke<CaptureQuickShareResult>('ext_file_capture_quick_share', {
      pngBytes: Array.from(pngBytes),
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/**
 * 打开系统原生多选文件对话框供 500 MB 断点快传入队（纯浏览器态返回空数组并由视图给出温和提示）。
 */
export async function pickLocalFilesForUpload(): Promise<string[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  const picked = await openFileDialog({
    title: '选择要快传的本地文件（单文件最大 500 MB）',
    multiple: true,
    directory: false,
  });
  if (!picked) {
    return [];
  }
  if (Array.isArray(picked)) {
    return picked.map((p) => String(p).trim()).filter(Boolean);
  }
  const single = String(picked).trim();
  return single ? [single] : [];
}

/**
 * 监听 Tauri 原生文件拖放路径事件（直接获取系统绝对路径交给 Rust 流式读取，绝不经 WebView FileReader 加载 500 MB 进内存）。
 * 内置 `cancelled` 异步清理守卫，完全兼容 React 19 `StrictMode`。
 */
export function subscribeNativeFileDrop(
  onDropPaths: (paths: string[]) => void,
  onHoverChange?: (hovering: boolean) => void,
): () => void {
  if (!isTauriRuntime()) {
    return () => {};
  }
  let cancelled = false;
  let unlisten: UnlistenFn | null = null;

  const safeDispose = (dispose: UnlistenFn | null) => {
    if (!dispose) {
      return;
    }
    try {
      const result = dispose() as unknown;
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch(() => {
          // 窗口销毁或测试环境清理阶段可能已卸载事件插件，忽略收尾异常
        });
      }
    } catch {
      // 忽略卸载阶段的瞬态清理错误
    }
  };

  void getCurrentWebview()
    .onDragDropEvent((event) => {
      if (cancelled) return;
      const payload = event.payload;
      if (payload.type === 'enter') {
        onHoverChange?.(true);
      } else if (payload.type === 'leave') {
        onHoverChange?.(false);
      } else if (payload.type === 'drop') {
        onHoverChange?.(false);
        const validPaths = payload.paths.map((p) => p.trim()).filter(Boolean);
        if (validPaths.length > 0) {
          onDropPaths(validPaths);
        }
      }
    })
    .then((dispose) => {
      if (cancelled) {
        safeDispose(dispose);
      } else {
        unlisten = dispose;
      }
    })
    .catch(() => {
      // 测试 Mock 或无 Webview 窗口句柄时静默忽略
    });

  return () => {
    cancelled = true;
    if (unlisten) {
      safeDispose(unlisten);
      unlisten = null;
    }
  };
}

// ==================== 个人快传文件与受控外链 HTTP 契约（Tauri / 浏览器 28003 双态可用） ====================

export async function pageMyPersonalFiles(
  query: FilePageQuery = {},
): Promise<FilePageResult<ExtFileVO>> {
  const current = query.current ?? 1;
  const size = query.size ?? 20;
  const params = new URLSearchParams({
    current: String(current),
    size: String(size),
    bizScope: query.bizScope?.trim() || 'PERSONAL_DROP',
  });
  if (query.originalName?.trim()) params.set('originalName', query.originalName.trim());
  if (query.fileCategory?.trim()) params.set('fileCategory', query.fileCategory.trim());

  const raw = await gatewayRequest<Partial<FilePageResult<ExtFileVO>>>(
    'GET',
    `${FILE_MY_BASE}/page?${params.toString()}`,
  );
  return normalizePage(raw, normalizeExtFile, current, size);
}

export async function getMyFileAccessUrl(
  fileId: string,
  disposition: 'attachment' | 'inline' = 'attachment',
): Promise<FileAccessUrlVO> {
  const raw = await gatewayRequest<FileAccessUrlVO>(
    'GET',
    `${FILE_MY_BASE}/${encodeURIComponent(fileId.trim())}/access-url?disposition=${disposition}`,
  );
  return {
    ...raw,
    id: String(raw.id ?? fileId),
  };
}

export async function downloadPersonalFileNative(
  fileId: string,
  fileName?: string | null,
  openAfterDownload = false,
): Promise<PersonalFileDownloadResult> {
  if (!isTauriRuntime()) {
    const access = await getMyFileAccessUrl(fileId, 'attachment');
    return {
      fileId: access.id,
      fileName: fileName?.trim() || `file-${fileId}`,
      localPath: null,
      byteSize: 0,
      revealedInDir: false,
      browserDownloadUrl: access.url,
    };
  }
  try {
    return await invoke<PersonalFileDownloadResult>('ext_file_download_personal', {
      fileId: fileId.trim(),
      fileName: fileName?.trim() || null,
      openAfterDownload,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

export async function deleteMyPersonalFiles(ids: string[]): Promise<void> {
  const cleaned = ids.map((id) => id.trim()).filter(Boolean);
  if (cleaned.length === 0) return;
  await gatewayRequest<void>('DELETE', `${FILE_MY_BASE}/${cleaned.map(encodeURIComponent).join(',')}`);
}

export async function createMyFileShare(input: CreateFileShareInput): Promise<FileShareVO> {
  const payload: Record<string, unknown> = {
    fileId: input.fileId.trim(),
  };
  if (input.permanent) {
    payload.permanent = true;
  } else if (input.expireDays != null) {
    payload.expireDays = input.expireDays;
  }
  const code = input.extractCode?.trim();
  if (code) {
    payload.extractCode = code;
  }
  if (input.maxDownloads != null && input.maxDownloads > 0) {
    payload.maxDownloads = input.maxDownloads;
  }
  const raw = await gatewayRequest<FileShareVO>('POST', `${FILE_MY_BASE}/shares`, {
    body: payload,
  });
  return normalizeFileShare(raw);
}

export async function pageMyFileShares(
  query: FileSharePageQuery = {},
): Promise<FilePageResult<FileShareVO>> {
  const current = query.current ?? 1;
  const size = query.size ?? 20;
  const params = new URLSearchParams({
    current: String(current),
    size: String(size),
  });
  if (query.status?.trim()) params.set('status', query.status.trim());
  if (query.originalName?.trim()) params.set('originalName', query.originalName.trim());
  if (query.shareCode?.trim()) params.set('shareCode', query.shareCode.trim());

  const raw = await gatewayRequest<Partial<FilePageResult<FileShareVO>>>(
    'GET',
    `${FILE_MY_BASE}/shares/page?${params.toString()}`,
  );
  return normalizePage(raw, normalizeFileShare, current, size);
}

export async function revokeMyFileShare(shareId: string): Promise<void> {
  await gatewayRequest<void>(
    'PUT',
    `${FILE_MY_BASE}/shares/${encodeURIComponent(shareId.trim())}/revoke`,
  );
}
