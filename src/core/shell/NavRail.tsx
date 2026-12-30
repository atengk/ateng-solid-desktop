import {
  Bell,
  ClipboardCheck,
  ClipboardList,
  ExternalLink,
  FolderUp,
  LayoutGrid,
  NotebookPen,
  Printer,
  Puzzle,
  Settings,
} from 'lucide-react';
import { NavLink } from 'react-router';
import { toast } from 'sonner';
import { buildSafeWebAdminBookmarkUrl, openSafeExternalUrl } from '@/bridge';
import type { ExtensionNavSlot } from '@/app/extension-wiring';
import { BRAND_CONFIG } from '@/core/config/brand';
import { translate } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';
import { cn } from '@/core/utils/cn';

/**
 * 64px 左侧极简主导航轨：
 * 纯内核常驻 3 项（聚焦 / 剪贴板 / 设置），按需动态渲染经 `extension-wiring` 门控激活的扩展导航项，
 * 底部固定提供直达 Web 管理后台按钮（经系统浏览器打开，严禁拼接认证令牌）。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface NavRailProps {
  extensionNavItems: readonly ExtensionNavSlot[];
}

function renderExtensionIcon(iconName: string) {
  if (iconName === 'bell') {
    return <Bell className="h-[17px] w-[17px]" aria-hidden="true" />;
  }
  if (iconName === 'check-square') {
    return <ClipboardCheck className="h-[17px] w-[17px]" aria-hidden="true" />;
  }
  if (iconName === 'notebook-pen') {
    return <NotebookPen className="h-[17px] w-[17px]" aria-hidden="true" />;
  }
  if (iconName === 'folder-up') {
    return <FolderUp className="h-[17px] w-[17px]" aria-hidden="true" />;
  }
  if (iconName === 'printer') {
    return <Printer className="h-[17px] w-[17px]" aria-hidden="true" />;
  }
  return <Puzzle className="h-[17px] w-[17px]" aria-hidden="true" />;
}

export function NavRail({ extensionNavItems }: NavRailProps) {
  const locale = useShellStore((s) => s.effectiveLocale);
  const profiles = useShellStore((s) => s.profiles);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const extensionBadges = useShellStore((s) => s.extensionBadges);

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;

  const handleOpenWebAdmin = async () => {
    const targetUrl = (activeProfile?.webAdminUrl || BRAND_CONFIG.defaultWebAdminUrl || '').trim();
    if (!targetUrl) {
      toast.info(translate(locale, 'home.openWebAdminNoUrl'));
      return;
    }
    try {
      await openSafeExternalUrl(buildSafeWebAdminBookmarkUrl(targetUrl, '/'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <nav
      aria-label="主导航"
      data-testid="desktop-nav-rail"
      className="flex w-16 shrink-0 flex-col items-center justify-between border-r border-border bg-rail py-2.5 select-none"
    >
      <div className="flex w-full flex-col items-center gap-1.5 px-1.5">
        <NavLink
          to="/main/home"
          data-testid="nav-item-home"
          className={({ isActive }) =>
            cn(
              'flex w-full flex-col items-center justify-center gap-1 rounded-[var(--solid-desktop-radius-md)] py-2 text-[11px] font-medium transition-colors',
              isActive
                ? 'bg-brand-soft text-brand'
                : 'text-ink-secondary hover:bg-subtle hover:text-ink',
            )
          }
        >
          <LayoutGrid className="h-[17px] w-[17px]" />
          <span>{translate(locale, 'nav.home')}</span>
        </NavLink>

        {extensionNavItems.map((item) => {
          const hubBadge = extensionBadges[item.badgeKey ?? item.extensionId] ?? 0;
          const badge = hubBadge > 0 ? hubBadge : (item.badgeCount?.() ?? 0);
          return (
            <NavLink
              key={item.id}
              to={item.path}
              data-testid={`nav-item-ext-${item.extensionId}`}
              className={({ isActive }) =>
                cn(
                  'relative flex w-full flex-col items-center justify-center gap-1 rounded-[var(--solid-desktop-radius-md)] py-2 text-[11px] font-medium transition-colors',
                  isActive
                    ? 'bg-brand-soft text-brand'
                    : 'text-ink-secondary hover:bg-subtle hover:text-ink',
                )
              }
            >
              {renderExtensionIcon(item.iconName)}
              <span className="max-w-[52px] truncate">{item.label}</span>
              {badge > 0 && (
                <span
                  data-testid={`nav-badge-ext-${item.extensionId}`}
                  className="absolute top-1 right-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-brand px-1 text-[10px] font-semibold text-brand-ink tabular-nums"
                >
                  {badge > 99 ? '99+' : badge}
                </span>
              )}
            </NavLink>
          );
        })}

        <NavLink
          to="/main/clipboard"
          data-testid="nav-item-clipboard"
          className={({ isActive }) =>
            cn(
              'flex w-full flex-col items-center justify-center gap-1 rounded-[var(--solid-desktop-radius-md)] py-2 text-[11px] font-medium transition-colors',
              isActive
                ? 'bg-brand-soft text-brand'
                : 'text-ink-secondary hover:bg-subtle hover:text-ink',
            )
          }
        >
          <ClipboardList className="h-[17px] w-[17px]" />
          <span>{translate(locale, 'nav.clipboard')}</span>
        </NavLink>
      </div>

      <div className="flex w-full flex-col items-center gap-1.5 border-t border-border-light px-1.5 pt-2.5">
        <button
          type="button"
          data-testid="nav-item-web-admin"
          onClick={() => void handleOpenWebAdmin()}
          className="flex w-full cursor-pointer flex-col items-center justify-center gap-1 rounded-[var(--solid-desktop-radius-md)] py-2 text-[11px] font-medium text-ink-secondary transition-colors hover:bg-subtle hover:text-ink"
        >
          <ExternalLink className="h-4 w-4" />
          <span>{translate(locale, 'nav.webAdmin')}</span>
        </button>

        <NavLink
          to="/main/settings"
          data-testid="nav-item-settings"
          className={({ isActive }) =>
            cn(
              'flex w-full flex-col items-center justify-center gap-1 rounded-[var(--solid-desktop-radius-md)] py-2 text-[11px] font-medium transition-colors',
              isActive
                ? 'bg-brand-soft text-brand'
                : 'text-ink-secondary hover:bg-subtle hover:text-ink',
            )
          }
        >
          <Settings className="h-4 w-4" />
          <span>{translate(locale, 'nav.settings')}</span>
        </NavLink>
      </div>
    </nav>
  );
}
