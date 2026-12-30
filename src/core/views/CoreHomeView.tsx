import {
  Bookmark,
  Building2,
  ClipboardList,
  Database,
  ExternalLink,
  Layers,
  Lock,
  Monitor,
  Pencil,
  Plus,
  Scissors,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import type { ExtensionFocusCardSlot } from '@/app/extension-wiring';
import {
  SOLID_EVENTS,
  buildSafeWebAdminBookmarkUrl,
  deleteWebBookmark,
  listClipboardHistory,
  listWebBookmarks,
  normalizeCaptureError,
  normalizeDesktopApiError,
  openMacScreenRecordingSettings,
  openSafeExternalUrl,
  saveWebBookmark,
  startScreenCapture,
  useTauriEvent,
  type WebBookmark,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { translate } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';

/**
 * 纯内核常驻「今日聚焦」主视图。
 *
 * 核心能力：
 * 1. 展示员工时段问候语、当前连接环境 / 归属租户 / 离线隔离库与运行形态基线；
 * 2. 提供 3 项纯内核高频原生动作卡（全局截屏标注、本地剪贴板历史实时计数、6 位快捷 PIN 锁屏）；
 * 3. 提供 Web 后台快捷书签区（内置用户与权限 / 在线会话治理 / 个人中心 3 条默认书签，支持本地增删改自定义书签，
 *    经系统浏览器打开 `<webAdminUrl><path>`，严禁在 URL 拼接 `satoken-admin`）；
 * 4. 底部按双重门控动态挂载 `extension-wiring` `focusCards` 扩展聚合卡片（零扩展时零假占位）。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface CoreHomeViewProps {
  focusCards: readonly ExtensionFocusCardSlot[];
  activeExtensionIds: readonly string[];
}

function getTimeGreeting(locale: 'zh-CN' | 'en-US'): string {
  const hour = new Date().getHours();
  if (locale === 'en-US') {
    if (hour < 12) return 'Good morning';
    if (hour < 18) return 'Good afternoon';
    return 'Good evening';
  }
  if (hour < 12) return '早上好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

export function CoreHomeView({ focusCards, activeExtensionIds }: CoreHomeViewProps) {
  const navigate = useNavigate();
  const runtimeMode = useShellStore((s) => s.runtimeMode);
  const platform = useShellStore((s) => s.platform);
  const appVersion = useShellStore((s) => s.appVersion);
  const urlScheme = useShellStore((s) => s.urlScheme);
  const effectiveLocale = useShellStore((s) => s.effectiveLocale);
  const profiles = useShellStore((s) => s.profiles);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const authStatus = useShellStore((s) => s.authStatus);
  const currentUser = useShellStore((s) => s.currentUser);
  const pinEnabled = useShellStore((s) => s.pinEnabled);
  const lockNow = useShellStore((s) => s.lockNow);

  const [clipboardCount, setClipboardCount] = useState(0);
  const [bookmarks, setBookmarks] = useState<WebBookmark[]>([]);
  const [bookmarkFormOpen, setBookmarkFormOpen] = useState(false);
  const [editingBookmarkId, setEditingBookmarkId] = useState<string | null>(null);
  const [bmTitle, setBmTitle] = useState('');
  const [bmPath, setBmPath] = useState('/system/');
  const [bmDesc, setBmDesc] = useState('');
  const [bmBusy, setBmBusy] = useState(false);

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;
  const t = (key: Parameters<typeof translate>[1]) => translate(effectiveLocale, key);

  useEffect(() => {
    let cancelled = false;
    void listWebBookmarks()
      .then((rows) => {
        if (!cancelled) setBookmarks(rows);
      })
      .catch(() => {
        // ignore
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (runtimeMode !== 'tauri') return;
    let cancelled = false;
    void listClipboardHistory({ limit: 1 })
      .then((resp) => {
        if (!cancelled) setClipboardCount(resp.totalCount);
      })
      .catch(() => {
        // ignore
      });
    return () => {
      cancelled = true;
    };
  }, [runtimeMode]);

  useTauriEvent<void>(
    SOLID_EVENTS.CLIPBOARD_CHANGED,
    () => {
      void listClipboardHistory({ limit: 1 })
        .then((resp) => setClipboardCount(resp.totalCount))
        .catch(() => {});
    },
    runtimeMode === 'tauri',
  );

  const resolveWebAdminBase = () =>
    (activeProfile?.webAdminUrl || BRAND_CONFIG.defaultWebAdminUrl || '').trim();

  const handleOpenWebPath = async (relativePath = '/') => {
    const base = resolveWebAdminBase();
    if (!base) {
      toast.info(t('home.openWebAdminNoUrl'));
      return;
    }
    try {
      const safeUrl = buildSafeWebAdminBookmarkUrl(base, relativePath);
      await openSafeExternalUrl(safeUrl);
    } catch (error) {
      toast.error(normalizeDesktopApiError(error).msg);
    }
  };

  const handleQuickCapture = async () => {
    try {
      await startScreenCapture();
    } catch (err) {
      const captureErr = normalizeCaptureError(err);
      if (captureErr.kind === 'permission_denied' && captureErr.canOpenSystemSettings) {
        toast.warning(captureErr.message, {
          action: {
            label: '打开系统录屏设置',
            onClick: () => {
              void openMacScreenRecordingSettings();
            },
          },
        });
      } else {
        toast.error(captureErr.message);
      }
    }
  };

  const handleQuickPinAction = async () => {
    if (!pinEnabled) {
      void navigate('/main/settings?tab=security');
      return;
    }
    try {
      await lockNow();
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const openNewBookmarkForm = () => {
    setEditingBookmarkId(null);
    setBmTitle('');
    setBmPath('/system/');
    setBmDesc('');
    setBookmarkFormOpen(true);
  };

  const openEditBookmarkForm = (bm: WebBookmark) => {
    setEditingBookmarkId(bm.id);
    setBmTitle(bm.title);
    setBmPath(bm.path);
    setBmDesc(bm.description);
    setBookmarkFormOpen(true);
  };

  const handleSaveBookmark = async (event: FormEvent) => {
    event.preventDefault();
    setBmBusy(true);
    try {
      const updated = await saveWebBookmark({
        id: editingBookmarkId,
        title: bmTitle,
        path: bmPath,
        description: bmDesc,
      });
      setBookmarks(updated);
      setBookmarkFormOpen(false);
      toast.success(editingBookmarkId ? '已更新自定义书签' : '已添加 Web 后台快捷书签');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setBmBusy(false);
    }
  };

  const handleDeleteBookmark = async (id: string) => {
    try {
      const updated = await deleteWebBookmark(id);
      setBookmarks(updated);
      toast.success('已删除自定义书签');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const greetingName = currentUser?.nickname || currentUser?.username || '';
  const greetingPrefix = getTimeGreeting(effectiveLocale);

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-ink">
            {t('home.title')}
            {greetingName ? (
              <span className="ml-2 text-sm font-normal text-ink-secondary">
                · {greetingPrefix}，{greetingName}
              </span>
            ) : null}
          </h1>
          <p className="mt-1 text-xs text-ink-secondary">{t('home.subtitle')}</p>
        </div>
        <Button variant="secondary" size="sm" onClick={() => void handleOpenWebPath('/')}>
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t('home.openWebAdmin')}</span>
        </Button>
      </header>

      {runtimeMode === 'browser' ? (
        <section
          role="status"
          className="rounded-[var(--solid-desktop-radius-lg)] border border-warning/30 bg-warning-soft px-3.5 py-2.5 text-xs text-ink"
        >
          {t('home.browserFallbackNotice')}
        </section>
      ) : null}

      {activeExtensionIds.length === 0 ? (
        <section
          data-testid="home-pure-kernel-hint"
          className="flex items-start gap-2.5 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface px-4 py-3 shadow-xs"
        >
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-brand" aria-hidden="true" />
          <p className="text-xs leading-relaxed text-ink-regular">{t('home.pureKernelHint')}</p>
        </section>
      ) : null}

      {/* 纯内核 3 项高频原生动作卡 */}
      <section className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <div className="flex flex-col justify-between gap-3 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold text-ink">
              <Scissors className="h-4 w-4 text-brand" aria-hidden="true" />
              <span>全局截屏与选区标注</span>
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-ink-secondary">
              单屏零落盘冻结抓帧，支持矩形/箭头/马赛克/文字标注与一键复制或另存 PNG。
            </p>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="home-quick-capture"
            disabled={runtimeMode !== 'tauri'}
            onClick={() => void handleQuickCapture()}
          >
            立即截屏 (Alt+Shift+A)
          </Button>
        </div>

        <div className="flex flex-col justify-between gap-3 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
          <div>
            <div className="flex items-center justify-between gap-2 text-xs font-semibold text-ink">
              <span className="flex items-center gap-2">
                <ClipboardList className="h-4 w-4 text-brand" aria-hidden="true" />
                <span>本地剪贴板历史</span>
              </span>
              <span
                data-testid="home-clipboard-count"
                className="rounded-full bg-brand-soft px-2 py-0.5 font-mono text-[10px] text-brand tabular-nums"
              >
                {clipboardCount} 条
              </span>
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-ink-secondary">
              仅存本机隔离库 · 零上云；支持中文 FTS5 秒搜、置顶与隐私暂停。
            </p>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="home-quick-clipboard"
            onClick={() => void navigate('/main/clipboard')}
          >
            查看本地剪贴板
          </Button>
        </div>

        <div className="flex flex-col justify-between gap-3 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
          <div>
            <div className="flex items-center justify-between gap-2 text-xs font-semibold text-ink">
              <span className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-brand" aria-hidden="true" />
                <span>6 位快捷 PIN 锁屏</span>
              </span>
              <span className="rounded-full bg-subtle px-2 py-0.5 text-[10px] text-ink-secondary">
                {pinEnabled ? '已启用' : '未启用'}
              </span>
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-ink-secondary">
              离席瞬时防窥遮蔽并自动暂停剪贴板采集，断网离线亦可安全解锁。
            </p>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="home-quick-pin"
            onClick={() => void handleQuickPinAction()}
          >
            {pinEnabled ? '立即锁屏 (Ctrl+Shift+L)' : '前往启用 6 位 PIN'}
          </Button>
        </div>
      </section>

      {/* Web 后台安全直达快捷书签区（内置 3 项 + 本地自定义 CRUD，严禁 URL 含 satoken-admin） */}
      <section
        data-testid="home-web-bookmarks"
        className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs"
      >
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-ink">
            <Bookmark className="h-4 w-4 text-brand" aria-hidden="true" />
            <span>Web 管理后台快捷书签</span>
            <span className="text-[11px] font-normal text-ink-muted">
              经系统浏览器直达，URL 零令牌拼接
            </span>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="home-bookmark-add-btn"
            onClick={openNewBookmarkForm}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>新增书签</span>
          </Button>
        </div>

        {bookmarkFormOpen ? (
          <form
            onSubmit={(e) => void handleSaveBookmark(e)}
            data-testid="home-bookmark-form"
            className="mb-3 grid grid-cols-1 gap-2.5 rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle p-3 sm:grid-cols-3"
          >
            <div className="flex flex-col gap-1">
              <label htmlFor="bm-title" className="text-[11px] font-medium text-ink-secondary">
                书签名称
              </label>
              <input
                id="bm-title"
                type="text"
                required
                placeholder="如：审计日志"
                value={bmTitle}
                onChange={(e) => setBmTitle(e.target.value)}
                className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 text-xs text-ink outline-none focus:border-brand"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="bm-path" className="text-[11px] font-medium text-ink-secondary">
                站内相对路由
              </label>
              <input
                id="bm-path"
                type="text"
                required
                placeholder="/system/oper-log"
                value={bmPath}
                onChange={(e) => setBmPath(e.target.value)}
                className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 font-mono text-xs text-ink outline-none focus:border-brand"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="bm-desc" className="text-[11px] font-medium text-ink-secondary">
                简短说明（可选）
              </label>
              <input
                id="bm-desc"
                type="text"
                placeholder="直达 Web 后台对应治理页"
                value={bmDesc}
                onChange={(e) => setBmDesc(e.target.value)}
                className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 text-xs text-ink outline-none focus:border-brand"
              />
            </div>

            <div className="flex justify-end gap-2 sm:col-span-3">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setBookmarkFormOpen(false)}
              >
                取消
              </Button>
              <Button type="submit" variant="primary" size="sm" disabled={bmBusy}>
                {editingBookmarkId ? '保存修改' : '保存书签'}
              </Button>
            </div>
          </form>
        ) : null}

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {bookmarks.map((bm) => (
            <div
              key={bm.id}
              data-testid={`bookmark-card-${bm.id}`}
              className="flex items-start justify-between gap-2 rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-canvas p-3 transition-colors hover:border-brand"
            >
              <button
                type="button"
                onClick={() => void handleOpenWebPath(bm.path)}
                className="min-w-0 flex-1 cursor-pointer text-left"
              >
                <div className="flex items-center gap-1.5 text-xs font-medium text-ink">
                  <span className="truncate">{bm.title}</span>
                  <ExternalLink className="h-3 w-3 shrink-0 text-ink-muted" aria-hidden="true" />
                </div>
                <div className="mt-0.5 truncate font-mono text-[10px] text-brand">{bm.path}</div>
                <p className="mt-1 line-clamp-1 text-[11px] text-ink-muted">{bm.description}</p>
              </button>

              {!bm.builtin ? (
                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    aria-label={`编辑书签 ${bm.title}`}
                    onClick={() => openEditBookmarkForm(bm)}
                    className="cursor-pointer rounded p-1 text-ink-muted hover:bg-subtle hover:text-ink"
                  >
                    <Pencil className="h-3 w-3" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label={`删除书签 ${bm.title}`}
                    onClick={() => void handleDeleteBookmark(bm.id)}
                    className="cursor-pointer rounded p-1 text-ink-muted hover:bg-danger-soft hover:text-danger"
                  >
                    <Trash2 className="h-3 w-3" aria-hidden="true" />
                  </button>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </section>

      {/* 运行宿主与隔离库环境基线 */}
      <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
        <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-ink">
          <Monitor className="h-4 w-4 text-brand" aria-hidden="true" />
          <span>{t('home.runtimeCardTitle')}</span>
        </div>

        <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-3 py-2.5">
            <dt className="text-[11px] text-ink-muted">连接环境与归属租户</dt>
            <dd className="mt-1 flex items-center gap-1.5 text-xs font-medium text-ink">
              <Building2 className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
              <span className="truncate">
                {activeProfile?.name || '未配置'} · {currentUser?.tenantName || '默认租户'}
              </span>
            </dd>
          </div>

          <div className="rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-3 py-2.5">
            <dt className="text-[11px] text-ink-muted">离线隔离库态</dt>
            <dd className="mt-1 flex items-center gap-1.5 text-xs font-medium text-ink">
              <Database className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
              <span>
                {authStatus === 'offline' ? '离线受控工作态' : '已按三元组物理隔离'}
              </span>
            </dd>
          </div>

          <div className="rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-3 py-2.5">
            <dt className="text-[11px] text-ink-muted">
              {t('home.platformLabel')} · {t('home.schemeLabel')}
            </dt>
            <dd className="mt-1 font-mono text-xs font-medium text-ink">
              {platform} · {urlScheme}://
            </dd>
          </div>

          <div className="rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-3 py-2.5">
            <dt className="text-[11px] text-ink-muted">{t('home.extensionsLabel')}</dt>
            <dd className="mt-1 flex items-center gap-1.5 text-xs font-medium text-ink">
              <Layers className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
              <span>
                {activeExtensionIds.length} / 7 · v{appVersion}
              </span>
            </dd>
          </div>
        </dl>
      </section>

      {/* 扩展聚焦聚合卡片槽位 */}
      {focusCards.length > 0 ? (
        <section
          data-testid="home-extension-focus-cards"
          className="grid grid-cols-1 gap-3 md:grid-cols-2"
        >
          {focusCards.map((slot) => {
            const CardComponent = slot.component;
            return <CardComponent key={slot.id} />;
          })}
        </section>
      ) : null}
    </div>
  );
}
