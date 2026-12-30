import {
  Command,
  ExternalLink,
  LayoutGrid,
  Lock,
  Power,
  Scissors,
  Server,
  Settings,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { useEffect } from 'react';
import { toast } from 'sonner';
import type { ExtensionTrayFeedSlot } from '@/app/extension-wiring';
import {
  SOLID_EVENTS,
  buildSafeWebAdminBookmarkUrl,
  focusMainWindow,
  hideTrayPopoverWindow,
  normalizeCaptureError,
  openSafeExternalUrl,
  quitDesktopApp,
  startScreenCapture,
  toggleSpotlightWindow,
  useTauriEvent,
  type ExtensionHubSnapshot,
  type ShellSnapshot,
} from '@/bridge';
import { SolidBrandMark } from '@/core/components/SolidBrandMark';
import { BRAND_CONFIG } from '@/core/config/brand';
import { dispatchBizUrl } from '@/core/routing/biz-url';
import { useShellStore } from '@/core/state/shell-store';

/**
 * 系统托盘贴靠弹层视图（`#/tray-popover`，预热常驻、失焦仅隐藏）。
 *
 * 展示当前连接配置与在线/离线态、纯内核高频快捷动作（打开主窗、截屏标注、呼出 Spotlight、一键锁屏、直达 Web 后台），
 * 并按双重门控动态挂载 `extension-wiring` `trayFeeds` 未读计数与最近动态槽位（纯内核零扩展时优雅收起零占位）。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface TrayPopoverViewProps {
  trayFeeds: readonly ExtensionTrayFeedSlot[];
}

export function TrayPopoverView({ trayFeeds }: TrayPopoverViewProps) {
  const authStatus = useShellStore((s) => s.authStatus);
  const currentUser = useShellStore((s) => s.currentUser);
  const profiles = useShellStore((s) => s.profiles);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const enabledExtensions = useShellStore((s) => s.enabledExtensions);
  const extensionBadges = useShellStore((s) => s.extensionBadges);
  const extensionTrayFeeds = useShellStore((s) => s.extensionTrayFeeds);
  const pinEnabled = useShellStore((s) => s.pinEnabled);
  const pinLocked = useShellStore((s) => s.pinLocked);
  const hydrateFromHost = useShellStore((s) => s.hydrateFromHost);
  const hydrateExtensionHub = useShellStore((s) => s.hydrateExtensionHub);
  const applyHostSnapshot = useShellStore((s) => s.applyHostSnapshot);
  const applyExtensionHubSnapshot = useShellStore((s) => s.applyExtensionHubSnapshot);
  const lockNow = useShellStore((s) => s.lockNow);

  useEffect(() => {
    void hydrateFromHost().then(() => hydrateExtensionHub());
  }, [hydrateFromHost, hydrateExtensionHub]);

  useTauriEvent<ShellSnapshot>(SOLID_EVENTS.STATE_CHANGED, (snapshot) => {
    applyHostSnapshot(snapshot);
  });

  useTauriEvent<ExtensionHubSnapshot>(SOLID_EVENTS.EXT_BADGES_CHANGED, (hubSnapshot) => {
    applyExtensionHubSnapshot(hubSnapshot);
  });

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;
  const isSignedIn = authStatus === 'authenticated' || authStatus === 'offline';
  const totalUnread = trayFeeds.reduce((sum, feed) => {
    const hubCount = extensionBadges[feed.badgeKey ?? feed.extensionId] ?? 0;
    const count = hubCount > 0 ? hubCount : Math.max(0, feed.getBadgeCount());
    return sum + count;
  }, 0);
  const hubFeedItems = trayFeeds.flatMap((feed) => extensionTrayFeeds[feed.extensionId] ?? []);

  if (pinLocked) {
    return (
      <div
        data-testid="tray-popover-locked"
        className="flex h-full w-full flex-col items-center justify-center gap-2.5 bg-surface p-5 text-center text-ink"
      >
        <Lock className="h-6 w-6 text-brand" aria-hidden="true" />
        <p className="text-xs font-medium text-ink">工作台已锁定</p>
        <p className="text-[11px] text-ink-secondary">请返回主窗口输入 6 位本机快捷 PIN 解锁。</p>
        <button
          type="button"
          onClick={() => void focusMainWindow()}
          className="mt-1 cursor-pointer rounded-[var(--solid-desktop-radius-md)] bg-brand px-3 py-1.5 text-xs font-medium text-white hover:opacity-95"
        >
          前往主窗口解锁
        </button>
      </div>
    );
  }

  const handleCapture = async () => {
    await hideTrayPopoverWindow();
    try {
      await startScreenCapture();
    } catch (err) {
      toast.error(normalizeCaptureError(err).message);
    }
  };

  const handleOpenWebAdmin = async () => {
    const base = (activeProfile?.webAdminUrl || BRAND_CONFIG.defaultWebAdminUrl || '').trim();
    if (!base) {
      toast.info('尚未配置配套 Web 后台地址');
      return;
    }
    try {
      const safeUrl = buildSafeWebAdminBookmarkUrl(base, '/');
      await openSafeExternalUrl(safeUrl);
      await hideTrayPopoverWindow();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLock = async () => {
    try {
      await lockNow();
      await hideTrayPopoverWindow();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div
      data-testid="tray-popover-root"
      className="flex h-full w-full flex-col justify-between bg-surface text-ink select-none"
    >
      {/* 顶部：品牌 + 环境与在线/离线状态 */}
      <div className="border-b border-border px-3.5 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <SolidBrandMark size={18} />
            <span className="text-xs font-semibold text-ink">{BRAND_CONFIG.shortName}</span>
          </div>
          <span
            data-testid="tray-auth-status-pill"
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
              authStatus === 'authenticated'
                ? 'bg-brand-soft text-brand'
                : authStatus === 'offline'
                  ? 'bg-warning-soft text-warning'
                  : 'bg-subtle text-ink-muted'
            }`}
          >
            {authStatus === 'offline' ? (
              <WifiOff className="h-2.5 w-2.5" aria-hidden="true" />
            ) : (
              <Wifi className="h-2.5 w-2.5" aria-hidden="true" />
            )}
            <span>
              {authStatus === 'authenticated'
                ? '在线'
                : authStatus === 'offline'
                  ? '离线受控'
                  : '未登录'}
            </span>
          </span>
        </div>

        <div className="mt-2 flex items-center justify-between gap-2 rounded-[var(--solid-desktop-radius-md)] bg-subtle px-2.5 py-1.5 text-[11px]">
          <div className="flex min-w-0 items-center gap-1.5 text-ink-secondary">
            <Server className="h-3 w-3 shrink-0 text-brand" aria-hidden="true" />
            <span className="truncate font-medium text-ink">
              {activeProfile ? activeProfile.name : '未配置连接环境'}
            </span>
          </div>
          {currentUser ? (
            <span className="shrink-0 truncate text-ink-muted">
              {currentUser.nickname || currentUser.username}
            </span>
          ) : null}
        </div>
      </div>

      {/* 中部：高频快捷动作 + 扩展托盘未读与动态槽 */}
      <div className="flex flex-1 flex-col gap-2.5 overflow-y-auto px-3 py-2.5">
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            data-testid="tray-action-open-main"
            onClick={() => void focusMainWindow('/main/home')}
            className="flex cursor-pointer items-center gap-2 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:border-brand hover:bg-subtle"
          >
            <LayoutGrid className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
            <span>打开主窗口</span>
          </button>

          <button
            type="button"
            data-testid="tray-action-capture"
            onClick={() => void handleCapture()}
            className="flex cursor-pointer items-center gap-2 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:border-brand hover:bg-subtle"
          >
            <Scissors className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
            <span>截屏标注</span>
          </button>

          <button
            type="button"
            data-testid="tray-action-spotlight"
            onClick={() => void toggleSpotlightWindow()}
            className="flex cursor-pointer items-center gap-2 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:border-brand hover:bg-subtle"
          >
            <Command className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
            <span>命令面板</span>
          </button>

          <button
            type="button"
            data-testid="tray-action-web-admin"
            onClick={() => void handleOpenWebAdmin()}
            className="flex cursor-pointer items-center gap-2 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:border-brand hover:bg-subtle"
          >
            <ExternalLink className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
            <span>Web 后台</span>
          </button>
        </div>

        {isSignedIn && pinEnabled ? (
          <button
            type="button"
            data-testid="tray-action-lock"
            onClick={() => void handleLock()}
            className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-[var(--solid-desktop-radius-md)] border border-border bg-subtle py-1.5 text-xs font-medium text-ink transition-colors hover:border-brand"
          >
            <Lock className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
            <span>一键锁屏 (Ctrl/Cmd+Shift+L)</span>
          </button>
        ) : null}

        {/* 扩展托盘未读计数与最近动态槽（纯内核 0 扩展时彻底隐藏，零假占位） */}
        {trayFeeds.length > 0 ? (
          <section
            data-testid="tray-extension-feeds"
            className="flex flex-col gap-1.5 rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-canvas p-2.5"
          >
            <div className="flex items-center justify-between text-[11px] font-semibold text-ink-secondary">
              <span>扩展最近动态</span>
              <span
                data-testid="tray-extension-badge-total"
                className="rounded-full bg-brand-soft px-1.5 py-0.5 font-mono text-[10px] text-brand tabular-nums"
              >
                {totalUnread}
              </span>
            </div>
            <div className="flex flex-col gap-1">
              {hubFeedItems.map((item) => (
                <button
                  key={`${item.extensionId}-${item.id}`}
                  type="button"
                  data-testid={`tray-hub-feed-${item.id}`}
                  onClick={() => {
                    if (item.bizUrl) {
                      const webBase =
                        activeProfile?.webAdminUrl || BRAND_CONFIG.defaultWebAdminUrl || '';
                      void dispatchBizUrl(item.bizUrl, {
                        activeExtensionIds: enabledExtensions,
                        webAdminUrl: webBase,
                      })
                        .then(() => hideTrayPopoverWindow())
                        .catch((err) => {
                          toast.error(err instanceof Error ? err.message : String(err));
                        });
                    } else {
                      void focusMainWindow('/main/home');
                    }
                  }}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded px-1.5 py-1 text-left text-[11px] text-ink transition-colors hover:bg-subtle"
                >
                  <span className="truncate">{item.title}</span>
                  {item.badge ? (
                    <span className="shrink-0 rounded bg-brand-soft px-1 py-0.2 text-[10px] text-brand">
                      {item.badge}
                    </span>
                  ) : null}
                </button>
              ))}
              {trayFeeds.map((feed) => {
                const FeedComp = feed.component;
                return FeedComp ? <FeedComp key={feed.id} /> : null;
              })}
            </div>
          </section>
        ) : null}
      </div>

      {/* 底部：系统设置与退出 */}
      <footer className="flex items-center justify-between border-t border-border px-3 py-2 text-xs">
        <button
          type="button"
          data-testid="tray-action-settings"
          onClick={() => void focusMainWindow('/main/settings')}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded px-2 py-1 text-ink-secondary hover:bg-subtle hover:text-ink"
        >
          <Settings className="h-3.5 w-3.5" aria-hidden="true" />
          <span>设置</span>
        </button>

        <button
          type="button"
          data-testid="tray-action-quit"
          onClick={() => void quitDesktopApp()}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded px-2 py-1 text-ink-secondary hover:bg-danger-soft hover:text-danger"
        >
          <Power className="h-3.5 w-3.5" aria-hidden="true" />
          <span>退出</span>
        </button>
      </footer>
    </div>
  );
}
