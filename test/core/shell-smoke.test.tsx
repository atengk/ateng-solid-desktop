import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resolveActiveExtensions,
  type DesktopExtensionSlice,
} from '@/app/extension-wiring';
import { getRuntimeMode, getShellSnapshot } from '@/bridge';
import { SolidBrandMark } from '@/core/components/SolidBrandMark';
import { BRAND_CONFIG } from '@/core/config/brand';
import { resolveEffectiveLocale, translate } from '@/core/i18n';
import { MainWindowShell } from '@/core/shell/MainWindowShell';
import { useShellStore } from '@/core/state/shell-store';
import { applyThemeToDocument, resolveEffectiveTheme } from '@/core/theme/theme';
import { CoreHomeView } from '@/core/views/CoreHomeView';

/**
 * 纯内核最小原生壳离线冒烟测试。
 * 全程基于 happy-dom 与 `@tauri-apps/api/mocks`，不依赖 WebView、Rust 进程与外网。
 *
 * @author Ateng
 * @since 2026-12-30
 */

function resetShellStore(): void {
  useShellStore.setState({
    initialized: false,
    runtimeMode: 'browser',
    platform: 'unknown',
    arch: 'unknown',
    appVersion: '0.1.0',
    urlScheme: BRAND_CONFIG.urlScheme,
    deviceId: '',
    keyringMode: 'os_native',
    keyringDegradedReason: null,
    isDebugBuild: true,
    themeMode: 'system',
    effectiveTheme: 'light',
    systemPrefersDark: false,
    localeMode: 'system',
    effectiveLocale: 'zh-CN',
    closeBehavior: 'minimize_to_tray',
    isMaximized: false,
    profiles: [],
    activeProfileId: null,
    authStatus: 'unauthenticated',
    currentUser: null,
    enabledExtensions: [],
    pinEnabled: false,
    pinLocked: false,
    idleLockMinutes: 15,
    clipboardPaused: false,
    pendingRecoveryCodes: null,
    profileModalOpen: false,
  });
}

describe('SolidBrandMark 品牌主标三态渲染', () => {
  it('默认渲染三阶精密基座内置 SVG', () => {
    render(<SolidBrandMark />);
    expect(screen.getByTestId('brand-mark-default')).toBeInTheDocument();
  });

  it('monogram 模式根据短品牌名提取大写首字母徽标', () => {
    render(<SolidBrandMark mode="monogram" shortName="Acme Cloud" />);
    const badge = screen.getByTestId('brand-mark-monogram');
    expect(badge).toHaveTextContent('AC');
  });

  it('custom 模式在图片加载失败时自动降级为 monogram 徽标', () => {
    render(
      <SolidBrandMark
        mode="custom"
        customLogoSrc="https://example.invalid/logo.png"
        shortName="Alpha Studio"
      />,
    );
    const img = screen.getByRole('img', { name: 'Alpha Studio' });
    fireEvent.error(img);
    expect(screen.getByTestId('brand-mark-monogram')).toHaveTextContent('AS');
  });
});

describe('三态主题与双语解析', () => {
  beforeEach(() => {
    let meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'color-scheme';
      document.head.appendChild(meta);
    }
    meta.content = 'light dark';
  });

  it('跟随系统与显式主题正确同步 color-scheme 与 data-theme', () => {
    expect(resolveEffectiveTheme('system', true)).toBe('dark');
    expect(resolveEffectiveTheme('system', false)).toBe('light');

    expect(applyThemeToDocument('dark')).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content,
    ).toBe('dark');
    expect(localStorage.getItem(`${BRAND_CONFIG.storagePrefix}:theme`)).toBe('dark');

    applyThemeToDocument('system');
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content,
    ).toBe('light dark');
    expect(localStorage.getItem(`${BRAND_CONFIG.storagePrefix}:theme`)).toBeNull();
  });

  it('静态双语支持 system/zh-CN/en-US 并在其他语种时回落 zh-CN', () => {
    expect(resolveEffectiveLocale('system', 'en-US')).toBe('en-US');
    expect(resolveEffectiveLocale('system', 'zh-CN')).toBe('zh-CN');
    expect(resolveEffectiveLocale('system', 'ja-JP')).toBe('zh-CN');
    expect(translate('zh-CN', 'nav.home')).toBe('聚焦');
    expect(translate('en-US', 'nav.home')).toBe('Focus');
  });
});

