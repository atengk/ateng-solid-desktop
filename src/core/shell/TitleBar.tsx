import {
  AlertTriangle,
  ArrowDownUp,
  Building2,
  Command,
  Copy,
  Lock,
  LogOut,
  Minus,
  Scissors,
  Server,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import {
  closeCurrentWindow,
  isInsecureLanHttpUrl,
  minimizeCurrentWindow,
  normalizeCaptureError,
  normalizeDesktopApiError,
  openMacScreenRecordingSettings,
  startScreenCapture,
  toggleMaximizeCurrentWindow,
  toggleSpotlightWindow,
} from '@/bridge';
import type {
  ExtensionDrawerTabSlot,
  ExtensionTopBarWidgetSlot,
} from '@/app/extension-wiring';
import { SolidBrandMark } from '@/core/components/SolidBrandMark';
import { BRAND_CONFIG } from '@/core/config/brand';
import { translate } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';

/**
 * 42px 跨平台原生风格标题栏：
 * - macOS 启用原生 `titleBarStyle: "Overlay"`，左侧保留 76px 真交通灯安全距，严禁前端假绘圆点；
 * - Windows / Linux 采用无边框自定义标题栏并提供右侧最小化 / 最大化还原 / 关闭窗口控制键；
 * - 集成多环境一键切换入口、内网明文 HTTP 安全警示徽章、非默认租户归属标识条、初始改密提示、立即锁屏键与退出登录操作。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface TitleBarProps {
  topBarWidgets: readonly ExtensionTopBarWidgetSlot[];
  drawerTabs?: readonly ExtensionDrawerTabSlot[];
  activeExtensionCount: number;
}

export function TitleBar({
  topBarWidgets,
  drawerTabs = [],
  activeExtensionCount,
}: TitleBarProps) {
  const navigate = useNavigate();
  const platform = useShellStore((s) => s.platform);
  const runtimeMode = useShellStore((s) => s.runtimeMode);
  const isMaximized = useShellStore((s) => s.isMaximized);
  const setIsMaximized = useShellStore((s) => s.setIsMaximized);
  const locale = useShellStore((s) => s.effectiveLocale);
  const profiles = useShellStore((s) => s.profiles);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const authStatus = useShellStore((s) => s.authStatus);
  const currentUser = useShellStore((s) => s.currentUser);
  const pinEnabled = useShellStore((s) => s.pinEnabled);
  const extensionBadges = useShellStore((s) => s.extensionBadges);
  const drawerOpen = useShellStore((s) => s.drawerOpen);
  const toggleDrawer = useShellStore((s) => s.toggleDrawer);
  const setProfileModalOpen = useShellStore((s) => s.setProfileModalOpen);
  const lockNow = useShellStore((s) => s.lockNow);
  const logout = useShellStore((s) => s.logout);

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;
  const insecureHttp = activeProfile ? isInsecureLanHttpUrl(activeProfile.apiBaseUrl) : false;
  const isSignedIn = authStatus === 'authenticated' || authStatus === 'offline';
  const showOwnerTenantBadge = Boolean(
    isSignedIn && currentUser && currentUser.tenantId && currentUser.tenantId !== '0',
  );

  const isMac = platform === 'macos';
  const showWindowControls = !isMac && runtimeMode === 'tauri';
  const [capturing, setCapturing] = useState(false);
  const drawerActiveCount = drawerTabs.reduce(
    (sum, tab) => sum + Math.max(0, extensionBadges[tab.badgeKey ?? tab.extensionId] ?? 0),
    0,
  );

  const handleStartCapture = async () => {
    if (capturing) return;
    setCapturing(true);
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
      } else if (captureErr.kind === 'wayland_restricted') {
        toast.warning(captureErr.message);
      } else {
        toast.error(captureErr.message);
      }
    } finally {
      setCapturing(false);
    }
  };

  const handleToggleMaximize = async () => {
    const next = await toggleMaximizeCurrentWindow();
    setIsMaximized(next);
  };

  const handleLockNow = async () => {
    try {
      await lockNow();
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const handleLogout = async () => {
    try {
      await logout();
      toast.success('已安全退出桌面登录会话');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  return (
    <header
      data-testid="desktop-titlebar"
      data-tauri-drag-region
      className="flex h-[42px] shrink-0 items-center justify-between border-b border-border bg-surface px-3 select-none"
    >
      {/* 左侧：macOS 真交通灯 76px 安全距 + 品牌主标 + 环境/租户安全徽章 */}
      <div
        data-tauri-drag-region
        className={`flex min-w-0 items-center gap-2 ${isMac && runtimeMode === 'tauri' ? 'pl-[76px]' : ''}`}
      >
        <div className="flex shrink-0 items-center gap-2 text-ink">
          <SolidBrandMark size={18} />
          <span className="truncate text-[13px] font-semibold tracking-tight">
            {BRAND_CONFIG.shortName}
          </span>
        </div>

        <button
          type="button"
          data-testid="titlebar-profile-trigger"
          title={translate(locale, 'titlebar.manageProfiles')}
          onClick={() => setProfileModalOpen(true)}
          className="inline-flex max-w-[180px] cursor-pointer items-center gap-1 rounded-full border border-border bg-canvas px-2 py-0.5 text-[11px] font-medium text-ink-secondary transition-colors hover:border-brand hover:text-ink"
        >
          <Server className="h-3 w-3 shrink-0 text-brand" aria-hidden="true" />
          <span className="truncate">
            {activeProfile ? activeProfile.name : translate(locale, 'titlebar.noProfile')}
          </span>
        </button>

        {insecureHttp ? (
          <span
            data-testid="titlebar-insecure-http-badge"
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-warning/40 bg-warning-soft px-2 py-0.5 text-[10px] font-semibold text-warning"
          >
            <ShieldAlert className="h-3 w-3" aria-hidden="true" />
            <span>{translate(locale, 'titlebar.insecureHttpBadge')}</span>
          </span>
        ) : null}

        {showOwnerTenantBadge && currentUser ? (
          <span
            data-testid="owner-tenant-badge"
            className="inline-flex max-w-[160px] shrink-0 items-center gap-1 rounded-full border border-border bg-subtle px-2 py-0.5 text-[10px] font-medium text-ink-regular"
          >
            <Building2 className="h-3 w-3 shrink-0 text-brand" aria-hidden="true" />
            <span className="truncate">
              {translate(locale, 'titlebar.ownerTenantBadge')}:{' '}
              {currentUser.tenantName || currentUser.tenantId}
            </span>
          </span>
        ) : null}

        {isSignedIn && currentUser?.passwordNeedsChange ? (
          <button
            type="button"
            data-testid="titlebar-password-warning"
            onClick={() => void navigate('/main/settings?tab=account')}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-warning/40 bg-warning-soft px-2 py-0.5 text-[10px] font-semibold text-warning hover:opacity-90"
          >
            <AlertTriangle className="h-3 w-3" aria-hidden="true" />
            <span>请修改初始密码</span>
          </button>
        ) : null}

        <span
          data-testid="runtime-mode-pill"
          className="hidden items-center rounded-full border border-border bg-canvas px-2 py-0.5 text-[11px] font-medium text-ink-secondary lg:inline-flex"
        >
          {runtimeMode === 'tauri'
            ? translate(locale, 'titlebar.tauriNative')
            : translate(locale, 'titlebar.browserPreview')}
        </span>

        {isSignedIn ? (
          <span
            data-testid="extension-mode-pill"
            className="hidden items-center rounded-full bg-brand-soft px-2 py-0.5 text-[11px] font-medium text-brand tabular-nums md:inline-flex"
          >
            {activeExtensionCount === 0
              ? translate(locale, 'titlebar.pureKernelBadge')
              : `${translate(locale, 'titlebar.extensionsCount')} ${activeExtensionCount}`}
          </span>
        ) : null}
      </div>

      {/* 右侧：全局截屏（不依赖登录） + 扩展顶栏微标 + 锁屏键 + 登录用户退出 + Windows/Linux 原生窗口控制键 */}
      <div className="flex shrink-0 items-center gap-1.5">
        {runtimeMode === 'tauri' ? (
          <>
            <button
              type="button"
              data-testid="titlebar-spotlight-btn"
              title="呼出全局 Spotlight 命令面板 (Ctrl/Cmd+K)"
              aria-label="呼出全局 Spotlight 命令面板"
              onClick={() => void toggleSpotlightWindow()}
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[4px] text-ink-secondary transition-colors hover:bg-subtle hover:text-brand"
            >
              <Command className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid="titlebar-capture-btn"
              disabled={capturing}
              title="全局截屏与选区标注（纯本地，无需登录）"
              aria-label="全局截屏与选区标注"
              onClick={() => void handleStartCapture()}
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[4px] text-ink-secondary transition-colors hover:bg-subtle hover:text-brand disabled:opacity-50"
            >
              <Scissors className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </>
        ) : null}

        {isSignedIn
          ? topBarWidgets.map((widget) => {
              const WidgetComp = widget.component;
              return <WidgetComp key={widget.id} />;
            })
          : null}

        {isSignedIn && drawerTabs.length > 0 ? (
          <button
            type="button"
            data-testid="titlebar-drawer-toggle"
            aria-label="打开或关闭传输与任务抽屉"
            aria-expanded={drawerOpen}
            title={drawerTabs.length === 1 ? drawerTabs[0]!.title : '传输与任务抽屉'}
            onClick={() => toggleDrawer(drawerTabs[0]?.id ?? null)}
            className={`relative inline-flex h-6 cursor-pointer items-center gap-1 rounded-[4px] px-1.5 text-[11px] font-medium transition-colors ${
              drawerOpen
                ? 'bg-brand-soft text-brand'
                : 'text-ink-secondary hover:bg-subtle hover:text-brand'
            }`}
          >
            <ArrowDownUp className="h-3.5 w-3.5" aria-hidden="true" />
            {drawerActiveCount > 0 ? (
              <span
                data-testid="titlebar-drawer-badge"
                className="rounded-full bg-brand px-1.5 py-0.2 font-mono text-[10px] font-semibold text-brand-ink tabular-nums"
              >
                {drawerActiveCount > 99 ? '99+' : drawerActiveCount}
              </span>
            ) : null}
          </button>
        ) : null}

        {isSignedIn && currentUser ? (
          <div className="flex items-center gap-1 pl-1">
            <span className="max-w-[100px] truncate text-[11px] font-medium text-ink-regular">
              {currentUser.nickname || currentUser.username}
            </span>

            {pinEnabled ? (
              <button
                type="button"
                data-testid="titlebar-lock-btn"
                title="立即锁定工作台 (Ctrl/Cmd+Shift+L)"
                aria-label="立即锁定工作台"
                onClick={() => void handleLockNow()}
                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[4px] text-ink-secondary transition-colors hover:bg-subtle hover:text-brand"
              >
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            ) : null}

            <button
              type="button"
              data-testid="titlebar-logout-btn"
              title={translate(locale, 'titlebar.logout')}
              aria-label={translate(locale, 'titlebar.logout')}
              onClick={() => void handleLogout()}
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[4px] text-ink-secondary transition-colors hover:bg-danger-soft hover:text-danger"
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        ) : null}

        {showWindowControls && (
          <div
            data-testid="window-controls"
            className="ml-1 flex items-center border-l border-border-light pl-2"
          >
            <button
              type="button"
              aria-label={translate(locale, 'titlebar.minimize')}
              onClick={() => void minimizeCurrentWindow()}
              className="inline-flex h-7 w-8 cursor-pointer items-center justify-center rounded-[4px] text-ink-secondary transition-colors hover:bg-subtle hover:text-ink"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label={
                isMaximized
                  ? translate(locale, 'titlebar.restore')
                  : translate(locale, 'titlebar.maximize')
              }
              onClick={() => void handleToggleMaximize()}
              className="inline-flex h-7 w-8 cursor-pointer items-center justify-center rounded-[4px] text-ink-secondary transition-colors hover:bg-subtle hover:text-ink"
            >
              {isMaximized ? <Copy className="h-3 w-3" /> : <Square className="h-3 w-3" />}
            </button>
            <button
              type="button"
              aria-label={translate(locale, 'titlebar.close')}
              onClick={() => void closeCurrentWindow()}
              className="inline-flex h-7 w-8 cursor-pointer items-center justify-center rounded-[4px] text-ink-secondary transition-colors hover:bg-danger hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
