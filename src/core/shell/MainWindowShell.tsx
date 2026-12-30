import { RefreshCw, ShieldAlert, WifiOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Outlet } from 'react-router';
import { toast } from 'sonner';
import {
  SOLID_EVENTS,
  showMainWindow,
  useTauriEvent,
  type ShellSnapshot,
} from '@/bridge';
import type { ResolvedExtensionWiring } from '@/app/extension-wiring';
import { MfaRecoveryCodesModal } from '@/core/components/MfaRecoveryCodesModal';
import { ProfileManagerModal } from '@/core/components/ProfileManagerModal';
import { translate } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';
import { subscribeSystemThemeChange } from '@/core/theme/theme';
import { Button } from '@/core/ui/Button';
import { LoginView } from '@/core/views/LoginView';
import { NavRail } from './NavRail';
import { TitleBar } from './TitleBar';

/**
 * 主工作台窗口布局壳：
 * 1. 启动水合 Rust 单一状态真源后首帧调用 `showMainWindow()` 防白闪；
 * 2. 经 `useTauriEvent` 订阅 `solid://state-changed` 与 `solid://session-expired` 实现跨窗口状态同步与 401 单飞退登；
 * 3. 在 `authStatus === 'offline'` 时展示非阻塞离线横幅，并在网络恢复（`online` 事件）时自动静默复核会话；
 * 4. 未配置或未登录态下保留顶部跨平台标题栏与环境切换入口，直接呈现多态登录视图。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface MainWindowShellProps {
  wiring: ResolvedExtensionWiring;
}

export function MainWindowShell({ wiring }: MainWindowShellProps) {
  const locale = useShellStore((s) => s.effectiveLocale);
  const authStatus = useShellStore((s) => s.authStatus);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const keyringMode = useShellStore((s) => s.keyringMode);
  const keyringDegradedReason = useShellStore((s) => s.keyringDegradedReason);
  const profileModalOpen = useShellStore((s) => s.profileModalOpen);
  const pendingRecoveryCodes = useShellStore((s) => s.pendingRecoveryCodes);
  const hydrateFromHost = useShellStore((s) => s.hydrateFromHost);
  const applyHostSnapshot = useShellStore((s) => s.applyHostSnapshot);
  const syncSystemPrefersDark = useShellStore((s) => s.syncSystemPrefersDark);
  const setProfileModalOpen = useShellStore((s) => s.setProfileModalOpen);
  const retryOnlineHydration = useShellStore((s) => s.retryOnlineHydration);
  const clearPendingRecoveryCodes = useShellStore((s) => s.clearPendingRecoveryCodes);
  const handleSessionExpired = useShellStore((s) => s.handleSessionExpired);

  const [retryingOnline, setRetryingOnline] = useState(false);

  useEffect(() => {
    let active = true;
    void hydrateFromHost().finally(() => {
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
  }, [hydrateFromHost, syncSystemPrefersDark]);

  useTauriEvent<ShellSnapshot>(SOLID_EVENTS.STATE_CHANGED, (snapshot) => {
    applyHostSnapshot(snapshot);
  });

  useTauriEvent<{ profileId?: string }>(SOLID_EVENTS.SESSION_EXPIRED, () => {
    handleSessionExpired();
    for (const hook of wiring.lifecycleHooks) {
      void hook.onSessionCleared?.();
    }
    toast.warning('当前环境登录会话已失效，请重新登录');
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

  const handleManualRetry = async () => {
    setRetryingOnline(true);
    try {
      await retryOnlineHydration();
    } finally {
      setRetryingOnline(false);
    }
  };

  const isWorkspaceAccessible = authStatus === 'authenticated' || authStatus === 'offline';

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-canvas text-ink-regular">
      <TitleBar
        topBarWidgets={wiring.topBarWidgets}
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
        </div>
      ) : (
        <main className="min-h-0 flex-1 overflow-y-auto">
          <LoginView key={activeProfileId ?? 'none'} />
        </main>
      )}

      <ProfileManagerModal open={profileModalOpen} onClose={() => setProfileModalOpen(false)} />

      <MfaRecoveryCodesModal
        codes={pendingRecoveryCodes ?? []}
        onConfirmed={clearPendingRecoveryCodes}
      />
    </div>
  );
}
