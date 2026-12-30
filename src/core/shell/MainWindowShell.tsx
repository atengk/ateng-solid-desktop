import { useEffect } from 'react';
import { Outlet } from 'react-router';
import {
  SOLID_EVENTS,
  showMainWindow,
  useTauriEvent,
  type ShellSnapshot,
} from '@/bridge';
import type { ResolvedExtensionWiring } from '@/app/extension-wiring';
import { useShellStore } from '@/core/state/shell-store';
import { subscribeSystemThemeChange } from '@/core/theme/theme';
import { NavRail } from './NavRail';
import { TitleBar } from './TitleBar';

/**
 * 主工作台窗口布局壳：
 * 1. 启动水合 Rust 单一状态真源后首帧调用 `showMainWindow()` 防白闪；
 * 2. 经 `useTauriEvent` 订阅 `solid://state-changed` 实现跨窗口状态实时同步；
 * 3. 监听系统深浅色变化，在 `themeMode === 'system'` 下自动刷新。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface MainWindowShellProps {
  wiring: ResolvedExtensionWiring;
}

export function MainWindowShell({ wiring }: MainWindowShellProps) {
  const hydrateFromHost = useShellStore((s) => s.hydrateFromHost);
  const applyHostSnapshot = useShellStore((s) => s.applyHostSnapshot);
  const syncSystemPrefersDark = useShellStore((s) => s.syncSystemPrefersDark);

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

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-canvas text-ink-regular">
      <TitleBar
        topBarWidgets={wiring.topBarWidgets}
        activeExtensionCount={wiring.activeExtensionIds.length}
      />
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
    </div>
  );
}
