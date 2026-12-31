import {
  Bell,
  BellOff,
  CheckCheck,
  ExternalLink,
  EyeOff,
  MailOpen,
  Radio,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import {
  getNoticeInboxDetail,
  hideNoticeItem,
  markAllNoticesRead,
  markNoticeRead,
  normalizeDesktopApiError,
  pageNoticeInbox,
  type NoticeInboxVO,
  type NoticeUserPrefVO,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { dispatchBizUrl } from '@/core/routing/biz-url';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';
import { useExtNoticeStore } from './ext-notice-store';

/**
 * `ext-notice` 桌面端站内收件箱主视图（`/main/inbox`）。
 *
 * 核心能力：
 * 1. 左列表 + 右详情双栏高密度桌面信息架构，支持关键词检索、体裁（系统公告/站内通知）与未读/已读过滤及分页；
 * 2. 点击通知调用 `GET /admin/ext/notice/inbox/{id}` 自动标已读，并即时联动 Rust `ExtensionRuntimeHub` 同步导航轨、
 *    今日聚焦卡与系统托盘弹层；支持单条标已读、一键全部已读、逻辑隐藏及 `bizUrl` 统一路由分发；
 * 3. 内置跨端「专注免打扰」配置面板（支持跨午夜时段如 `22:00 ~ 08:00`、静音体裁勾选、紧急穿透与 PIN 锁屏防窥说明），
 *    保存后同步落库后端与 Rust 本地判定缓存；
 * 4. 低压呈现通道运行态（实时连接 / 60s 轮询降级 / 连接中 / 浏览器预览），`111009` 降级零报错刷屏。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const PAGE_SIZE = 15;

function noticeTypeLabel(type: string): string {
  return type.toUpperCase() === 'ANNOUNCEMENT' ? '系统公告' : '站内通知';
}

function noticeLevelMeta(level: string): { label: string; className: string } | null {
  const upper = level.toUpperCase();
  if (upper === 'URGENT') {
    return { label: '紧急', className: 'bg-danger-soft text-danger border-danger/30' };
  }
  if (upper === 'IMPORTANT') {
    return { label: '重要', className: 'bg-warning-soft text-warning border-warning/30' };
  }
  return null;
}

function isOvernightRange(start?: string | null, end?: string | null): boolean {
  if (!start || !end) return false;
  return start > end;
}

export function ExtNoticeInboxView() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const runtimeMode = useShellStore((s) => s.runtimeMode);
  const authStatus = useShellStore((s) => s.authStatus);
  const profiles = useShellStore((s) => s.profiles);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const enabledExtensions = useShellStore((s) => s.enabledExtensions);
  const hubBadge = useShellStore((s) => s.extensionBadges.notice ?? 0);
  const openDrawer = useShellStore((s) => s.openDrawer);

  const streamMode = useExtNoticeStore((s) => s.streamMode);
  const unreadCount = useExtNoticeStore((s) => s.unreadCount);
  const preferences = useExtNoticeStore((s) => s.preferences);
  const refreshSeq = useExtNoticeStore((s) => s.refreshSeq);
  const savingPreferences = useExtNoticeStore((s) => s.savingPreferences);
  const syncNow = useExtNoticeStore((s) => s.syncNow);
  const loadPreferences = useExtNoticeStore((s) => s.loadPreferences);
  const updatePreferences = useExtNoticeStore((s) => s.updatePreferences);

  const selectedId = searchParams.get('noticeId');
  const dndPanelOpen = searchParams.get('panel') === 'dnd';

  // 列表筛选与分页状态
  const [keywordInput, setKeywordInput] = useState('');
  const [appliedKeyword, setAppliedKeyword] = useState('');
  const [typeFilter, setTypeFilter] = useState<'' | 'ANNOUNCEMENT' | 'MESSAGE'>('');
  const [readFilter, setReadFilter] = useState<'all' | 'unread' | 'read'>('all');
  const [pageCurrent, setPageCurrent] = useState(1);

  // 列表数据与详情数据
  const [records, setRecords] = useState<NoticeInboxVO[]>([]);
  const recordsRef = useRef<NoticeInboxVO[]>([]);
  useEffect(() => {
    recordsRef.current = records;
  }, [records]);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(1);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [detail, setDetail] = useState<NoticeInboxVO | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);

  // 专注免打扰草稿表单
  const [prefDraft, setPrefDraft] = useState<NoticeUserPrefVO>(preferences);

  const effectiveUnread = hubBadge > 0 ? hubBadge : unreadCount;

  const setDndPanelOpen = (open: boolean) => {
    const next = new URLSearchParams(searchParams);
    if (open) {
      next.set('panel', 'dnd');
    } else {
      next.delete('panel');
    }
    setSearchParams(next, { replace: true });
  };

  // 展开免打扰面板时拉取最新后端跨端偏好并同步草稿
  useEffect(() => {
    if (!dndPanelOpen || authStatus !== 'authenticated') {
      return;
    }
    let cancelled = false;
    void loadPreferences()
      .then((fresh) => {
        if (!cancelled) {
          setPrefDraft(fresh);
        }
      })
      .catch(() => {
        // 保留当前缓存偏好
      });
    return () => {
      cancelled = true;
    };
  }, [dndPanelOpen, authStatus, loadPreferences]);

  // 分页拉取收件箱列表（仅在依赖变化或收到 SSE/轮询刷新序列时触发）
  useEffect(() => {
    if (authStatus !== 'authenticated') {
      return;
    }
    let cancelled = false;
    void pageNoticeInbox({
      current: pageCurrent,
      size: PAGE_SIZE,
      title: appliedKeyword || undefined,
      noticeType: typeFilter || undefined,
      isRead: readFilter === 'unread' ? 0 : readFilter === 'read' ? 1 : null,
    })
      .then((res) => {
        if (cancelled) return;
        setRecords(res.records);
        setTotal(res.total);
        setPages(Math.max(1, res.pages));
        setListError(null);
        setListLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setListError(normalizeDesktopApiError(err).msg);
        setListLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [authStatus, pageCurrent, appliedKeyword, typeFilter, readFilter, refreshSeq, reloadNonce]);

  // 选中条目变化时拉取完整详情（服务端自动标已读并同步跨窗未读数）
  useEffect(() => {
    if (!selectedId || authStatus !== 'authenticated') {
      return;
    }
    let cancelled = false;
    void getNoticeInboxDetail(selectedId)
      .then((vo) => {
        if (cancelled) return;
        setDetail(vo);
        setDetailLoading(false);
        const wasUnread = recordsRef.current.some((row) => row.id === vo.id && row.isRead === 0);
        setRecords((prev) =>
          prev.map((row) => {
            if (row.id !== vo.id) return row;
            return { ...row, isRead: 1, readTime: vo.readTime ?? row.readTime };
          }),
        );
        if (wasUnread) {
          void syncNow().catch(() => {});
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setDetailLoading(false);
        toast.error(normalizeDesktopApiError(err).msg);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, authStatus, syncNow]);

  const handleSelectNotice = (item: NoticeInboxVO) => {
    setDetailLoading(true);
    const next = new URLSearchParams(searchParams);
    next.set('noticeId', item.id);
    setSearchParams(next, { replace: true });
  };

  const handleSearchSubmit = (event: FormEvent) => {
    event.preventDefault();
    setListLoading(true);
    setPageCurrent(1);
    setAppliedKeyword(keywordInput.trim());
  };

  const handleManualSync = async () => {
    setSyncing(true);
    try {
      await syncNow();
      setReloadNonce((n) => n + 1);
      toast.success('收件箱已与服务端完成同步');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setSyncing(false);
    }
  };

  const handleMarkSingleRead = async (item: NoticeInboxVO) => {
    try {
      await markNoticeRead(item.id);
      setRecords((prev) =>
        prev.map((row) => (row.id === item.id ? { ...row, isRead: 1 } : row)),
      );
      if (detail?.id === item.id) {
        setDetail({ ...detail, isRead: 1 });
      }
      await syncNow().catch(() => {});
      toast.success('已标记为已读');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const handleMarkAllRead = async () => {
    setMarkingAll(true);
    try {
      await markAllNoticesRead();
      setRecords((prev) => prev.map((row) => ({ ...row, isRead: 1 })));
      if (detail) {
        setDetail({ ...detail, isRead: 1 });
      }
      await syncNow().catch(() => {});
      toast.success('已将全部未读通知标记为已读');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setMarkingAll(false);
    }
  };

  const handleHideNotice = async (id: string) => {
    try {
      await hideNoticeItem(id);
      setRecords((prev) => prev.filter((row) => row.id !== id));
      setTotal((prev) => Math.max(0, prev - 1));
      if (selectedId === id) {
        const next = new URLSearchParams(searchParams);
        next.delete('noticeId');
        setSearchParams(next, { replace: true });
        setDetail(null);
      }
      await syncNow().catch(() => {});
      toast.success('已隐藏该条通知');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const handleDispatchBizUrl = async (bizUrl: string) => {
    const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;
    const webBase = activeProfile?.webAdminUrl || BRAND_CONFIG.defaultWebAdminUrl || '';
    try {
      await dispatchBizUrl(bizUrl, {
        activeExtensionIds: enabledExtensions,
        webAdminUrl: webBase,
        navigateMain: (route) => navigate(route),
        openDrawerInMain: (tabId, focusId) => openDrawer(tabId, focusId),
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleMutedType = (typeKey: 'ANNOUNCEMENT' | 'MESSAGE') => {
    setPrefDraft((prev) => {
      const exists = prev.mutedTypes.includes(typeKey);
      return {
        ...prev,
        mutedTypes: exists
          ? prev.mutedTypes.filter((item) => item !== typeKey)
          : [...prev.mutedTypes, typeKey],
      };
    });
  };

  const handleSavePreferences = async (event: FormEvent) => {
    event.preventDefault();
    try {
      const saved = await updatePreferences({
        dndEnabled: prefDraft.dndEnabled,
        dndStartTime: prefDraft.dndEnabled ? prefDraft.dndStartTime || '22:00' : null,
        dndEndTime: prefDraft.dndEnabled ? prefDraft.dndEndTime || '08:00' : null,
        mutedTypes: prefDraft.mutedTypes,
        allowUrgentBreakthrough: prefDraft.allowUrgentBreakthrough,
      });
      setPrefDraft(saved);
      toast.success('跨端专注免打扰偏好已保存并同步生效');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const streamBadge =
    runtimeMode !== 'tauri'
      ? {
          text: '浏览器预览',
          cls: 'border-border bg-subtle text-ink-secondary',
        }
      : streamMode === 'connected'
        ? {
            text: '实时连接',
            cls: 'border-brand/30 bg-brand-soft text-brand',
          }
        : streamMode === 'polling_fallback'
          ? {
              text: '60s 轮询降级',
              cls: 'border-warning/30 bg-warning-soft text-warning',
            }
          : streamMode === 'connecting'
            ? {
                text: '重连中',
                cls: 'border-border bg-subtle text-ink-secondary',
              }
            : {
                text: '未连接',
                cls: 'border-border bg-subtle text-ink-muted',
              };

  return (
    <div
      data-testid="ext-notice-inbox-view"
      className="mx-auto flex h-full w-full max-w-6xl flex-col gap-3"
    >
      {/* 顶部标题与全局动作条 */}
      <header className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-[var(--solid-desktop-radius-md)] bg-brand-soft text-brand">
            <Bell className="h-4 w-4" aria-hidden="true" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-base font-semibold tracking-tight text-ink">站内收件箱</h1>
              <span
                data-testid="ext-notice-inbox-unread-count"
                className="rounded-full bg-brand-soft px-2 py-0.5 font-mono text-[11px] font-semibold text-brand tabular-nums"
              >
                {effectiveUnread} 未读
              </span>
              <span
                data-testid="ext-notice-stream-badge"
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${streamBadge.cls}`}
              >
                <Radio className="h-3 w-3" aria-hidden="true" />
                <span>{streamBadge.text}</span>
              </span>
            </div>
            <p className="text-[11px] text-ink-secondary">
              由 Rust 原生单点 SSE 通道与离线隔离库游标共同驱动，实时联动导航角标、聚焦首页与系统托盘。
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="ext-notice-sync-btn"
            disabled={syncing || authStatus !== 'authenticated'}
            onClick={() => void handleManualSync()}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>同步刷新</span>
          </Button>

          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="ext-notice-read-all-btn"
            disabled={markingAll || authStatus !== 'authenticated'}
            onClick={() => void handleMarkAllRead()}
          >
            <CheckCheck className="h-3.5 w-3.5" aria-hidden="true" />
            <span>全部已读</span>
          </Button>

          <Button
            type="button"
            variant={dndPanelOpen || preferences.dndEnabled ? 'primary' : 'secondary'}
            size="sm"
            data-testid="ext-notice-dnd-toggle-btn"
            onClick={() => {
              const nextOpen = !dndPanelOpen;
              setDndPanelOpen(nextOpen);
              if (nextOpen) {
                setPrefDraft(preferences);
              }
            }}
          >
            {preferences.dndEnabled ? (
              <BellOff className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{preferences.dndEnabled ? '免打扰已开' : '专注免打扰'}</span>
          </Button>
        </div>
      </header>

      {/* 跨端专注免打扰与锁屏防窥配置面板 */}
      {dndPanelOpen ? (
        <form
          onSubmit={(e) => void handleSavePreferences(e)}
          data-testid="ext-notice-dnd-panel"
          className="flex flex-col gap-3 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-xs font-semibold text-ink">专注免打扰与系统通知偏好</h2>
              <p className="mt-0.5 text-[11px] text-ink-secondary">
                配置跨端同步落库，并在 Rust 原生通知派发层即时生效（仍照常入箱并刷新未读数）。
              </p>
            </div>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-ink">
              <input
                type="checkbox"
                data-testid="ext-notice-dnd-enabled"
                checked={prefDraft.dndEnabled}
                onChange={(e) =>
                  setPrefDraft((prev) => ({
                    ...prev,
                    dndEnabled: e.target.checked,
                    dndStartTime: prev.dndStartTime || '22:00',
                    dndEndTime: prev.dndEndTime || '08:00',
                  }))
                }
                className="h-4 w-4 accent-[var(--solid-desktop-brand)]"
              />
              <span>开启专注免打扰时段</span>
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            {/* 时段配置（完整支持跨午夜如 22:00 ~ 08:00） */}
            <div className="rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle p-3">
              <div className="text-[11px] font-medium text-ink">免打扰时段</div>
              <div className="mt-2 flex items-center gap-2">
                <input
                  type="time"
                  aria-label="免打扰开始时间"
                  data-testid="ext-notice-dnd-start"
                  disabled={!prefDraft.dndEnabled}
                  value={prefDraft.dndStartTime ?? '22:00'}
                  onChange={(e) =>
                    setPrefDraft((prev) => ({ ...prev, dndStartTime: e.target.value }))
                  }
                  className="h-8 flex-1 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2 font-mono text-xs text-ink outline-none focus:border-brand disabled:opacity-50"
                />
                <span className="text-xs text-ink-muted">至</span>
                <input
                  type="time"
                  aria-label="免打扰结束时间"
                  data-testid="ext-notice-dnd-end"
                  disabled={!prefDraft.dndEnabled}
                  value={prefDraft.dndEndTime ?? '08:00'}
                  onChange={(e) =>
                    setPrefDraft((prev) => ({ ...prev, dndEndTime: e.target.value }))
                  }
                  className="h-8 flex-1 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2 font-mono text-xs text-ink outline-none focus:border-brand disabled:opacity-50"
                />
              </div>
              <p className="mt-1.5 text-[10px] text-ink-muted">
                {prefDraft.dndEnabled &&
                isOvernightRange(prefDraft.dndStartTime, prefDraft.dndEndTime)
                  ? '已识别跨午夜免打扰时段（次日结束时间前持续生效）。'
                  : '支持跨午夜时段（如 22:00 至次日 08:00）。'}
              </p>
            </div>

            {/* 静音体裁 */}
            <div className="rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle p-3">
              <div className="text-[11px] font-medium text-ink">静音弹窗的通知体裁</div>
              <div className="mt-2 flex flex-col gap-1.5 text-xs text-ink-regular">
                <label className="inline-flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    data-testid="ext-notice-mute-announcement"
                    checked={prefDraft.mutedTypes.includes('ANNOUNCEMENT')}
                    onChange={() => toggleMutedType('ANNOUNCEMENT')}
                    className="h-3.5 w-3.5 accent-[var(--solid-desktop-brand)]"
                  />
                  <span>静音「系统公告」（ANNOUNCEMENT）</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    data-testid="ext-notice-mute-message"
                    checked={prefDraft.mutedTypes.includes('MESSAGE')}
                    onChange={() => toggleMutedType('MESSAGE')}
                    className="h-3.5 w-3.5 accent-[var(--solid-desktop-brand)]"
                  />
                  <span>静音「站内通知」（MESSAGE）</span>
                </label>
              </div>
            </div>

            {/* 紧急穿透与锁屏防窥 */}
            <div className="rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle p-3">
              <div className="text-[11px] font-medium text-ink">紧急穿透与锁屏防窥</div>
              <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-xs text-ink-regular">
                <input
                  type="checkbox"
                  data-testid="ext-notice-allow-urgent"
                  checked={prefDraft.allowUrgentBreakthrough}
                  onChange={(e) =>
                    setPrefDraft((prev) => ({
                      ...prev,
                      allowUrgentBreakthrough: e.target.checked,
                    }))
                  }
                  className="h-3.5 w-3.5 accent-[var(--solid-desktop-brand)]"
                />
                <span>允许「紧急（URGENT）」通知穿透免打扰</span>
              </label>
              <div className="mt-2 flex items-start gap-1.5 text-[10px] leading-relaxed text-ink-muted">
                <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
                <span>
                  快捷 PIN 锁屏态下普通通知静默入箱，紧急穿透通知强制脱敏为「收到 1 条紧急通知，请解锁工作台查看」，严禁泄露标题或正文。
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setDndPanelOpen(false)}
            >
              收起
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              data-testid="ext-notice-dnd-save-btn"
              disabled={savingPreferences || authStatus !== 'authenticated'}
            >
              {savingPreferences ? '保存中…' : '保存免打扰偏好'}
            </Button>
          </div>
        </form>
      ) : null}

      {/* 检索与过滤工具栏 */}
      <section className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface px-3 py-2 shadow-xs">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas p-0.5 text-[11px]">
            {(
              [
                { key: '', label: '全部体裁' },
                { key: 'ANNOUNCEMENT', label: '系统公告' },
                { key: 'MESSAGE', label: '站内通知' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.key || 'all'}
                type="button"
                data-testid={`ext-notice-type-tab-${tab.key || 'ALL'}`}
                onClick={() => {
                  setListLoading(true);
                  setPageCurrent(1);
                  setTypeFilter(tab.key);
                }}
                className={`cursor-pointer rounded px-2.5 py-1 font-medium transition-colors ${
                  typeFilter === tab.key
                    ? 'bg-brand-soft text-brand'
                    : 'text-ink-secondary hover:text-ink'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="inline-flex rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas p-0.5 text-[11px]">
            {(
              [
                { key: 'all', label: '全部状态' },
                { key: 'unread', label: '仅未读' },
                { key: 'read', label: '仅已读' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.key}
                type="button"
                data-testid={`ext-notice-read-tab-${tab.key}`}
                onClick={() => {
                  setListLoading(true);
                  setPageCurrent(1);
                  setReadFilter(tab.key);
                }}
                className={`cursor-pointer rounded px-2.5 py-1 font-medium transition-colors ${
                  readFilter === tab.key
                    ? 'bg-brand-soft text-brand'
                    : 'text-ink-secondary hover:text-ink'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <form onSubmit={handleSearchSubmit} className="flex items-center gap-1.5">
          <div className="relative">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted"
              aria-hidden="true"
            />
            <input
              type="text"
              data-testid="ext-notice-search-input"
              placeholder="按通知标题搜索…"
              value={keywordInput}
              onChange={(e) => setKeywordInput(e.target.value)}
              className="h-8 w-48 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas pr-2.5 pl-8 text-xs text-ink outline-none focus:border-brand"
            />
          </div>
          <Button type="submit" variant="secondary" size="sm">
            搜索
          </Button>
        </form>
      </section>

      {/* 主体：左列表 + 右详情双栏 */}
      <section className="grid min-h-[420px] flex-1 grid-cols-1 gap-3 lg:grid-cols-12">
        {/* 左列表 */}
        <div
          data-testid="ext-notice-list"
          className="flex flex-col justify-between rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface shadow-xs lg:col-span-5"
        >
          <div className="flex-1 divide-y divide-border-light overflow-y-auto">
            {authStatus !== 'authenticated' ? (
              <div className="p-6 text-center text-xs text-ink-muted">
                当前处于离线受控态，网络恢复后将自动同步最新站内通知。
              </div>
            ) : listError ? (
              <div className="p-6 text-center text-xs text-danger">{listError}</div>
            ) : listLoading && records.length === 0 ? (
              <div className="p-6 text-center text-xs text-ink-muted">正在加载收件箱…</div>
            ) : records.length === 0 ? (
              <div className="p-8 text-center text-xs text-ink-muted">
                当前筛选条件下暂无站内通知。
              </div>
            ) : (
              records.map((item) => {
                const isSelected = selectedId === item.id;
                const levelMeta = noticeLevelMeta(item.level);
                return (
                  <div
                    key={item.id}
                    data-testid={`ext-notice-item-${item.id}`}
                    className={`flex items-start justify-between gap-2 px-3.5 py-3 transition-colors ${
                      isSelected ? 'bg-brand-soft/60' : 'hover:bg-subtle'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => handleSelectNotice(item)}
                      className="min-w-0 flex-1 cursor-pointer text-left"
                    >
                      <div className="flex items-center gap-1.5">
                        <span
                          aria-label={item.isRead === 0 ? '未读' : '已读'}
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            item.isRead === 0 ? 'bg-brand' : 'bg-transparent'
                          }`}
                        />
                        {levelMeta ? (
                          <span
                            className={`shrink-0 rounded border px-1 py-0.2 text-[10px] font-medium ${levelMeta.className}`}
                          >
                            {levelMeta.label}
                          </span>
                        ) : null}
                        <span className="shrink-0 rounded bg-subtle px-1.5 py-0.2 text-[10px] text-ink-secondary">
                          {noticeTypeLabel(item.noticeType)}
                        </span>
                        <span className="ml-auto shrink-0 font-mono text-[10px] text-ink-muted">
                          {item.publishTime ? item.publishTime.slice(0, 16) : ''}
                        </span>
                      </div>
                      <p
                        className={`mt-1.5 line-clamp-2 text-xs leading-snug ${
                          item.isRead === 0 ? 'font-semibold text-ink' : 'text-ink-secondary'
                        }`}
                      >
                        {item.title}
                      </p>
                    </button>

                    <div className="flex shrink-0 flex-col items-center gap-1 pt-0.5">
                      {item.isRead === 0 ? (
                        <button
                          type="button"
                          title="标记已读"
                          aria-label={`标记 ${item.title} 为已读`}
                          data-testid={`ext-notice-mark-read-${item.id}`}
                          onClick={() => void handleMarkSingleRead(item)}
                          className="cursor-pointer rounded p-1 text-ink-muted hover:bg-canvas hover:text-brand"
                        >
                          <MailOpen className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        title="从收件箱隐藏"
                        aria-label={`隐藏 ${item.title}`}
                        data-testid={`ext-notice-hide-${item.id}`}
                        onClick={() => void handleHideNotice(item.id)}
                        className="cursor-pointer rounded p-1 text-ink-muted hover:bg-danger-soft hover:text-danger"
                      >
                        <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <footer className="flex items-center justify-between border-t border-border-light px-3 py-2 text-[11px] text-ink-secondary">
            <span>
              共 <strong className="font-mono text-ink">{total}</strong> 条 · 第 {pageCurrent} /{' '}
              {pages} 页
            </span>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pageCurrent <= 1}
                onClick={() => {
                  setListLoading(true);
                  setPageCurrent((p) => Math.max(1, p - 1));
                }}
              >
                上一页
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pageCurrent >= pages}
                onClick={() => {
                  setListLoading(true);
                  setPageCurrent((p) => Math.min(pages, p + 1));
                }}
              >
                下一页
              </Button>
            </div>
          </footer>
        </div>

        {/* 右详情 */}
        <article
          data-testid="ext-notice-detail"
          className="flex flex-col rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-5 shadow-xs lg:col-span-7"
        >
          {detailLoading ? (
            <div className="flex flex-1 items-center justify-center text-xs text-ink-muted">
              正在读取通知正文并同步已读状态…
            </div>
          ) : !detail ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center text-ink-muted">
              <Bell className="h-7 w-7 opacity-40" aria-hidden="true" />
              <p className="text-xs">从左侧列表选择任意一条通知查看完整正文与关联业务入口。</p>
            </div>
          ) : (
            <div className="flex h-full flex-col justify-between gap-4">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded bg-subtle px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
                    {noticeTypeLabel(detail.noticeType)}
                  </span>
                  {noticeLevelMeta(detail.level) ? (
                    <span
                      className={`rounded border px-2 py-0.5 text-[11px] font-medium ${noticeLevelMeta(detail.level)!.className}`}
                    >
                      {noticeLevelMeta(detail.level)!.label}
                    </span>
                  ) : null}
                  <span className="rounded bg-brand-soft px-2 py-0.5 text-[11px] text-brand">
                    {detail.isRead === 1 ? '已读' : '未读'}
                  </span>
                </div>

                <h2
                  data-testid="ext-notice-detail-title"
                  className="mt-3 text-base font-semibold leading-snug text-ink"
                >
                  {detail.title}
                </h2>

                <div className="mt-1.5 flex flex-wrap items-center gap-3 font-mono text-[11px] text-ink-muted">
                  {detail.publishTime ? <span>发布时间：{detail.publishTime}</span> : null}
                  {detail.readTime ? <span>阅读时间：{detail.readTime}</span> : null}
                </div>

                <div
                  data-testid="ext-notice-detail-content"
                  className="mt-4 rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-canvas p-4 text-xs leading-relaxed break-words whitespace-pre-wrap text-ink-regular"
                >
                  {detail.content?.trim() || '该条通知暂无正文内容。'}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-light pt-3">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="ext-notice-detail-hide-btn"
                  onClick={() => void handleHideNotice(detail.id)}
                >
                  <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>隐藏此条</span>
                </Button>

                {detail.bizUrl ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    data-testid="ext-notice-biz-url-btn"
                    onClick={() => void handleDispatchBizUrl(detail.bizUrl!)}
                  >
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>前往关联业务</span>
                  </Button>
                ) : null}
              </div>
            </div>
          )}
        </article>
      </section>
    </div>
  );
}
