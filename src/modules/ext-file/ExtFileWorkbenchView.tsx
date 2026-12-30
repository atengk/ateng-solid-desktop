import {
  ArrowDownUp,
  Ban,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  FolderUp,
  KeyRound,
  Link2,
  RefreshCw,
  Search,
  Share2,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { toast } from 'sonner';
import {
  buildPublicFileShareUrl,
  copyFileShareText,
  deleteMyPersonalFiles,
  downloadPersonalFileNative,
  formatFileSize,
  isTauriRuntime,
  normalizeDesktopApiError,
  openSafeExternalUrl,
  pageMyFileShares,
  pageMyPersonalFiles,
  pickLocalFilesForUpload,
  revokeMyFileShare,
  subscribeNativeFileDrop,
  type ExtFileVO,
  type FileShareVO,
} from '@/bridge';
import { useShellStore } from '@/core/state/shell-store';
import { ExtFileShareModal } from './ExtFileShareModal';
import { isActiveUploadStatus, useExtFileStore } from './ext-file-store';

/**
 * `ext-file` 独立主导航工作台视图（`/main/file` · 「快传与外链」双页签）：
 * - 页签 1「我的快传」：原生拖拽快传区（Rust 500 MB 流式断点快传）、个人文件分页、下载/系统直开、创建受控外链与删除；
 * - 页签 2「我的外链」：查看本人创建外链、显示本人提取码、一键复制 `<apiBaseUrl>/public/ext/file/share/{shareCode}` 与撤销外链。
 *
 * @author Ateng
 * @since 2026-12-30
 */

type WorkbenchTab = 'files' | 'shares';

export function ExtFileWorkbenchView() {
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab: WorkbenchTab = searchParams.get('tab') === 'shares' ? 'shares' : 'files';

  const profiles = useShellStore((s) => s.profiles);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const openDrawer = useShellStore((s) => s.openDrawer);
  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;
  const apiBaseUrl = activeProfile?.apiBaseUrl ?? '';

  const uploadTasks = useExtFileStore((s) => s.uploadTasks);
  const completedRevision = useExtFileStore((s) => s.completedRevision);
  const enqueuePaths = useExtFileStore((s) => s.enqueuePaths);

  const activeUploadCount = uploadTasks.filter((t) => isActiveUploadStatus(t.status)).length;
  const pausedCount = uploadTasks.filter((t) => t.status === 'PAUSED').length;
  const tauriMode = isTauriRuntime();

  // Tab 1: 我的快传文件状态
  const [files, setFiles] = useState<ExtFileVO[]>([]);
  const [filesTotal, setFilesTotal] = useState(0);
  const [filesPage, setFilesPage] = useState(1);
  const [filesPages, setFilesPages] = useState(1);
  const [fileKeyword, setFileKeyword] = useState('');
  const [fileCategory, setFileCategory] = useState('');
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [dragHovering, setDragHovering] = useState(false);
  const [shareTargetFile, setShareTargetFile] = useState<ExtFileVO | null>(null);
  const [busyFileId, setBusyFileId] = useState<string | null>(null);

  // Tab 2: 我的外链状态
  const [shares, setShares] = useState<FileShareVO[]>([]);
  const [sharesTotal, setSharesTotal] = useState(0);
  const [sharesPage, setSharesPage] = useState(1);
  const [sharesPages, setSharesPages] = useState(1);
  const [shareStatus, setShareStatus] = useState('');
  const [shareKeyword, setShareKeyword] = useState('');
  const [loadingShares, setLoadingShares] = useState(false);
  const [visibleCodes, setVisibleCodes] = useState<Record<string, boolean>>({});
  const [busyShareId, setBusyShareId] = useState<string | null>(null);

  const switchTab = (next: WorkbenchTab) => {
    setSearchParams(next === 'shares' ? { tab: 'shares' } : {}, { replace: true });
  };

  const fetchPersonalFiles = useCallback(
    async (page = filesPage) => {
      setLoadingFiles(true);
      try {
        const res = await pageMyPersonalFiles({
          current: page,
          size: 15,
          originalName: fileKeyword.trim() || undefined,
          fileCategory: fileCategory || undefined,
          bizScope: 'PERSONAL_DROP',
        });
        setFiles(res.records);
        setFilesTotal(res.total);
        setFilesPage(res.current);
        setFilesPages(res.pages);
      } catch (err) {
        toast.error(normalizeDesktopApiError(err).msg);
      } finally {
        setLoadingFiles(false);
      }
    },
    [filesPage, fileKeyword, fileCategory],
  );

  const fetchMyShares = useCallback(
    async (page = sharesPage) => {
      setLoadingShares(true);
      try {
        const res = await pageMyFileShares({
          current: page,
          size: 15,
          status: shareStatus || undefined,
          originalName: shareKeyword.trim() || undefined,
        });
        setShares(res.records);
        setSharesTotal(res.total);
        setSharesPage(res.current);
        setSharesPages(res.pages);
      } catch (err) {
        toast.error(normalizeDesktopApiError(err).msg);
      } finally {
        setLoadingShares(false);
      }
    },
    [sharesPage, shareStatus, shareKeyword],
  );

  useEffect(() => {
    let cancelled = false;

    if (activeTab === 'files') {
      void pageMyPersonalFiles({
        current: 1,
        size: 15,
        originalName: fileKeyword.trim() || undefined,
        fileCategory: fileCategory || undefined,
        bizScope: 'PERSONAL_DROP',
      })
        .then((res) => {
          if (cancelled) return;
          setFiles(res.records);
          setFilesTotal(res.total);
          setFilesPage(res.current);
          setFilesPages(res.pages);
        })
        .catch((err) => {
          if (!cancelled) {
            toast.error(normalizeDesktopApiError(err).msg);
          }
        });
    } else {
      void pageMyFileShares({
        current: 1,
        size: 15,
        status: shareStatus || undefined,
        originalName: shareKeyword.trim() || undefined,
      })
        .then((res) => {
          if (cancelled) return;
          setShares(res.records);
          setSharesTotal(res.total);
          setSharesPage(res.current);
          setSharesPages(res.pages);
        })
        .catch((err) => {
          if (!cancelled) {
            toast.error(normalizeDesktopApiError(err).msg);
          }
        });
    }

    return () => {
      cancelled = true;
    };
  }, [activeTab, fileCategory, fileKeyword, shareStatus, shareKeyword, completedRevision]);

  // 订阅 Tauri 原生文件拖放路径事件，放下直接交给 Rust 流式上传并滑出右侧传输抽屉
  useEffect(() => {
    if (!tauriMode) {
      return;
    }
    return subscribeNativeFileDrop(
      (paths) => {
        void (async () => {
          try {
            const created = await enqueuePaths(paths);
            if (created.length > 0) {
              toast.success(`已接管 ${created.length} 个拖入文件，正在 Rust 后台流式快传`);
              openDrawer('file', created[0]?.taskId ?? null);
            }
          } catch (err) {
            toast.error(normalizeDesktopApiError(err).msg);
          }
        })();
      },
      (hovering) => setDragHovering(hovering),
    );
  }, [tauriMode, enqueuePaths, openDrawer]);

  const handlePickFiles = async () => {
    if (!tauriMode) {
      toast.info('当前为纯浏览器预览态，请在 Tauri 原生客户端中使用本地 500 MB 断点快传。');
      return;
    }
    try {
      const paths = await pickLocalFilesForUpload();
      if (paths.length === 0) return;
      const created = await enqueuePaths(paths);
      if (created.length > 0) {
        toast.success(`已入队 ${created.length} 个快传任务`);
        openDrawer('file', created[0]?.taskId ?? null);
      }
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const handleDownloadFile = async (file: ExtFileVO, openAfterDownload: boolean) => {
    setBusyFileId(file.id);
    try {
      const result = await downloadPersonalFileNative(file.id, file.originalName, openAfterDownload);
      if (result.browserDownloadUrl) {
        await openSafeExternalUrl(result.browserDownloadUrl);
        toast.success(`已触发浏览器下载：${result.fileName}`);
      } else if (openAfterDownload) {
        toast.success(`已下载并调用系统默认软件打开：${result.fileName}`);
      } else {
        toast.success(`已下载至本机并在文件管理器高亮定位：${result.fileName}`);
      }
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setBusyFileId(null);
    }
  };

  const handleDeleteFile = async (file: ExtFileVO) => {
    setBusyFileId(file.id);
    try {
      await deleteMyPersonalFiles([file.id]);
      toast.success(`已删除快传文件：${file.originalName}`);
      await fetchPersonalFiles(filesPage);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setBusyFileId(null);
    }
  };

  const handleCopyShareLink = async (share: FileShareVO, withCode = false) => {
    const url = buildPublicFileShareUrl(apiBaseUrl, share.shareCode);
    const content =
      withCode && share.extractCode ? `链接：${url}\n提取码：${share.extractCode}` : url;
    try {
      await copyFileShareText(content);
      toast.success(withCode && share.extractCode ? '已复制外链与提取码' : '已复制公开外链');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '复制外链失败');
    }
  };

  const handleRevokeShare = async (share: FileShareVO) => {
    setBusyShareId(share.id);
    try {
      await revokeMyFileShare(share.id);
      toast.success(`已撤销外链：${share.originalName}`);
      await fetchMyShares(sharesPage);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setBusyShareId(null);
    }
  };

  return (
    <section
      data-testid="ext-file-workbench"
      className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-5"
    >
      {/* 顶部标题栏 + 双页签 + 统一传输抽屉入口 */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-[var(--solid-desktop-radius-md)] bg-brand-soft text-brand">
            <FolderUp className="h-4.5 w-4.5" aria-hidden="true" />
          </div>
          <div>
            <h1 className="text-base font-semibold text-ink">快传与外链</h1>
            <p className="text-xs text-ink-secondary">
              个人 500 MB 断点快传、截屏一键出链与受控公开分享管理
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div
            role="tablist"
            aria-label="快传与外链视图页签"
            className="inline-flex rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'files'}
              data-testid="ext-file-tab-files"
              onClick={() => switchTab('files')}
              className={`cursor-pointer rounded px-3 py-1 text-xs font-medium transition-colors ${
                activeTab === 'files'
                  ? 'bg-brand text-brand-ink'
                  : 'text-ink-secondary hover:text-ink'
              }`}
            >
              我的快传
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'shares'}
              data-testid="ext-file-tab-shares"
              onClick={() => switchTab('shares')}
              className={`cursor-pointer rounded px-3 py-1 text-xs font-medium transition-colors ${
                activeTab === 'shares'
                  ? 'bg-brand text-brand-ink'
                  : 'text-ink-secondary hover:text-ink'
              }`}
            >
              我的外链
            </button>
          </div>

          <button
            type="button"
            data-testid="ext-file-open-queue-btn"
            onClick={() => openDrawer('file', null)}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface px-3 py-1.5 text-xs font-medium text-ink transition-colors hover:border-brand hover:text-brand"
          >
            <ArrowDownUp className="h-3.5 w-3.5" aria-hidden="true" />
            <span>传输队列</span>
            {activeUploadCount > 0 ? (
              <span className="rounded-full bg-brand px-1.5 py-0.2 font-mono text-[10px] font-semibold text-brand-ink tabular-nums">
                {activeUploadCount}
              </span>
            ) : pausedCount > 0 ? (
              <span className="rounded-full bg-warning-soft px-1.5 py-0.2 font-mono text-[10px] font-semibold text-warning tabular-nums">
                暂停 {pausedCount}
              </span>
            ) : null}
          </button>
        </div>
      </header>

      {activeTab === 'files' ? (
        <div data-testid="ext-file-files-panel" className="flex flex-col gap-4">
          {/* 原生拖放快传区 */}
          <div
            data-testid="ext-file-dropzone"
            className={`flex flex-wrap items-center justify-between gap-3 rounded-[var(--solid-desktop-radius-lg)] border-2 border-dashed px-4 py-4 transition-colors ${
              dragHovering
                ? 'border-brand bg-brand-soft/60'
                : 'border-border bg-canvas/70 hover:border-brand/50'
            }`}
          >
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-soft text-brand">
                <UploadCloud className="h-5 w-5" aria-hidden="true" />
              </div>
              <div>
                <p className="text-xs font-semibold text-ink">
                  {dragHovering
                    ? '松开鼠标立即加入 Rust 断点快传队列'
                    : '拖拽本地文件到窗口任意位置，或点击选择文件上传（单文件上限 500 MB）'}
                </p>
                <p className="mt-0.5 text-[11px] text-ink-secondary">
                  Rust 流式 SHA-256 秒传 · 2 文件 × 3 分片并发 · 对象存储预签名直传零令牌透出 · 断网重启可续传
                </p>
              </div>
            </div>

            <button
              type="button"
              data-testid="ext-file-pick-upload-btn"
              onClick={() => void handlePickFiles()}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--solid-desktop-radius-md)] bg-brand px-3.5 py-2 text-xs font-medium text-brand-ink transition-opacity hover:opacity-90"
            >
              <UploadCloud className="h-3.5 w-3.5" aria-hidden="true" />
              <span>选择本地文件</span>
            </button>
          </div>

          {/* 检索过滤栏 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-ink-tertiary"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  data-testid="ext-file-search-input"
                  value={fileKeyword}
                  onChange={(e) => setFileKeyword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      void fetchPersonalFiles(1);
                    }
                  }}
                  placeholder="按文件名搜索我的快传…"
                  className="w-56 rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface py-1.5 pr-3 pl-8 text-xs text-ink outline-none focus:border-brand"
                />
              </div>

              <select
                aria-label="文件分类筛选"
                data-testid="ext-file-category-select"
                value={fileCategory}
                onChange={(e) => setFileCategory(e.target.value)}
                className="rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand"
              >
                <option value="">全部分类</option>
                <option value="DOCUMENT">文档</option>
                <option value="IMAGE">图片</option>
                <option value="ARCHIVE">压缩包</option>
                <option value="VIDEO">视频</option>
                <option value="OTHER">其他</option>
              </select>

              <button
                type="button"
                data-testid="ext-file-files-refresh"
                disabled={loadingFiles}
                onClick={() => void fetchPersonalFiles(filesPage)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface px-2.5 py-1.5 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-50"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${loadingFiles ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>刷新</span>
              </button>
            </div>

            <span className="text-xs text-ink-secondary tabular-nums">共 {filesTotal} 个文件</span>
          </div>

          {/* 个人快传文件列表 */}
          {files.length === 0 ? (
            <div
              data-testid="ext-file-files-empty"
              className="flex flex-col items-center justify-center gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface py-12 text-center"
            >
              <FileText className="h-7 w-7 text-ink-tertiary" aria-hidden="true" />
              <p className="text-xs font-medium text-ink">
                {loadingFiles ? '正在加载我的快传列表…' : '暂无个人快传文件'}
              </p>
              <p className="text-[11px] text-ink-secondary">
                可通过上方拖放上传文件，或在全局截屏标注栏点击「快传并复制外链」一键出链
              </p>
            </div>
          ) : (
            <div
              data-testid="ext-file-files-list"
              className="overflow-hidden rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface"
            >
              <div className="divide-y divide-border">
                {files.map((file) => {
                  const busy = busyFileId === file.id;
                  return (
                    <div
                      key={file.id}
                      data-testid={`ext-file-row-${file.id}`}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-canvas/60"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <FileText
                            className="h-4 w-4 shrink-0 text-brand"
                            aria-hidden="true"
                          />
                          <span
                            className="truncate text-xs font-semibold text-ink"
                            title={file.originalName}
                          >
                            {file.originalName}
                          </span>
                          {file.fileCategory ? (
                            <span className="rounded bg-subtle px-1.5 py-0.5 text-[10px] font-medium text-ink-secondary">
                              {file.fileCategory}
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-1 text-[11px] text-ink-secondary tabular-nums">
                          {formatFileSize(file.fileSize)}
                          {file.createTime ? ` · 上传于 ${file.createTime}` : ''}
                        </p>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busy}
                          data-testid={`ext-file-share-btn-${file.id}`}
                          onClick={() => setShareTargetFile(file)}
                          className="inline-flex cursor-pointer items-center gap-1 rounded border border-brand/40 bg-brand-soft px-2.5 py-1 text-[11px] font-medium text-brand hover:opacity-90 disabled:opacity-50"
                        >
                          <Share2 className="h-3 w-3" aria-hidden="true" />
                          <span>生成外链</span>
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          data-testid={`ext-file-download-btn-${file.id}`}
                          onClick={() => void handleDownloadFile(file, false)}
                          className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-canvas px-2.5 py-1 text-[11px] font-medium text-ink hover:bg-subtle disabled:opacity-50"
                        >
                          <Download className="h-3 w-3" aria-hidden="true" />
                          <span>下载</span>
                        </button>
                        {tauriMode ? (
                          <button
                            type="button"
                            disabled={busy}
                            data-testid={`ext-file-open-btn-${file.id}`}
                            onClick={() => void handleDownloadFile(file, true)}
                            className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-canvas px-2.5 py-1 text-[11px] font-medium text-ink hover:bg-subtle disabled:opacity-50"
                          >
                            <ExternalLink className="h-3 w-3" aria-hidden="true" />
                            <span>打开</span>
                          </button>
                        ) : null}
                        <button
                          type="button"
                          disabled={busy}
                          data-testid={`ext-file-delete-btn-${file.id}`}
                          onClick={() => void handleDeleteFile(file)}
                          className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-canvas px-2 py-1 text-[11px] font-medium text-danger hover:bg-danger-soft disabled:opacity-50"
                        >
                          <Trash2 className="h-3 w-3" aria-hidden="true" />
                          <span>删除</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {filesPages > 1 ? (
            <div className="flex items-center justify-end gap-2 text-xs text-ink-secondary">
              <button
                type="button"
                disabled={filesPage <= 1 || loadingFiles}
                onClick={() => void fetchPersonalFiles(filesPage - 1)}
                className="cursor-pointer rounded border border-border bg-surface px-2.5 py-1 hover:bg-subtle disabled:opacity-40"
              >
                上一页
              </button>
              <span className="tabular-nums">
                {filesPage} / {filesPages}
              </span>
              <button
                type="button"
                disabled={filesPage >= filesPages || loadingFiles}
                onClick={() => void fetchPersonalFiles(filesPage + 1)}
                className="cursor-pointer rounded border border-border bg-surface px-2.5 py-1 hover:bg-subtle disabled:opacity-40"
              >
                下一页
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <div data-testid="ext-file-shares-panel" className="flex flex-col gap-4">
          {/* 外链过滤条 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-ink-tertiary"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  data-testid="ext-file-share-search-input"
                  value={shareKeyword}
                  onChange={(e) => setShareKeyword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      void fetchMyShares(1);
                    }
                  }}
                  placeholder="按文件名搜索我的外链…"
                  className="w-56 rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface py-1.5 pr-3 pl-8 text-xs text-ink outline-none focus:border-brand"
                />
              </div>

              <select
                aria-label="外链状态筛选"
                data-testid="ext-file-share-status-select"
                value={shareStatus}
                onChange={(e) => setShareStatus(e.target.value)}
                className="rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand"
              >
                <option value="">全部状态</option>
                <option value="ACTIVE">生效中</option>
                <option value="REVOKED">已撤销</option>
              </select>

              <button
                type="button"
                data-testid="ext-file-shares-refresh"
                disabled={loadingShares}
                onClick={() => void fetchMyShares(sharesPage)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface px-2.5 py-1.5 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-50"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${loadingShares ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>刷新</span>
              </button>
            </div>

            <span className="text-xs text-ink-secondary tabular-nums">共 {sharesTotal} 条外链</span>
          </div>

          {shares.length === 0 ? (
            <div
              data-testid="ext-file-shares-empty"
              className="flex flex-col items-center justify-center gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface py-12 text-center"
            >
              <Link2 className="h-7 w-7 text-ink-tertiary" aria-hidden="true" />
              <p className="text-xs font-medium text-ink">
                {loadingShares ? '正在加载我的外链列表…' : '暂无我创建的受控外链'}
              </p>
              <p className="text-[11px] text-ink-secondary">
                在「我的快传」中为任意文件生成外链，或使用截屏「快传并复制外链」后自动归集至此
              </p>
            </div>
          ) : (
            <div
              data-testid="ext-file-shares-list"
              className="flex flex-col gap-2.5"
            >
              {shares.map((share) => {
                const publicUrl = buildPublicFileShareUrl(apiBaseUrl, share.shareCode);
                const isActive = share.status === 'ACTIVE' && !share.fileDeleted;
                const showCode = Boolean(visibleCodes[share.id]);
                const busy = busyShareId === share.id;

                return (
                  <article
                    key={share.id}
                    data-testid={`ext-file-share-row-${share.id}`}
                    className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-3.5"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Link2 className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
                          <p
                            className="truncate text-xs font-semibold text-ink"
                            title={share.originalName}
                          >
                            {share.originalName}
                          </p>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                              share.fileDeleted
                                ? 'bg-danger-soft text-danger'
                                : share.status === 'ACTIVE'
                                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                  : 'bg-subtle text-ink-secondary'
                            }`}
                          >
                            {share.fileDeleted
                              ? '源文件已删除'
                              : share.status === 'ACTIVE'
                                ? '生效中'
                                : '已撤销'}
                          </span>
                        </div>

                        <p
                          data-testid={`ext-file-share-url-${share.id}`}
                          className="mt-1.5 break-all rounded bg-canvas px-2 py-1 font-mono text-[11px] text-ink-regular"
                        >
                          {publicUrl}
                        </p>

                        <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-ink-secondary tabular-nums">
                          <span>大小：{formatFileSize(share.fileSize)}</span>
                          <span>
                            下载：{share.downloadCount}
                            {share.maxDownloads ? ` / ${share.maxDownloads} 次` : ' 次（不限）'}
                          </span>
                          <span>到期：{share.expireTime || '永久有效'}</span>
                          {share.hasExtractCode ? (
                            <span className="inline-flex items-center gap-1 text-ink">
                              <KeyRound className="h-3 w-3 text-brand" aria-hidden="true" />
                              <span>提取码：</span>
                              <span
                                data-testid={`ext-file-share-code-value-${share.id}`}
                                className="font-mono font-semibold text-brand"
                              >
                                {showCode ? share.extractCode || '未返回' : '••••'}
                              </span>
                              {share.extractCode ? (
                                <button
                                  type="button"
                                  data-testid={`ext-file-share-toggle-code-${share.id}`}
                                  aria-label={showCode ? '隐藏提取码' : '显示提取码'}
                                  onClick={() =>
                                    setVisibleCodes((prev) => ({
                                      ...prev,
                                      [share.id]: !prev[share.id],
                                    }))
                                  }
                                  className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded hover:bg-subtle"
                                >
                                  {showCode ? (
                                    <EyeOff className="h-3 w-3" aria-hidden="true" />
                                  ) : (
                                    <Eye className="h-3 w-3" aria-hidden="true" />
                                  )}
                                </button>
                              ) : null}
                            </span>
                          ) : (
                            <span>无提取码</span>
                          )}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busy}
                          data-testid={`ext-file-share-copy-${share.id}`}
                          onClick={() => void handleCopyShareLink(share, false)}
                          className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-canvas px-2.5 py-1 text-[11px] font-medium text-ink hover:bg-subtle disabled:opacity-50"
                        >
                          <Copy className="h-3 w-3" aria-hidden="true" />
                          <span>复制链接</span>
                        </button>
                        {share.extractCode ? (
                          <button
                            type="button"
                            disabled={busy}
                            data-testid={`ext-file-share-copy-with-code-${share.id}`}
                            onClick={() => void handleCopyShareLink(share, true)}
                            className="inline-flex cursor-pointer items-center gap-1 rounded border border-brand/40 bg-brand-soft px-2.5 py-1 text-[11px] font-medium text-brand hover:opacity-90 disabled:opacity-50"
                          >
                            <Copy className="h-3 w-3" aria-hidden="true" />
                            <span>复制含码</span>
                          </button>
                        ) : null}
                        {isActive ? (
                          <button
                            type="button"
                            disabled={busy}
                            data-testid={`ext-file-share-revoke-${share.id}`}
                            onClick={() => void handleRevokeShare(share)}
                            className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-canvas px-2.5 py-1 text-[11px] font-medium text-danger hover:bg-danger-soft disabled:opacity-50"
                          >
                            <Ban className="h-3 w-3" aria-hidden="true" />
                            <span>撤销</span>
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {sharesPages > 1 ? (
            <div className="flex items-center justify-end gap-2 text-xs text-ink-secondary">
              <button
                type="button"
                disabled={sharesPage <= 1 || loadingShares}
                onClick={() => void fetchMyShares(sharesPage - 1)}
                className="cursor-pointer rounded border border-border bg-surface px-2.5 py-1 hover:bg-subtle disabled:opacity-40"
              >
                上一页
              </button>
              <span className="tabular-nums">
                {sharesPage} / {sharesPages}
              </span>
              <button
                type="button"
                disabled={sharesPage >= sharesPages || loadingShares}
                onClick={() => void fetchMyShares(sharesPage + 1)}
                className="cursor-pointer rounded border border-border bg-surface px-2.5 py-1 hover:bg-subtle disabled:opacity-40"
              >
                下一页
              </button>
            </div>
          ) : null}
        </div>
      )}

      {shareTargetFile ? (
        <ExtFileShareModal
          file={shareTargetFile}
          apiBaseUrl={apiBaseUrl}
          onClose={() => setShareTargetFile(null)}
          onCreated={() => {
            if (activeTab === 'shares') {
              void fetchMyShares(1);
            }
          }}
        />
      ) : null}
    </section>
  );
}
