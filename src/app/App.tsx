import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { HashRouter, Navigate, Route, Routes } from 'react-router';
import { Toaster } from 'sonner';
import {
  REGISTERED_EXTENSION_SLICES,
  resolveActiveExtensions,
} from '@/app/extension-wiring';
import { MainWindowShell } from '@/core/shell/MainWindowShell';
import { useShellStore } from '@/core/state/shell-store';
import { CaptureOverlayView } from '@/core/views/CaptureOverlayView';
import { CoreClipboardView } from '@/core/views/CoreClipboardView';
import { CoreHomeView } from '@/core/views/CoreHomeView';
import { CoreSettingsView } from '@/core/views/CoreSettingsView';
import { SpotlightView } from '@/core/views/SpotlightView';
import { TrayPopoverView } from '@/core/views/TrayPopoverView';

/**
 * 桌面工作台单前端 Bundle 根应用组件。
 * 采用 HashRouter 统一承载主工作台窗口（`#/main/*`）及辅助浮窗（`#/spotlight`、`#/tray-popover`、`#/capture-overlay`），
 * 并按双重门控动态装配已激活的扩展路由与槽位。
 *
 * @author Ateng
 * @since 2026-12-30
 */

function toNestedMainPath(rawPath: string): string {
  const cleaned = rawPath.replace(/^\/+/, '');
  if (cleaned.startsWith('main/')) {
    return cleaned.slice('main/'.length);
  }
  return cleaned;
}

export function App() {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: 1,
            refetchOnWindowFocus: false,
          },
        },
      }),
  );

  const enabledExtensions = useShellStore((s) => s.enabledExtensions);
  const userPermissions = useShellStore((s) => s.userPermissions);
  const effectiveTheme = useShellStore((s) => s.effectiveTheme);

  const wiring = useMemo(
    () =>
      resolveActiveExtensions(enabledExtensions, REGISTERED_EXTENSION_SLICES, userPermissions),
    [enabledExtensions, userPermissions],
  );

  return (
    <QueryClientProvider client={queryClient}>
      <HashRouter>
        <Routes>
          <Route path="/" element={<Navigate to="/main/home" replace />} />
          <Route path="/main" element={<MainWindowShell wiring={wiring} />}>
            <Route index element={<Navigate to="/main/home" replace />} />
            <Route
              path="home"
              element={
                <CoreHomeView
                  focusCards={wiring.focusCards}
                  activeExtensionIds={wiring.activeExtensionIds}
                />
              }
            />
            <Route path="clipboard" element={<CoreClipboardView />} />
            <Route
              path="settings"
              element={
                <CoreSettingsView
                  settingsSections={wiring.settingsSections}
                  accountSettingsSections={wiring.accountSettingsSections}
                />
              }
            />
            {wiring.navItems.map((item) => {
              const ExtensionView = item.component;
              return (
                <Route
                  key={item.id}
                  path={toNestedMainPath(item.path)}
                  element={<ExtensionView />}
                />
              );
            })}
            <Route path="*" element={<Navigate to="/main/home" replace />} />
          </Route>
          <Route
            path="/spotlight"
            element={<SpotlightView spotlightProviders={wiring.spotlightProviders} />}
          />
          <Route
            path="/tray-popover"
            element={<TrayPopoverView trayFeeds={wiring.trayFeeds} />}
          />
          <Route
            path="/capture-overlay"
            element={<CaptureOverlayView captureActions={wiring.captureActions} />}
          />
          <Route path="*" element={<Navigate to="/main/home" replace />} />
        </Routes>
      </HashRouter>
      <Toaster position="bottom-center" theme={effectiveTheme} richColors />
    </QueryClientProvider>
  );
}
