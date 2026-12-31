import { useVirtualizer } from '@tanstack/react-virtual';
import {
  AlertTriangle,
  ClipboardCopy,
  ClipboardList,
  Code2,
  FileText,
  Image as ImageIcon,
  Lock,
  PauseCircle,
  Pin,
  PinOff,
  PlayCircle,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  SOLID_EVENTS,
  clearClipboardHistory,
  deleteClipboardItem,
  listClipboardHistory,
  normalizeDesktopApiError,
  readClipboardImageDataUrl,
  toggleClipboardPin,
  useTauriEvent,
  writeClipboardItemToSystem,
  type ClipboardItemKind,
  type ClipboardItemVO,
} from '@/bridge';
import { translate } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';

/**
 * 纯内核常驻「本地剪贴板历史」主视图（纯本地 · 零上云）。
 *
 * 核心能力：
 * 1. 基于 `@tanstack/react-virtual` 虚拟滚动流畅承载隔离库内文本、代码与图片历史；
 * 2. 支持类型筛选（全部/文本/代码/图片）、置顶过滤与实时中文 FTS5 `trigram` / `1~2` 字符短词混合检索；
 * 3. 支持一键置顶/取消置顶、一键回写系统剪贴板（文本与图片，自动豁免重入）、单条删除、隐私暂停与清空二次确认；
 * 4. 支持 `J` / `K` / `ArrowDown` / `ArrowUp` / `Enter` 键盘操作（严格遵守中文输入法 IME 防误触守卫）；
 * 5. 纯浏览器 `28003` 预览态优雅展示原生依赖提示，绝不崩屏。
 *
 * @author Ateng
 * @since 2026-12-30
 */

type KindFilter = 'all' | ClipboardItemKind;

const KIND_FILTERS: ReadonlyArray<{ value: KindFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'text', label: '文本' },
  { value: 'code', label: '代码' },
  { value: 'image', label: '图片' },
];

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTimestamp(epochMs: number): string {
  if (!epochMs) return '-';
  try {
    return new Date(epochMs).toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '-';
  }
}

function ClipboardImageThumbnail({
  itemId,
  alt,
  width,
  height,
}: {
  itemId: string;
  alt: string;
  width?: number | null;
  height?: number | null;
}) {
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void readClipboardImageDataUrl(itemId)
      .then((url) => {
        if (!cancelled) {
          setSrc(url);
        }
      })
      .catch(() => {
        // 缩略图加载失败时回退占位图
      });
    return () => {
      cancelled = true;
    };
  }, [itemId]);

  return (
    <div className="mt-1.5 flex items-center gap-2.5">
      {src ? (
        <img
          src={src}
          alt={alt}
          data-testid={`clipboard-img-${itemId}`}
          className="h-12 w-20 rounded border border-border bg-canvas object-contain"
        />
      ) : (
        <div className="flex h-12 w-20 items-center justify-center rounded border border-border-muted bg-subtle text-ink-muted">
          <ImageIcon className="h-4 w-4" aria-hidden="true" />
        </div>
      )}
      <span className="font-mono text-[11px] text-ink-muted">
        {width && height ? `${width} × ${height} px` : 'PNG 图像'}
      </span>
    </div>
  );
}

interface ClipboardVirtualListProps {
  items: readonly ClipboardItemVO[];
  activeIndex: number;
  onSelectIndex: (index: number) => void;
  onCopyBack: (item: ClipboardItemVO) => void;
  onTogglePin: (item: ClipboardItemVO) => void;
  onDelete: (item: ClipboardItemVO) => void;
}

