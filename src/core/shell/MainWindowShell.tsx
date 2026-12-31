import { RefreshCw, ShieldAlert, WifiOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Outlet, useNavigate } from 'react-router';
import { toast } from 'sonner';
import {
  SOLID_EVENTS,
  parseDeepLinkUri,
  showMainWindow,
  startScreenCapture,
  toggleSpotlightWindow,
  useTauriEvent,
  type DrawerOpenPayload,
  type ExtensionHubSnapshot,
  type ShellSnapshot,
} from '@/bridge';
import type { ResolvedExtensionWiring } from '@/app/extension-wiring';
import { MfaRecoveryCodesModal } from '@/core/components/MfaRecoveryCodesModal';
import { PinLockOverlay } from '@/core/components/PinLockOverlay';
import { ProfileManagerModal } from '@/core/components/ProfileManagerModal';
import { translate } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';
import { subscribeSystemThemeChange } from '@/core/theme/theme';
import { Button } from '@/core/ui/Button';
import { LoginView } from '@/core/views/LoginView';
import { NavRail } from './NavRail';
import { TitleBar } from './TitleBar';
import { TransferTaskDrawer } from './TransferTaskDrawer';

/**
 * 主工作台窗口布局壳：
 * 1. 启动水合 Rust 单一状态真源后首帧调用 `showMainWindow()` 防白闪；
 * 2. 经 `useTauriEvent` 订阅 `solid://state-changed` 与 `solid://session-expired` 实现跨窗口同步与 401 单飞退登；
 * 3. 绑定窗口内快捷键 `Cmd/Ctrl+Shift+L`（立即锁屏）与 `Cmd/Ctrl+,`（直达设置），并在启用 PIN 后驱动闲置自动锁屏；
 * 4. 在 `pinLocked` 态全窗遮蔽并展示离线 PIN 解锁覆层；在 `offline` 态展示离线横幅并监听 `online` 自动静默复核。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface MainWindowShellProps {
  wiring: ResolvedExtensionWiring;
}

export function MainWindowShell({ wiring }: MainWindowShellProps) {
  const navigate = useNavigate();
  const locale = useShellStore((s) => s.effectiveLocale);
  const authStatus = useShellStore((s) => s.authStatus);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const keyringMode = useShellStore((s) => s.keyringMode);
  const keyringDegradedReason = useShellStore((s) => s.keyringDegradedReason);
  const pinEnabled = useShellStore((s) => s.pinEnabled);
  const pinLocked = useShellStore((s) => s.pinLocked);
  const idleLockMinutes = useShellStore((s) => s.idleLockMinutes);
  const profileModalOpen = useShellStore((s) => s.profileModalOpen);
  const pendingRecoveryCodes = useShellStore((s) => s.pendingRecoveryCodes);
  const hydrateFromHost = useShellStore((s) => s.hydrateFromHost);
  const hydrateExtensionHub = useShellStore((s) => s.hydrateExtensionHub);
  const applyHostSnapshot = useShellStore((s) => s.applyHostSnapshot);
  const applyExtensionHubSnapshot = useShellStore((s) => s.applyExtensionHubSnapshot);
  const openDrawer = useShellStore((s) => s.openDrawer);
  const syncSystemPrefersDark = useShellStore((s) => s.syncSystemPrefersDark);
  const setProfileModalOpen = useShellStore((s) => s.setProfileModalOpen);
  const retryOnlineHydration = useShellStore((s) => s.retryOnlineHydration);
  const lockNow = useShellStore((s) => s.lockNow);
  const clearPendingRecoveryCodes = useShellStore((s) => s.clearPendingRecoveryCodes);
  const handleSessionExpired = useShellStore((s) => s.handleSessionExpired);

  const [retryingOnline, setRetryingOnline] = useState(false);

  const isWorkspaceAccessible = authStatus === 'authenticated' || authStatus === 'offline';

  useEffect(() => {
    let active = true;
    const isCancelled = () => !active;
    void hydrateFromHost(isCancelled)
      .then(() => {
        if (active) {
          return hydrateExtensionHub(isCancelled);
        }
      })
      .finally(() => {
        if (active) {
          void showMainWindow();
        }
      });
    const disposeMedia = subscribeSystemThemeChange((prefersDark) => {
      syncSystemPrefersDark(prefersDark);
    });
    return () => {
      active = false;
      disposeMedia();
    };
  }, [hydrateFromHost, hydrateExtensionHub, syncSystemPrefersDark]);

  useTauriEvent<ShellSnapshot>(SOLID_EVENTS.STATE_CHANGED, (snapshot) => {
    applyHostSnapshot(snapshot);
  });

  useTauriEvent<ExtensionHubSnapshot>(SOLID_EVENTS.EXT_BADGES_CHANGED, (hubSnapshot) => {
    applyExtensionHubSnapshot(hubSnapshot);
  });

  useTauriEvent<DrawerOpenPayload>(SOLID_EVENTS.DRAWER_OPEN, (payload) => {
    openDrawer(payload?.tabId ?? null, payload?.focusId ?? null);
  });

  useTauriEvent<{ profileId?: string }>(SOLID_EVENTS.SESSION_EXPIRED, () => {
    handleSessionExpired();
    for (const hook of wiring.lifecycleHooks) {
      void hook.onSessionCleared?.();
    }
    toast.warning('当前环境登录会话已失效，请重新登录');
  });

  useTauriEvent<string>(SOLID_EVENTS.NAVIGATE, (route) => {
    if (typeof route === 'string' && route.startsWith('/')) {
      void navigate(route);
    }
  });

  useTauriEvent<string>(SOLID_EVENTS.DEEP_LINK, (rawUri) => {
    if (typeof rawUri !== 'string') return;
    const target = parseDeepLinkUri(rawUri);
    if (!target) return;
    if (target.kind === 'navigate') {
      void navigate(target.route);
    } else if (target.kind === 'spotlight') {
      void toggleSpotlightWindow().catch(() => {});
    } else if (target.kind === 'capture') {
      void startScreenCapture().catch(() => {});
    }
  });

  // 离线受控工作态下监听网络恢复事件，自动静默复核 `/admin/auth/info`
  useEffect(() => {
    if (authStatus !== 'offline' || typeof window === 'undefined') {
      return;
    }
    const onOnline = () => {
      void retryOnlineHydration();
    };
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('online', onOnline);
    };
  }, [authStatus, retryOnlineHydration]);

  // 窗口内快捷键：Cmd/Ctrl+K（Spotlight）、Cmd/Ctrl+1~7（导航轨）、Cmd/Ctrl+Shift+L（锁屏）、Cmd/Ctrl+,（设置）
  useEffect(() => {
    if (!isWorkspaceAccessible || typeof window === 'undefined') {
      return;
    }
    const navRoutes = [
      '/main/home',
      ...wiring.navItems.map((item) => item.path),
      '/main/clipboard',
      '/main/settings',
    ];
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;
      const lower = event.key.toLowerCase();
      if (event.shiftKey && lower === 'l' && pinEnabled && !pinLocked) {
        event.preventDefault();
        void lockNow();
      } else if (!event.shiftKey && lower === 'k' && !pinLocked) {
        event.preventDefault();
        void toggleSpotlightWindow().catch(() => {});
      } else if (!event.shiftKey && event.key === ',' && !pinLocked) {
        event.preventDefault();
        void navigate('/main/settings');
      } else if (!event.shiftKey && !pinLocked && /^[1-7]$/.test(event.key)) {
        const targetRoute = navRoutes[Number(event.key) - 1];
        if (targetRoute) {
          event.preventDefault();
          void navigate(targetRoute);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isWorkspaceAccessible, pinEnabled, pinLocked, lockNow, navigate, wiring.navItems]);

  // 闲置自动锁屏计时器
  useEffect(() => {
    if (
      !isWorkspaceAccessible ||
      !pinEnabled ||
      pinLocked ||
      idleLockMinutes <= 0 ||
      typeof window === 'undefined'
    ) {
      return;
    }
    const timeoutMs = idleLockMinutes * 60_000;
    let timerId = window.setTimeout(() => {
      void lockNow();
    }, timeoutMs);

    const resetTimer = () => {
      window.clearTimeout(timerId);
      timerId = window.setTimeout(() => {
        void lockNow();
      }, timeoutMs);
    };

    window.addEventListener('pointerdown', resetTimer, { passive: true });
    window.addEventListener('keydown', resetTimer, { passive: true });
    return () => {
      window.clearTimeout(timerId);
      window.removeEventListener('pointerdown', resetTimer);
      window.removeEventListener('keydown', resetTimer);
    };
  }, [isWorkspaceAccessible, pinEnabled, pinLocked, idleLockMinutes, lockNow]);

  const handleManualRetry = async () => {
    setRetryingOnline(true);
    try {
      await retryOnlineHydration();
    } finally {
      setRetryingOnline(false);
    }
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-canvas text-ink-regular">
      <TitleBar
        topBarWidgets={wiring.topBarWidgets}
        drawerTabs={wiring.drawerTabs}
        activeExtensionCount={wiring.activeExtensionIds.length}
      />

      {authStatus === 'offline' ? (
        <div
          role="status"
          data-testid="offline-mode-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warning/40 bg-warning-soft px-4 py-2 text-xs text-ink"
        >
          <div className="flex items-center gap-2">
            <WifiOff className="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
            <span>
              <strong>{translate(locale, 'banner.offlineTitle')}</strong> ·{' '}
              {translate(locale, 'banner.offlineDesc')}
            </span>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={retryingOnline}
            onClick={() => void handleManualRetry()}
          >
            <RefreshCw
              className={`h-3 w-3 ${retryingOnline ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>{translate(locale, 'banner.retryConnect')}</span>
          </Button>
        </div>
      ) : null}

      {isWorkspaceAccessible && keyringMode === 'memory_fallback' && keyringDegradedReason ? (
        <div
          role="status"
          data-testid="keyring-degraded-banner"
          className="flex shrink-0 items-center gap-2 border-b border-border bg-subtle px-4 py-1.5 text-[11px] text-ink-secondary"
        >
          <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
          <span>{keyringDegradedReason}</span>
        </div>
      ) : null}

      {isWorkspaceAccessible ? (
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          <NavRail extensionNavItems={wiring.navItems} />
          <main className="min-h-0 flex-1 overflow-y-auto p-5">
            <Outlet />
          </main>
          {wiring.drawerWidgets.map((drawer) => {
            const DrawerComp = drawer.component;
            return <DrawerComp key={drawer.id} />;
          })}
          <TransferTaskDrawer drawerTabs={wiring.drawerTabs} />
        </div>
      ) : (
        <main className="min-h-0 flex-1 overflow-y-auto">
          <LoginView key={activeProfileId ?? 'none'} />
        </main>
      )}

      {isWorkspaceAccessible && pinLocked ? <PinLockOverlay /> : null}

      <ProfileManagerModal open={profileModalOpen} onClose={() => setProfileModalOpen(false)} />

      <MfaRecoveryCodesModal
        codes={pendingRecoveryCodes ?? []}
        onConfirmed={clearPendingRecoveryCodes}
      />

      {wiring.globalOverlays.map((overlay) => {
        const OverlayComp = overlay.component;
        return <OverlayComp key={overlay.id} />;
      })}
    </div>
  );
}