describe('extension-wiring 双重门控与纯内核收敛', () => {
  it('未启用任何扩展时所有 8 类槽位收敛为空集合', () => {
    const wiring = resolveActiveExtensions([]);
    expect(wiring.activeExtensionIds).toEqual([]);
    expect(wiring.navItems).toEqual([]);
    expect(wiring.focusCards).toEqual([]);
    expect(wiring.spotlightProviders).toEqual([]);
    expect(wiring.trayFeeds).toEqual([]);
    expect(wiring.topBarWidgets).toEqual([]);
    expect(wiring.drawerWidgets).toEqual([]);
    expect(wiring.captureActions).toEqual([]);
    expect(wiring.settingsSections).toEqual([]);
    expect(wiring.lifecycleHooks).toEqual([]);
  });

  it('编译期切片与运行态 enabledExtensions 取交集并按 order 排序', () => {
    const Dummy = () => <div>ext</div>;
    const mockSlices: DesktopExtensionSlice[] = [
      {
        id: 'notice',
        navItems: [
          {
            id: 'notice-nav',
            extensionId: 'notice',
            path: '/main/notice',
            label: '消息',
            order: 20,
            iconName: 'bell',
            component: Dummy,
          },
        ],
      },
      {
        id: 'workspace',
        navItems: [
          {
            id: 'workspace-nav',
            extensionId: 'workspace',
            path: '/main/workspace',
            label: '工作台',
            order: 10,
            iconName: 'briefcase',
            component: Dummy,
          },
        ],
        topBarWidgets: [
          {
            id: 'ws-top',
            extensionId: 'workspace',
            order: 1,
            placement: 'topbar',
            component: Dummy,
          },
          {
            id: 'ws-drawer',
            extensionId: 'workspace',
            order: 2,
            placement: 'drawer',
            component: Dummy,
          },
        ],
      },
    ];

    const partial = resolveActiveExtensions(['workspace'], mockSlices);
    expect(partial.activeExtensionIds).toEqual(['workspace']);
    expect(partial.navItems.map((i) => i.id)).toEqual(['workspace-nav']);
    expect(partial.topBarWidgets.map((w) => w.id)).toEqual(['ws-top']);
    expect(partial.drawerWidgets.map((w) => w.id)).toEqual(['ws-drawer']);

    const full = resolveActiveExtensions(['notice', 'workspace'], mockSlices);
    expect(full.navItems.map((i) => i.id)).toEqual(['workspace-nav', 'notice-nav']);
  });
});

describe('MainWindowShell 离线 IPC 冒烟与纯浏览器降级', () => {
  beforeEach(() => {
    resetShellStore();
  });

  it('纯浏览器预览态不依赖 Tauri 原生壳即可解析离线快照', async () => {
    clearMocks();
    expect(getRuntimeMode()).toBe('browser');
    const snapshot = await getShellSnapshot();
    expect(snapshot.urlScheme).toBe(BRAND_CONFIG.urlScheme);
    expect(snapshot.themeMode).toBe('system');
  });

  it('Tauri Mock 已鉴权环境下渲染 3 项纯内核常驻导航并触发首帧显窗', async () => {
    const showWindowSpy = vi.fn();
    mockWindows('main');
    mockIPC((cmd) => {
      if (cmd === 'shell_get_snapshot') {
        return {
          themeMode: 'light',
          localeMode: 'zh-CN',
          platform: 'windows',
          appVersion: '0.1.0',
          urlScheme: BRAND_CONFIG.urlScheme,
          deviceId: 'dt-win-0123456789abcdef0123456789abcdef',
          keyringMode: 'os_native',
          activeProfileId: 'local-dev',
          authStatus: 'authenticated',
          currentUser: {
            userId: '1001',
            tenantId: '0',
            tenantName: '默认租户',
            username: 'alice',
            nickname: 'Alice',
            roles: ['employee'],
            permissions: [],
            enabledExtensions: [],
            tenantEnabled: false,
            passwordNeedsChange: false,
          },
          isDebugBuild: true,
        };
      }
      if (cmd === 'profile_list') {
        return {
          activeProfileId: 'local-dev',
          profiles: [
            {
              id: 'local-dev',
              name: '本地开发',
              apiBaseUrl: 'http://127.0.0.1:28100',
              webAdminUrl: 'http://localhost:28000',
              allowInsecureHttp: true,
            },
          ],
        };
      }
      if (cmd === 'shell_show_main_window') {
        showWindowSpy();
        return null;
      }
      if (cmd === 'plugin:window|is_maximized') {
        return false;
      }
      if (cmd === 'plugin:event|listen') {
        return 1;
      }
      if (cmd === 'plugin:event|unlisten') {
        return null;
      }
      return null;
    });

    const wiring = resolveActiveExtensions([]);
    render(
      <MemoryRouter initialEntries={['/main/home']}>
        <Routes>
          <Route path="/main" element={<MainWindowShell wiring={wiring} />}>
            <Route
              path="home"
              element={
                <CoreHomeView
                  focusCards={wiring.focusCards}
                  activeExtensionIds={wiring.activeExtensionIds}
                />
              }
            />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByRole('link', { name: /聚焦/ })).toBeInTheDocument();
    });
    expect(screen.getByRole('link', { name: /剪贴板/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /设置/ })).toBeInTheDocument();
    expect(screen.getByText('今日聚焦')).toBeInTheDocument();

    await waitFor(() => {
      expect(showWindowSpy).toHaveBeenCalledTimes(1);
    });
  });
});