function ClipboardVirtualList({
  items,
  activeIndex,
  onSelectIndex,
  onCopyBack,
  onTogglePin,
  onDelete,
}: ClipboardVirtualListProps) {
  'use no memo';
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 104,
    initialRect: { width: 760, height: 520 },
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement;
      if (!el) {
        return;
      }
      const reportRect = () => {
        const rect = el.getBoundingClientRect();
        // 仅在容器具备真实可见尺寸时上报，避免窗口切隐或无排版引擎测试环境下高度塌缩为 0
        if (rect.width > 0 && rect.height > 0) {
          cb({ width: rect.width, height: rect.height });
        }
      };
      reportRect();
      if (typeof ResizeObserver === 'undefined') {
        return;
      }
      const observer = new ResizeObserver(reportRect);
      observer.observe(el);
      return () => {
        observer.disconnect();
      };
    },
    overscan: 6,
  });

  useEffect(() => {
    if (activeIndex >= 0 && activeIndex < items.length) {
      virtualizer.scrollToIndex(activeIndex, { align: 'auto' });
    }
  }, [activeIndex, items.length, virtualizer]);

  const virtualRows = virtualizer.getVirtualItems();

  return (
    <div
      ref={scrollContainerRef}
      role="listbox"
      aria-label="本地剪贴板历史列表"
      data-testid="clipboard-virtual-list"
      tabIndex={0}
      className="h-[480px] overflow-y-auto rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-2 shadow-xs outline-none focus:border-brand"
    >
      <div
        className="relative w-full"
        style={{ height: `${virtualizer.getTotalSize()}px` }}
      >
        {virtualRows.map((virtualRow) => {
          const item = items[virtualRow.index];
          if (!item) return null;
          const selected = virtualRow.index === activeIndex;
          return (
            <div
              key={item.id}
              data-index={virtualRow.index}
              role="option"
              aria-selected={selected}
              data-testid={`clipboard-item-${item.id}`}
              onClick={() => onSelectIndex(virtualRow.index)}
              onDoubleClick={() => onCopyBack(item)}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${virtualRow.start}px)`,
              }}
              className="pb-2"
            >
              <article
                className={`flex items-start justify-between gap-3 rounded-[var(--solid-desktop-radius-md)] border px-3 py-2.5 transition-colors ${
                  selected
                    ? 'border-brand bg-brand-soft/40'
                    : 'border-border-muted bg-canvas hover:border-border hover:bg-subtle/60'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="inline-flex items-center gap-1 rounded bg-subtle px-1.5 py-0.5 font-medium text-ink-secondary">
                      {item.kind === 'code' ? (
                        <Code2 className="h-3 w-3 text-brand" aria-hidden="true" />
                      ) : item.kind === 'image' ? (
                        <ImageIcon className="h-3 w-3 text-brand" aria-hidden="true" />
                      ) : (
                        <FileText className="h-3 w-3 text-brand" aria-hidden="true" />
                      )}
                      <span>
                        {item.kind === 'code' ? '代码' : item.kind === 'image' ? '图片' : '文本'}
                      </span>
                    </span>

                    {item.pinned ? (
                      <span
                        data-testid={`clipboard-pinned-badge-${item.id}`}
                        className="inline-flex items-center gap-0.5 rounded bg-brand-soft px-1.5 py-0.5 font-medium text-brand"
                      >
                        <Pin className="h-2.5 w-2.5" aria-hidden="true" />
                        <span>已置顶</span>
                      </span>
                    ) : null}

                    <span className="font-mono text-ink-muted tabular-nums">
                      {formatTimestamp(item.updatedAt)} · {formatByteSize(item.byteSize)}
                    </span>
                  </div>

                  {item.kind === 'image' ? (
                    <ClipboardImageThumbnail
                      itemId={item.id}
                      alt={item.title}
                      width={item.imageWidth}
                      height={item.imageHeight}
                    />
                  ) : item.kind === 'code' ? (
                    <pre className="mt-1.5 line-clamp-2 overflow-hidden rounded border border-border-muted bg-surface px-2 py-1 font-mono text-[11px] leading-snug text-ink">
                      {item.textContent || item.title}
                    </pre>
                  ) : (
                    <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-ink">
                      {item.textContent || item.title}
                    </p>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    variant={item.pinned ? 'primary' : 'ghost'}
                    size="sm"
                    aria-label={item.pinned ? '取消置顶' : '置顶'}
                    title={item.pinned ? '取消置顶' : '置顶（永不被 500 条 FIFO 自动淘汰）'}
                    onClick={(e) => {
                      e.stopPropagation();
                      onTogglePin(item);
                    }}
                  >
                    {item.pinned ? (
                      <PinOff className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <Pin className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                  </Button>

                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    aria-label="回写至系统剪贴板"
                    title="一键回写系统剪贴板 (Enter)"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCopyBack(item);
                    }}
                  >
                    <ClipboardCopy className="h-3.5 w-3.5" aria-hidden="true" />
                    <span className="hidden sm:inline">复制</span>
                  </Button>

                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label="删除此条记录"
                    title="删除此条本地记录"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDelete(item);
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5 text-danger" aria-hidden="true" />
                  </Button>
                </div>
              </article>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function CoreClipboardView() {
  const effectiveLocale = useShellStore((s) => s.effectiveLocale);
  const runtimeMode = useShellStore((s) => s.runtimeMode);
  const clipboardPaused = useShellStore((s) => s.clipboardPaused);
  const updateClipboardPaused = useShellStore((s) => s.updateClipboardPaused);

  const [keyword, setKeyword] = useState('');
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [items, setItems] = useState<ClipboardItemVO[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [clearModalOpen, setClearModalOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  const clearDialogRef = useRef<HTMLDialogElement | null>(null);
  const t = (key: Parameters<typeof translate>[1]) => translate(effectiveLocale, key);

  const fetchItems = useCallback(async () => {
    if (runtimeMode !== 'tauri') {
      return;
    }
    setLoading(true);
    try {
      const resp = await listClipboardHistory({
        keyword: keyword.trim() || undefined,
        kind: kindFilter === 'all' ? undefined : kindFilter,
        pinnedOnly: pinnedOnly || undefined,
        limit: 500,
      });
      setItems(resp.items);
      setTotalCount(resp.totalCount);
      setActiveIndex((prev) => {
        if (resp.items.length === 0) return 0;
        return Math.min(prev, resp.items.length - 1);
      });
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setLoading(false);
    }
  }, [runtimeMode, keyword, kindFilter, pinnedOnly]);

  useEffect(() => {
    if (runtimeMode !== 'tauri') {
      return;
    }
    let cancelled = false;
    void listClipboardHistory({
      keyword: keyword.trim() || undefined,
      kind: kindFilter === 'all' ? undefined : kindFilter,
      pinnedOnly: pinnedOnly || undefined,
      limit: 500,
    })
      .then((resp) => {
        if (cancelled) return;
        setItems(resp.items);
        setTotalCount(resp.totalCount);
        setActiveIndex((prev) =>
          resp.items.length === 0 ? 0 : Math.min(prev, resp.items.length - 1),
        );
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          toast.error(normalizeDesktopApiError(err).msg);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [runtimeMode, keyword, kindFilter, pinnedOnly]);

  useTauriEvent<void>(
    SOLID_EVENTS.CLIPBOARD_CHANGED,
    () => {
      void fetchItems();
    },
    runtimeMode === 'tauri',
  );

  // 原生 <dialog> 开关同步
  useEffect(() => {
    const dialog = clearDialogRef.current;
    if (!dialog) return;
    if (clearModalOpen) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [clearModalOpen]);

  const handleCopyBack = useCallback(async (item: ClipboardItemVO) => {
    try {
      await writeClipboardItemToSystem(item.id);
      toast.success(
        item.kind === 'image' ? '已将本地图片回写至系统剪贴板' : '已将历史内容回写至系统剪贴板',
      );
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  }, []);

  const handleTogglePin = useCallback(
    async (item: ClipboardItemVO) => {
      try {
        await toggleClipboardPin(item.id, !item.pinned);
        toast.success(item.pinned ? '已取消置顶' : '已置顶（永不被 500 条 FIFO 自动淘汰）');
        await fetchItems();
      } catch (err) {
        toast.error(normalizeDesktopApiError(err).msg);
      }
    },
    [fetchItems],
  );

  const handleDelete = useCallback(
    async (item: ClipboardItemVO) => {
      try {
        await deleteClipboardItem(item.id);
        setItems((prev) => prev.filter((row) => row.id !== item.id));
        setTotalCount((prev) => Math.max(0, prev - 1));
        toast.success('已删除该条本地剪贴板记录');
      } catch (err) {
        toast.error(normalizeDesktopApiError(err).msg);
      }
    },
    [],
  );

  const handleTogglePause = async () => {
    try {
      const next = !clipboardPaused;
      await updateClipboardPaused(next);
      toast.info(next ? '已暂停本地剪贴板采集（隐私豁免模式）' : '已恢复本地剪贴板采集');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const handleConfirmClearAll = async () => {
    setClearing(true);
    try {
      await clearClipboardHistory();
      setItems([]);
      setTotalCount(0);
      setActiveIndex(0);
      setClearModalOpen(false);
      toast.success('已清空全部本地剪贴板历史及离线图片缓存');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setClearing(false);
    }
  };

  // J / K / ArrowDown / ArrowUp / Enter 列表快捷操作（严格防中文 IME 误触）
  useEffect(() => {
    if (runtimeMode !== 'tauri' || clearModalOpen || items.length === 0) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      const target = event.target as HTMLElement | null;
      const inEditable =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.isContentEditable;

      if (event.key === 'ArrowDown' || (!inEditable && event.key.toLowerCase() === 'j')) {
        event.preventDefault();
        setActiveIndex((prev) => Math.min(items.length - 1, prev + 1));
        return;
      }
      if (event.key === 'ArrowUp' || (!inEditable && event.key.toLowerCase() === 'k')) {
        event.preventDefault();
        setActiveIndex((prev) => Math.max(0, prev - 1));
        return;
      }
      if (event.key === 'Enter' && !inEditable) {
        // 遵守 Modern Web Guidance IME 防误触规范（兼顾 Safari/WKWebView keyCode === 229）
        if (event.isComposing || event.keyCode === 229) {
          return;
        }
        const selected = items[activeIndex];
        if (selected) {
          event.preventDefault();
          void handleCopyBack(selected);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [runtimeMode, clearModalOpen, items, activeIndex, handleCopyBack]);

  if (runtimeMode !== 'tauri') {
    return (
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
        <header>
          <h1 className="text-lg font-semibold tracking-tight text-ink">{t('clipboard.title')}</h1>
          <p className="mt-1 text-xs text-ink-secondary">{t('clipboard.subtitle')}</p>
        </header>

        <section
          data-testid="clipboard-browser-fallback"
          className="flex flex-col items-center justify-center gap-3 rounded-[var(--solid-desktop-radius-lg)] border border-dashed border-border bg-surface px-6 py-12 text-center"
        >
          <div className="flex h-11 w-11 items-center justify-center rounded-full bg-brand-soft text-brand">
            <ClipboardList className="h-5 w-5" aria-hidden="true" />
          </div>
          <p className="max-w-md text-xs leading-relaxed text-ink-secondary">
            当前处于纯浏览器 `28003` 界面预览模式。低功耗系统剪贴板后台监听、本地隔离库中文 FTS5
            秒搜与 PNG 图片落盘需在 Tauri 原生桌面应用中运行。
          </p>
          <div className="inline-flex items-center gap-1.5 rounded-full border border-border-muted bg-subtle px-3 py-1 text-[11px] text-ink-muted">
            <Lock className="h-3 w-3 text-success" aria-hidden="true" />
            <span>仅存本机 · 零上云</span>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-lg font-semibold tracking-tight text-ink">{t('clipboard.title')}</h1>
            <span
              data-testid="clipboard-local-only-badge"
              className="inline-flex items-center gap-1 rounded-full border border-success/30 bg-subtle px-2.5 py-0.5 text-[11px] font-medium text-ink-secondary"
            >
              <Lock className="h-3 w-3 text-success" aria-hidden="true" />
              <span>仅存本机 · 零上云</span>
            </span>
            <span className="rounded-full bg-subtle px-2 py-0.5 font-mono text-[11px] text-ink-muted tabular-nums">
              共 {totalCount} 条（非置顶上限 500）
            </span>
          </div>
          <p className="mt-1 text-xs text-ink-secondary">
            支持中文 FTS5 秒搜与 1~2 字符短词检索；列表支持 <kbd className="rounded border border-border bg-subtle px-1 font-mono text-[10px]">J</kbd> /{' '}
            <kbd className="rounded border border-border bg-subtle px-1 font-mono text-[10px]">K</kbd> 选行与{' '}
            <kbd className="rounded border border-border bg-subtle px-1 font-mono text-[10px]">Enter</kbd> 一键回写。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant={clipboardPaused ? 'primary' : 'secondary'}
            size="sm"
            data-testid="clipboard-pause-btn"
            aria-pressed={clipboardPaused}
            onClick={() => void handleTogglePause()}
          >
            {clipboardPaused ? (
              <PlayCircle className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <PauseCircle className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{clipboardPaused ? '恢复记录' : '暂停记录（隐私豁免）'}</span>
          </Button>

          <Button
            type="button"
            variant="danger"
            size="sm"
            data-testid="clipboard-clear-btn"
            disabled={totalCount === 0}
            onClick={() => setClearModalOpen(true)}
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>清空全部历史</span>
          </Button>
        </div>
      </header>

      {clipboardPaused ? (
        <div
          role="status"
          data-testid="clipboard-paused-banner"
          className="flex items-center gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-warning/40 bg-warning-soft px-4 py-2.5 text-xs text-ink"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
          <span>当前已开启隐私豁免暂停：新复制到系统剪贴板的内容不会被记录，恢复后亦不会追溯入库。</span>
        </div>
      ) : null}

      {/* 检索框与类型筛选栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-3 shadow-xs">
        <div className="relative min-w-[220px] flex-1">
          <label htmlFor="clipboard-search-input" className="sr-only">
            检索本地剪贴板历史
          </label>
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted"
            aria-hidden="true"
          />
          <input
            id="clipboard-search-input"
            type="search"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                if (e.nativeEvent.isComposing || e.keyCode === 229) {
                  return;
                }
                const selected = items[activeIndex];
                if (selected) {
                  void handleCopyBack(selected);
                }
              }
            }}
            placeholder="输入关键词秒搜（>=3 字走 FTS5，1~2 字自动短词匹配）…"
            className="h-8 w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas pr-3 pl-8 text-xs text-ink outline-none focus:border-brand"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="剪贴板类型筛选">
          {KIND_FILTERS.map((opt) => {
            const active = kindFilter === opt.value;
            return (
              <Button
                key={opt.value}
                type="button"
                variant={active ? 'primary' : 'secondary'}
                size="sm"
                aria-pressed={active}
                onClick={() => setKindFilter(opt.value)}
              >
                {opt.label}
              </Button>
            );
          })}

          <Button
            type="button"
            variant={pinnedOnly ? 'primary' : 'ghost'}
            size="sm"
            aria-pressed={pinnedOnly}
            onClick={() => setPinnedOnly((prev) => !prev)}
          >
            <Pin className="h-3.5 w-3.5" aria-hidden="true" />
            <span>仅看置顶</span>
          </Button>
        </div>
      </div>

      {/* 虚拟列表或空状态 */}
      {items.length === 0 ? (
        <section
          data-testid="clipboard-empty-state"
          className="flex flex-col items-center justify-center gap-2.5 rounded-[var(--solid-desktop-radius-lg)] border border-dashed border-border bg-surface px-6 py-12 text-center"
        >
          <ClipboardList className="h-6 w-6 text-ink-muted" aria-hidden="true" />
          <p className="text-xs text-ink-secondary">
            {loading
              ? '正在读取当前隔离库剪贴板历史…'
              : keyword.trim()
                ? '未检索到匹配的本地剪贴板历史记录。'
                : '当前隔离库暂无剪贴板历史，在任意应用复制文本、代码或图片后将自动记录于本机。'}
          </p>
        </section>
      ) : (
        <ClipboardVirtualList
          items={items}
          activeIndex={activeIndex}
          onSelectIndex={setActiveIndex}
          onCopyBack={(item) => void handleCopyBack(item)}
          onTogglePin={(item) => void handleTogglePin(item)}
          onDelete={(item) => void handleDelete(item)}
        />
      )}

      {/* 清空全部历史二次确认弹窗 */}
      <dialog
        ref={clearDialogRef}
        data-testid="clipboard-clear-dialog"
        aria-labelledby="clipboard-clear-title"
        onCancel={(e) => {
          e.preventDefault();
          setClearModalOpen(false);
        }}
        className="m-auto w-full max-w-md rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-0 text-ink shadow-lg backdrop:bg-black/45"
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h2 id="clipboard-clear-title" className="text-sm font-semibold text-ink">
            确认清空全部本地剪贴板历史？
          </h2>
          <button
            type="button"
            aria-label="关闭确认框"
            onClick={() => setClearModalOpen(false)}
            className="cursor-pointer rounded p-1 text-ink-muted hover:bg-subtle hover:text-ink"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="px-4 py-4 text-xs leading-relaxed text-ink-secondary">
          此操作将永久删除当前隔离库中的全部文本、代码（含置顶条目）以及{' '}
          <code>clipboard_blobs/</code> 下的本地图片缓存，无法恢复。
        </div>

        <div className="flex justify-end gap-2 border-t border-border px-4 py-3">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={clearing}
            onClick={() => setClearModalOpen(false)}
          >
            取消
          </Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            data-testid="clipboard-clear-confirm-btn"
            disabled={clearing}
            onClick={() => void handleConfirmClearAll()}
          >
            {clearing ? '正在清空…' : '确认清空全部历史'}
          </Button>
        </div>
      </dialog>
    </div>
  );
}
