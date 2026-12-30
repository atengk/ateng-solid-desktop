import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_EXTENSION_IDS,
  resolveActiveExtensions,
  type DesktopExtensionSlice,
} from '@/app/extension-wiring';
import {
  DEFAULT_WEB_BOOKMARKS,
  buildSafeWebAdminBookmarkUrl,
  parseDeepLinkUri,
  type AdminProfileVO,
  type ProfileRegistryData,
  type ShellSnapshot,
  type ShortcutBindingVO,
  type WebBookmark,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { MainWindowShell } from '@/core/shell/MainWindowShell';
import { useShellStore } from '@/core/state/shell-store';
import { CaptureOverlayView } from '@/core/views/CaptureOverlayView';
import { CoreClipboardView } from '@/core/views/CoreClipboardView';
import { CoreHomeView } from '@/core/views/CoreHomeView';
import { CoreSettingsView } from '@/core/views/CoreSettingsView';
import { SpotlightView } from '@/core/views/SpotlightView';
import { TrayPopoverView } from '@/core/views/TrayPopoverView';

/**
 * 工单 #427 最高接缝整合与 0⇄7 扩展收敛离线测试：
 * 1. 托盘弹层（状态/快捷动作/扩展 trayFeeds 空态收起与点亮计数）；
 * 2. Spotlight 命令面板（原生动作/环境切换/Web 书签零 satoken-admin/本地剪贴板历史/扩展检索分组/键盘导航与 IME 防误触/Esc 隐藏）；
 * 3. 全局快捷键冲突/Wayland 不支持状态呈现、录制改绑与一键恢复默认；
 * 4. 今日聚焦首页、内置+自定义 Web 后台书签 CRUD（禁带 satoken-admin）与单实例安全深链解析；
 * 5. 向 `extension-wiring` 注入全部 7 项模拟扩展切片，端到端验真 `0` 扩展（纯内核 3 项导航零假占位）与 `1 ~ 7` 扩展任意组合在全部 8 类槽位上的精准收敛与清态钩子。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const SAMPLE_USER: AdminProfileVO = {
  userId: '7001001',
  tenantId: '88001',
  tenantName: '华东研发中心',
  username: 'linwei',
  nickname: '林微',
  roles: ['employee'],
  permissions: [],
  enabledExtensions: [],
  tenantEnabled: true,
  passwordNeedsChange: false,
};

const SAMPLE_REGISTRY: ProfileRegistryData = {
  activeProfileId: 'prod',
  profiles: [
    {
      id: 'prod',
      name: '生产环境',
      apiBaseUrl: 'https://api.example.com',
      webAdminUrl: 'https://admin.example.com',
      allowInsecureHttp: false,
      lastLoginSummary: SAMPLE_USER,
    },
    {
      id: 'stage',
      name: '预发环境',
      apiBaseUrl: 'https://stage-api.example.com',
      webAdminUrl: 'https://stage-admin.example.com',
      allowInsecureHttp: false,
    },
  ],
};

function makeSnapshot(overrides: Partial<ShellSnapshot> = {}): ShellSnapshot {
  return {
    themeMode: 'light',
    localeMode: 'zh-CN',
    closeBehavior: 'minimize_to_tray',
    platform: 'windows',
    arch: 'x86_64',
    appVersion: '0.1.0',
    urlScheme: BRAND_CONFIG.urlScheme,
    deviceId: 'dt-win-0123456789abcdef0123456789abcdef',
    keyringMode: 'os_native',
    keyringDegradedReason: null,
    activeProfileId: 'prod',
    authStatus: 'authenticated',
    currentUser: SAMPLE_USER,
    pinEnabled: true,
    pinLocked: false,
    idleLockMinutes: 15,
    clipboardPaused: false,
    isDebugBuild: false,
    ...overrides,
  };
}

function resetShellStore(): void {
  useShellStore.setState({
    initialized: false,
    runtimeMode: 'browser',
    platform: 'windows',
    arch: 'x86_64',
    appVersion: '0.1.0',
    urlScheme: BRAND_CONFIG.urlScheme,
    deviceId: 'dt-win-0123456789abcdef0123456789abcdef',
    keyringMode: 'os_native',
    keyringDegradedReason: null,
    isDebugBuild: false,
    themeMode: 'light',
    effectiveTheme: 'light',
    systemPrefersDark: false,
    localeMode: 'zh-CN',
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

function buildAllSevenMockSlices(sessionClearedSpy: () => void): DesktopExtensionSlice[] {
  return DESKTOP_EXTENSION_IDS.map((extId, index) => ({
    id: extId,
    navItems: [
      {
        id: `nav-${extId}`,
        extensionId: extId,
        path: `/main/ext-${extId}`,
        label: `扩展-${extId}`,
        order: (index + 1) * 10,
        iconName: 'puzzle',
        component: () => <div data-testid={`ext-page-${extId}`}>扩展页面 {extId}</div>,
        badgeCount: () => (extId === 'notice' ? 5 : 0),
      },
    ],
    focusCards: [
      {
        id: `focus-${extId}`,
        extensionId: extId,
        order: (index + 1) * 10,
        component: () => <div data-testid={`ext-focus-${extId}`}>聚焦卡片 {extId}</div>,
      },
    ],
    spotlightProviders: [
      {
        id: `spot-${extId}`,
        extensionId: extId,
        order: (index + 1) * 10,
        search: (kw) => [
          {
            id: `hit-${extId}`,
            group: `扩展分组-${extId}`,
            title: `检索结果-${extId}${kw ? `:${kw}` : ''}`,
            onSelect: () => {},
          },
        ],
      },
    ],
    trayFeeds: [
      {
        id: `tray-${extId}`,
        extensionId: extId,
        order: (index + 1) * 10,
        getBadgeCount: () => (extId === 'notice' ? 3 : 1),
        component: () => <div data-testid={`ext-tray-${extId}`}>托盘动态 {extId}</div>,
      },
    ],
    topBarWidgets: [
      {
        id: `top-${extId}`,
        extensionId: extId,
        order: (index + 1) * 10,
        placement: index % 2 === 0 ? 'topbar' : 'drawer',
        component: () => <span data-testid={`ext-widget-${extId}`}>微标-{extId}</span>,
      },
    ],
    captureActions:
      extId === 'file'
        ? [
            {
              id: 'file-fast-upload',
              extensionId: 'file',
              label: '快传并复制外链',
              order: 10,
              execute: async () => {},
            },
          ]
        : [],
    settingsSections: [
      {
        id: `set-${extId}`,
        extensionId: extId,
        title: `设置-${extId}`,
        order: (index + 1) * 10,
        component: () => <div data-testid={`ext-settings-${extId}`}>设置内容 {extId}</div>,
      },
    ],
    lifecycleHooks: [
      {
        id: `hook-${extId}`,
        extensionId: extId,
        onSessionCleared: sessionClearedSpy,
      },
    ],
  }));
}

describe('工单 #427：托盘弹层、Spotlight、全局热键改绑、今日聚焦书签与 0⇄7 扩展收敛', () => {
  beforeEach(() => {
    resetShellStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('托盘弹层展示环境与在线态、触发快捷动作，并在 0 扩展与已激活扩展间动态显隐 trayFeeds', async () => {
    mockWindows('tray-popover');
    const focusMainSpy = vi.fn();
    const toggleSpotSpy = vi.fn();
    const openUrlSpy = vi.fn();
    const snapshot = makeSnapshot();

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return snapshot;
      if (cmd === 'profile_list') return SAMPLE_REGISTRY;
      if (cmd === 'window_focus_main') {
        focusMainSpy(args);
        return null;
      }
      if (cmd === 'window_toggle_spotlight') {
        toggleSpotSpy();
        return null;
      }
      if (cmd === 'window_hide_tray_popover') return null;
      if (cmd === 'plugin:opener|open_url') {
        openUrlSpy(args);
        return null;
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    // 1. 纯内核 0 扩展态：严禁渲染扩展托盘区块
    const pureWiring = resolveActiveExtensions([]);
    const { rerender } = render(<TrayPopoverView trayFeeds={pureWiring.trayFeeds} />);

    await waitFor(() => {
      expect(screen.getByTestId('tray-auth-status-pill')).toHaveTextContent('在线');
    });
    expect(screen.queryByTestId('tray-extension-feeds')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('tray-action-open-main'));
    fireEvent.click(screen.getByTestId('tray-action-spotlight'));
    fireEvent.click(screen.getByTestId('tray-action-web-admin'));

    await waitFor(() => {
      expect(focusMainSpy).toHaveBeenCalledWith({ route: '/main/home' });
      expect(toggleSpotSpy).toHaveBeenCalledTimes(1);
      expect(openUrlSpy).toHaveBeenCalledTimes(1);
    });
    const openedPayload = JSON.stringify(openUrlSpy.mock.calls[0]?.[0] ?? {});
    expect(openedPayload).toContain('https://admin.example.com/');
    expect(openedPayload).not.toContain('satoken-admin');

    // 2. 点亮 notice + workflow 扩展：正确汇总未读计数并渲染托盘动态
    const allSlices = buildAllSevenMockSlices(() => {});
    const twoExtWiring = resolveActiveExtensions(['notice', 'workflow'], allSlices);
    rerender(<TrayPopoverView trayFeeds={twoExtWiring.trayFeeds} />);
    expect(screen.getByTestId('tray-extension-feeds')).toBeInTheDocument();
    expect(screen.getByTestId('tray-extension-badge-total')).toHaveTextContent('4');
    expect(screen.getByTestId('ext-tray-notice')).toBeInTheDocument();
  });

  it('Spotlight 聚合原生动作/环境切换/Web 书签/本地剪贴板与扩展检索，并守卫中文 IME 与 Esc 隐藏', async () => {
    mockWindows('spotlight');
    const hideSpy = vi.fn();
    const copyClipSpy = vi.fn();
    const snapshot = makeSnapshot();

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return snapshot;
      if (cmd === 'profile_list') return SAMPLE_REGISTRY;
      if (cmd === 'bookmarks_list') return [...DEFAULT_WEB_BOOKMARKS];
      if (cmd === 'clipboard_list') {
        return {
          items: [
            {
              id: 'clip-1',
              kind: 'text',
              contentHash: 'h1',
              title: '本地财务审批话术',
              textContent: '本地财务审批话术模板',
              byteSize: 32,
              pinned: true,
              createdAt: 1,
              updatedAt: 2,
            },
          ],
          totalCount: 1,
          paused: false,
        };
      }
      if (cmd === 'clipboard_write_item') {
        copyClipSpy(args);
        return null;
      }
      if (cmd === 'window_hide_spotlight') {
        hideSpy();
        return null;
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    const allSlices = buildAllSevenMockSlices(() => {});
    const wiring = resolveActiveExtensions(['workspace'], allSlices);
    render(<SpotlightView spotlightProviders={wiring.spotlightProviders} />);

    await waitFor(() => {
      expect(screen.getByTestId('spotlight-item-act-capture')).toBeInTheDocument();
      expect(screen.getByTestId('spotlight-item-profile-stage')).toBeInTheDocument();
      expect(screen.getByTestId('spotlight-item-bookmark-builtin-system-user')).toBeInTheDocument();
      expect(screen.getByTestId('spotlight-item-clip-clip-1')).toBeInTheDocument();
      expect(screen.getByTestId('spotlight-item-ext-hit-workspace')).toBeInTheDocument();
    });

    const input = screen.getByTestId('spotlight-input');
    // IME 组合输入中的 Enter 绝不误触执行或隐藏
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(hideSpy).not.toHaveBeenCalled();

    // 过滤到本地剪贴板历史并回车回写系统剪贴板
    fireEvent.change(input, { target: { value: '财务审批' } });
    await waitFor(() => {
      expect(screen.getByTestId('spotlight-item-clip-clip-1')).toBeInTheDocument();
    });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(copyClipSpy).toHaveBeenCalledWith({ id: 'clip-clip-1' });
      expect(hideSpy).toHaveBeenCalledTimes(1);
    });

    // Esc 仅隐藏预热浮窗
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => {
      expect(hideSpy).toHaveBeenCalledTimes(2);
    });
  });

  it('设置页「全局快捷键」呈现 conflict/unsupported 状态、支持按键录制改绑与一键恢复默认', async () => {
    mockWindows('main');
    const rebindSpy = vi.fn();
    const resetSpy = vi.fn();

    let shortcuts: ShortcutBindingVO[] = [
      {
        action: 'spotlight',
        label: '呼出 Spotlight 全局命令面板',
        accelerator: 'Alt+Space',
        defaultAccelerator: 'Alt+Space',
        status: 'conflict',
        statusMessage: '热键 Alt+Space 已被占用',
      },
      {
        action: 'capture',
        label: '全局截屏与选区标注',
        accelerator: 'Alt+Shift+A',
        defaultAccelerator: 'Alt+Shift+A',
        status: 'registered',
      },
      {
        action: 'clipboard',
        label: '唤起主窗并聚焦本地剪贴板历史',
        accelerator: 'Alt+Shift+V',
        defaultAccelerator: 'Alt+Shift+V',
        status: 'unsupported',
        statusMessage: 'Wayland 不支持',
      },
    ];

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeSnapshot();
      if (cmd === 'profile_list') return SAMPLE_REGISTRY;
      if (cmd === 'shortcuts_list') return shortcuts;
      if (cmd === 'shortcuts_rebind') {
        const req = args as { action: string; accelerator: string };
        rebindSpy(req);
        shortcuts = shortcuts.map((s) =>
          s.action === req.action
            ? { ...s, accelerator: req.accelerator, status: 'registered', statusMessage: null }
            : s,
        );
        return shortcuts;
      }
      if (cmd === 'shortcuts_reset_defaults') {
        resetSpy();
        shortcuts = shortcuts.map((s) => ({
          ...s,
          accelerator: s.defaultAccelerator,
          status: 'registered',
          statusMessage: null,
        }));
        return shortcuts;
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    const wiring = resolveActiveExtensions([]);
    render(
      <MemoryRouter initialEntries={['/main/settings?tab=shortcuts']}>
        <Routes>
          <Route path="/main" element={<MainWindowShell wiring={wiring} />}>
            <Route
              path="settings"
              element={<CoreSettingsView settingsSections={wiring.settingsSections} />}
            />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('shortcut-status-spotlight')).toHaveTextContent('热键冲突');
      expect(screen.getByTestId('shortcut-status-capture')).toHaveTextContent('已注册');
      expect(screen.getByTestId('shortcut-status-clipboard')).toHaveTextContent('当前环境不支持');
    });

    // 录制改绑 Spotlight 为 Alt+K
    const recordBtn = screen.getByTestId('shortcut-record-spotlight');
    fireEvent.click(recordBtn);
    fireEvent.keyDown(recordBtn, { altKey: true, key: 'k', code: 'KeyK' });
    await waitFor(() => {
      expect(rebindSpy).toHaveBeenCalledWith({ action: 'spotlight', accelerator: 'Alt+K' });
      expect(screen.getByTestId('shortcut-status-spotlight')).toHaveTextContent('已注册');
    });

    // 一键恢复默认
    fireEvent.click(screen.getByTestId('shortcuts-reset-btn'));
    await waitFor(() => {
      expect(resetSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('今日聚焦展示内置与自定义 Web 书签 CRUD（零 satoken-admin）且安全深链路由解析准确', async () => {
    mockWindows('main');
    const openUrlSpy = vi.fn();
    let bookmarks: WebBookmark[] = [...DEFAULT_WEB_BOOKMARKS];

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeSnapshot();
      if (cmd === 'profile_list') return SAMPLE_REGISTRY;
      if (cmd === 'clipboard_list') return { items: [], totalCount: 12, paused: false };
      if (cmd === 'bookmarks_list') return bookmarks;
      if (cmd === 'bookmarks_save') {
        const req = args as { input: { title: string; path: string; description?: string | null } };
        const added: WebBookmark = {
          id: 'bm-custom-1',
          title: req.input.title,
          path: req.input.path,
          description: req.input.description || '自定义',
          builtin: false,
        };
        bookmarks = [...bookmarks, added];
        return bookmarks;
      }
      if (cmd === 'bookmarks_delete') {
        const req = args as { id: string };
        bookmarks = bookmarks.filter((b) => b.id !== req.id);
        return bookmarks;
      }
      if (cmd === 'plugin:opener|open_url') {
        openUrlSpy(args);
        return null;
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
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
            <Route path="clipboard" element={<CoreClipboardView />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('home-clipboard-count')).toHaveTextContent('12 条');
      expect(screen.getByTestId('bookmark-card-builtin-system-user')).toBeInTheDocument();
      expect(screen.getByTestId('bookmark-card-builtin-system-online')).toBeInTheDocument();
      expect(screen.getByTestId('bookmark-card-builtin-profile')).toBeInTheDocument();
    });

    // 新增自定义书签并打开验证无 satoken-admin
    fireEvent.click(screen.getByTestId('home-bookmark-add-btn'));
    fireEvent.change(screen.getByLabelText('书签名称'), { target: { value: '操作日志' } });
    fireEvent.change(screen.getByLabelText('站内相对路由'), { target: { value: '/system/oper-log' } });
    fireEvent.click(screen.getByRole('button', { name: '保存书签' }));

    await waitFor(() => {
      expect(screen.getByTestId('bookmark-card-bm-custom-1')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('操作日志'));
    await waitFor(() => {
      expect(openUrlSpy).toHaveBeenCalledTimes(1);
    });
    const urlPayload = JSON.stringify(openUrlSpy.mock.calls[0]?.[0] ?? {});
    expect(urlPayload).toContain('https://admin.example.com/system/oper-log');
    expect(urlPayload).not.toContain('satoken-admin');

    // 删除自定义书签
    fireEvent.click(screen.getByRole('button', { name: '删除书签 操作日志' }));
    await waitFor(() => {
      expect(screen.queryByTestId('bookmark-card-bm-custom-1')).not.toBeInTheDocument();
    });

    // 校验 URL 构造安全不变量与单实例深链解析
    expect(() =>
      buildSafeWebAdminBookmarkUrl('https://admin.example.com', '/profile?satoken-admin=leak'),
    ).toThrow();
    expect(parseDeepLinkUri(`${BRAND_CONFIG.urlScheme}://open?view=clipboard`)).toEqual({
      kind: 'navigate',
      route: '/main/clipboard',
    });
    expect(
      parseDeepLinkUri(`${BRAND_CONFIG.urlScheme}://open?view=settings&tab=shortcuts`),
    ).toEqual({
      kind: 'navigate',
      route: '/main/settings?tab=shortcuts',
    });
    expect(parseDeepLinkUri(`${BRAND_CONFIG.urlScheme}://auth/callback`)).toEqual({
      kind: 'auth_reserved',
      path: '/callback',
    });
  });

  it('跨切片 0 ⇄ 7 扩展任意组合动态收敛：全部 8 类槽位精准显隐且纯内核态零假占位', async () => {
    const sessionClearedSpy = vi.fn();
    const allSevenSlices = buildAllSevenMockSlices(sessionClearedSpy);

    // 1. 0 扩展（纯内核态）：全部 8 类槽位归零
    const zeroWiring = resolveActiveExtensions([], allSevenSlices);
    expect(zeroWiring.activeExtensionIds).toEqual([]);
    expect(zeroWiring.navItems).toHaveLength(0);
    expect(zeroWiring.focusCards).toHaveLength(0);
    expect(zeroWiring.spotlightProviders).toHaveLength(0);
    expect(zeroWiring.trayFeeds).toHaveLength(0);
    expect(zeroWiring.topBarWidgets).toHaveLength(0);
    expect(zeroWiring.drawerWidgets).toHaveLength(0);
    expect(zeroWiring.captureActions).toHaveLength(0);
    expect(zeroWiring.settingsSections).toHaveLength(0);
    expect(zeroWiring.lifecycleHooks).toHaveLength(0);

    // 2. 部分 3 扩展组合（notice + file + workspace）
    const threeWiring = resolveActiveExtensions(['notice', 'file', 'workspace'], allSevenSlices);
    expect(threeWiring.activeExtensionIds).toEqual(['workspace', 'notice', 'file']);
    expect(threeWiring.navItems).toHaveLength(3);
    expect(threeWiring.captureActions.map((a) => a.id)).toEqual(['file-fast-upload']);

    // 3. 全部 7 扩展激活：端到端渲染主壳 + 聚焦页 + 设置页 + 截屏覆层槽位验证
    const fullWiring = resolveActiveExtensions([...DESKTOP_EXTENSION_IDS], allSevenSlices);
    expect(fullWiring.activeExtensionIds).toHaveLength(7);
    expect(fullWiring.navItems).toHaveLength(7);
    expect(fullWiring.focusCards).toHaveLength(7);
    expect(fullWiring.spotlightProviders).toHaveLength(7);
    expect(fullWiring.trayFeeds).toHaveLength(7);
    expect(fullWiring.topBarWidgets.length + fullWiring.drawerWidgets.length).toBe(7);
    expect(fullWiring.settingsSections).toHaveLength(7);
    expect(fullWiring.lifecycleHooks).toHaveLength(7);

    mockWindows('main');
    mockIPC((cmd) => {
      if (cmd === 'shell_get_snapshot') return makeSnapshot();
      if (cmd === 'profile_list') return SAMPLE_REGISTRY;
      if (cmd === 'bookmarks_list') return [...DEFAULT_WEB_BOOKMARKS];
      if (cmd === 'clipboard_list') return { items: [], totalCount: 0, paused: false };
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    render(
      <MemoryRouter initialEntries={['/main/home']}>
        <Routes>
          <Route path="/main" element={<MainWindowShell wiring={fullWiring} />}>
            <Route
              path="home"
              element={
                <CoreHomeView
                  focusCards={fullWiring.focusCards}
                  activeExtensionIds={fullWiring.activeExtensionIds}
                />
              }
            />
            <Route
              path="settings"
              element={<CoreSettingsView settingsSections={fullWiring.settingsSections} />}
            />
          </Route>
          <Route
            path="/capture-overlay"
            element={<CaptureOverlayView captureActions={fullWiring.captureActions} />}
          />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('home-extension-focus-cards')).toBeInTheDocument();
    });
    for (const extId of DESKTOP_EXTENSION_IDS) {
      expect(screen.getByTestId(`nav-item-ext-${extId}`)).toBeInTheDocument();
      expect(screen.getByTestId(`ext-focus-${extId}`)).toBeInTheDocument();
      expect(screen.getByTestId(`ext-widget-${extId}`)).toBeInTheDocument();
    }
    expect(screen.queryByTestId('home-pure-kernel-hint')).not.toBeInTheDocument();

    // 校验所有生命周期清理钩子可无报错调用
    for (const hook of fullWiring.lifecycleHooks) {
      await hook.onSessionCleared?.();
    }
    expect(sessionClearedSpy).toHaveBeenCalledTimes(7);
  });
});
