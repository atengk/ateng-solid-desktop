import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hasRequiredPermissions,
  resolveActiveExtensions,
  type DesktopExtensionSlice,
} from '@/app/extension-wiring';
import {
  type AdminProfileVO,
  type ExtensionHubSnapshot,
  type ProfileRegistryData,
  type ShellSnapshot,
} from '@/bridge';
import {
  dispatchBizUrl,
  resolveBizUrlTarget,
  validateAndNormalizeBizUrl,
} from '@/core/routing/biz-url';
import { BRAND_CONFIG } from '@/core/config/brand';
import { MainWindowShell } from '@/core/shell/MainWindowShell';
import { useShellStore } from '@/core/state/shell-store';
import { CoreHomeView } from '@/core/views/CoreHomeView';
import { TrayPopoverView } from '@/core/views/TrayPopoverView';

/**
 * 工单 #429 底盘零耦合扩展运行时最高接缝离线测试：
 * 1. 「编译围栏 × enabledExtensions × requiredPermissions（含 *:*:* 通配）」三重门控收敛；
 * 2. Core 统一右侧「传输与任务抽屉」宿主槽在 0 / 1 / 2 页签下的隐藏、单视图直出、双 Tab 切换与 focusId 透传；
 * 3. Rust `ExtensionRuntimeHub` 跨窗口角标与托盘摘要水合同步（主窗导航轨、顶栏抽屉角标与 `tray-popover`）；
 * 4. Core `dispatchBizUrl` 桌面站内路由分发安全校验、桌面扩展优先直达、任务抽屉滑出与 Web 后台安全外跳（零令牌）。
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
  permissions: ['ext:workflow:approve', 'ext:document:record:query'],
  enabledExtensions: ['notice', 'workflow', 'file', 'task-center', 'document'],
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
    pinEnabled: false,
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
    profiles: SAMPLE_REGISTRY.profiles,
    activeProfileId: 'prod',
    authStatus: 'authenticated',
    currentUser: SAMPLE_USER,
    enabledExtensions: [...SAMPLE_USER.enabledExtensions],
    userPermissions: [...SAMPLE_USER.permissions],
    extensionBadges: {},
    extensionTrayFeeds: {},
    drawerOpen: false,
    activeDrawerTabId: null,
    drawerFocusId: null,
    pinEnabled: false,
    pinLocked: false,
    idleLockMinutes: 15,
    clipboardPaused: false,
    pendingRecoveryCodes: null,
    profileModalOpen: false,
  });
}

function buildPermissionAndDrawerSlices(): DesktopExtensionSlice[] {
  return [
    {
      id: 'notice',
      navItems: [
        {
          id: 'nav-notice',
          extensionId: 'notice',
          path: '/main/inbox',
          label: '收件箱',
          order: 10,
          iconName: 'bell',
          badgeKey: 'notice',
          component: () => <div data-testid="page-inbox">收件箱</div>,
        },
      ],
      trayFeeds: [
        {
          id: 'tray-notice',
          extensionId: 'notice',
          order: 10,
          badgeKey: 'notice',
          getBadgeCount: () => 0,
        },
      ],
    },
    {
      id: 'workflow',
      requiredPermissions: ['ext:workflow:approve', 'ext:workflow:start'],
      permissionMode: 'any',
      navItems: [
        {
          id: 'nav-workflow',
          extensionId: 'workflow',
          path: '/main/workflow',
          label: '审批速办',
          order: 20,
          iconName: 'check',
          component: () => <div data-testid="page-workflow">审批速办</div>,
        },
      ],
      focusCards: [
        {
          id: 'focus-workflow',
          extensionId: 'workflow',
          order: 20,
          requiredPermissions: ['ext:workflow:approve'],
          component: () => <div data-testid="focus-workflow">待我审批卡</div>,
        },
      ],
    },
    {
      id: 'document',
      navItems: [
        {
          id: 'nav-document',
          extensionId: 'document',
          path: '/main/document',
          label: '文档打印',
          order: 30,
          iconName: 'printer',
          requiredPermissions: ['ext:document:record:query', 'ext:document:template:render'],
          permissionMode: 'all',
          component: () => <div data-testid="page-document">文档打印</div>,
        },
      ],
    },
    {
      id: 'file',
      drawerTabs: [
        {
          id: 'file-transfers',
          extensionId: 'file',
          title: '文件传输',
          order: 10,
          badgeKey: 'file',
          component: ({ focusId }) => (
            <div data-testid="drawer-panel-file">文件传输队列 {focusId ?? ''}</div>
          ),
        },
      ],
    },
    {
      id: 'task-center',
      drawerTabs: [
        {
          id: 'task-center',
          extensionId: 'task-center',
          title: '异步任务',
          order: 20,
          badgeKey: 'task-center',
          component: ({ focusId }) => (
            <div data-testid="drawer-panel-task">异步任务中心 {focusId ?? ''}</div>
          ),
        },
      ],
    },
  ];
}

describe('工单 #429：三重门控、统一右侧抽屉宿主、跨窗状态中心与桌面站内路由分发', () => {
  beforeEach(() => {
    resetShellStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('三重门控精确结合 enabledExtensions 与 requiredPermissions（含 *:*:* 超管通配与 any/all 模式）', () => {
    expect(hasRequiredPermissions([], undefined)).toBe(true);
    expect(hasRequiredPermissions(['*:*:*'], ['ext:document:record:query'], 'all')).toBe(true);
    expect(
      hasRequiredPermissions(
        ['ext:workflow:start'],
        ['ext:workflow:approve', 'ext:workflow:start'],
        'any',
      ),
    ).toBe(true);
    expect(
      hasRequiredPermissions(
        ['ext:document:record:query'],
        ['ext:document:record:query', 'ext:document:template:render'],
        'all',
      ),
    ).toBe(false);

    const slices = buildPermissionAndDrawerSlices();
    // 1. 普通员工无任何 workflow / document 权限：仅留 notice
    const noPermWiring = resolveActiveExtensions(
      ['notice', 'workflow', 'document'],
      slices,
      [],
    );
    expect(noPermWiring.activeExtensionIds).toEqual(['notice', 'document']);
    expect(noPermWiring.navItems.map((i) => i.id)).toEqual(['nav-notice']);
    expect(noPermWiring.focusCards).toHaveLength(0);

    // 2. 仅持 ext:workflow:start：导航显现审批速办，但聚焦待办卡（需 approve）自动隐藏
    const startOnlyWiring = resolveActiveExtensions(
      ['notice', 'workflow', 'document'],
      slices,
      ['ext:workflow:start'],
    );
    expect(startOnlyWiring.navItems.map((i) => i.id)).toEqual(['nav-notice', 'nav-workflow']);
    expect(startOnlyWiring.focusCards).toHaveLength(0);

    // 3. 超管 *:*:*：全量放行（包括 all 模式）
    const superAdminWiring = resolveActiveExtensions(
      ['notice', 'workflow', 'document'],
      slices,
      ['*:*:*'],
    );
    expect(superAdminWiring.navItems.map((i) => i.id)).toEqual([
      'nav-notice',
      'nav-workflow',
      'nav-document',
    ]);
    expect(superAdminWiring.focusCards.map((c) => c.id)).toEqual(['focus-workflow']);
  });

  it('统一右侧抽屉宿主在 0 / 1 / 2 个扩展页签下分别隐藏、单视图直出与双 Tab 切换，并响应跨窗角标水合', async () => {
    mockWindows('main');
    const hubSnapshot: ExtensionHubSnapshot = {
      badges: {
        notice: 7,
        file: 2,
        'task-center': 3,
      },
      trayFeeds: {},
      updatedAt: 1_700_000_000,
    };

    mockIPC((cmd) => {
      if (cmd === 'shell_get_snapshot') return makeSnapshot();
      if (cmd === 'profile_list') return SAMPLE_REGISTRY;
      if (cmd === 'ext_hub_get_snapshot') return hubSnapshot;
      if (cmd === 'bookmarks_list') return [];
      if (cmd === 'clipboard_list') return { items: [], totalCount: 0, paused: false };
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    const slices = buildPermissionAndDrawerSlices();

    // 1. 双裁 file + task-center：顶栏无抽屉按钮，抽屉零挂载
    const zeroDrawerWiring = resolveActiveExtensions(['notice'], slices, ['*:*:*']);
    const { rerender } = render(
      <MemoryRouter initialEntries={['/main/home']}>
        <Routes>
          <Route path="/main" element={<MainWindowShell wiring={zeroDrawerWiring} />}>
            <Route
              path="home"
              element={
                <CoreHomeView
                  focusCards={zeroDrawerWiring.focusCards}
                  activeExtensionIds={zeroDrawerWiring.activeExtensionIds}
                />
              }
            />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('nav-badge-ext-notice')).toHaveTextContent('7');
    });
    expect(screen.queryByTestId('titlebar-drawer-toggle')).not.toBeInTheDocument();

    // 2. 单留 file：显现抽屉入口与计数 2，点击直出单视图且无冗余 Tab 切换条
    const singleDrawerWiring = resolveActiveExtensions(['notice', 'file'], slices, ['*:*:*']);
    rerender(
      <MemoryRouter initialEntries={['/main/home']}>
        <Routes>
          <Route path="/main" element={<MainWindowShell wiring={singleDrawerWiring} />}>
            <Route
              path="home"
              element={
                <CoreHomeView
                  focusCards={singleDrawerWiring.focusCards}
                  activeExtensionIds={singleDrawerWiring.activeExtensionIds}
                />
              }
            />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId('titlebar-drawer-badge')).toHaveTextContent('2');
    fireEvent.click(screen.getByTestId('titlebar-drawer-toggle'));
    expect(screen.getByTestId('transfer-task-drawer')).toBeInTheDocument();
    expect(screen.queryByTestId('transfer-task-drawer-tablist')).not.toBeInTheDocument();
    expect(screen.getByTestId('drawer-panel-file')).toBeInTheDocument();

    // 3. 双开 file + task-center：聚合角标 5，呈现双 Tab 并支持切页与 focusId 定位
    const dualDrawerWiring = resolveActiveExtensions(
      ['notice', 'file', 'task-center'],
      slices,
      ['*:*:*'],
    );
    rerender(
      <MemoryRouter initialEntries={['/main/home']}>
        <Routes>
          <Route path="/main" element={<MainWindowShell wiring={dualDrawerWiring} />}>
            <Route
              path="home"
              element={
                <CoreHomeView
                  focusCards={dualDrawerWiring.focusCards}
                  activeExtensionIds={dualDrawerWiring.activeExtensionIds}
                />
              }
            />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId('titlebar-drawer-badge')).toHaveTextContent('5');
    expect(screen.getByTestId('transfer-task-drawer-tablist')).toBeInTheDocument();
    expect(screen.getByTestId('transfer-task-tab-badge-task-center')).toHaveTextContent('3');

    useShellStore.getState().openDrawer('task-center', 'task-9001');
    await waitFor(() => {
      expect(screen.getByTestId('drawer-panel-task')).toHaveTextContent('task-9001');
    });

    // Esc 快捷关闭抽屉
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('transfer-task-drawer')).not.toBeInTheDocument();
    });
  });

  it('托盘弹层实时镜像 Rust ExtensionRuntimeHub 角标与动态摘要，点击动态按 bizUrl 分发', async () => {
    mockWindows('tray-popover');
    const focusMainSpy = vi.fn();
    const hubSnapshot: ExtensionHubSnapshot = {
      badges: { notice: 4 },
      trayFeeds: {
        notice: [
          {
            id: 'n-88',
            extensionId: 'notice',
            title: '请假审批已通过',
            badge: '站内信',
            bizUrl: '/ext/notice?noticeId=88',
          },
        ],
      },
      updatedAt: 1_700_000_010,
    };

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeSnapshot();
      if (cmd === 'profile_list') return SAMPLE_REGISTRY;
      if (cmd === 'ext_hub_get_snapshot') return hubSnapshot;
      if (cmd === 'window_focus_main') {
        focusMainSpy(args);
        return null;
      }
      if (cmd === 'window_hide_tray_popover') return null;
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    const slices = buildPermissionAndDrawerSlices();
    const wiring = resolveActiveExtensions(['notice'], slices, ['*:*:*']);
    render(<TrayPopoverView trayFeeds={wiring.trayFeeds} />);

    await waitFor(() => {
      expect(screen.getByTestId('tray-extension-badge-total')).toHaveTextContent('4');
      expect(screen.getByTestId('tray-hub-feed-n-88')).toHaveTextContent('请假审批已通过');
    });

    fireEvent.click(screen.getByTestId('tray-hub-feed-n-88'));
    await waitFor(() => {
      expect(focusMainSpy).toHaveBeenCalledWith({ route: '/main/inbox?noticeId=88' });
    });
  });

  it('dispatchBizUrl 严防非法外链与令牌泄露，命中激活扩展直达桌面、未启用安全外跳 Web 后台', async () => {
    // 非法路径与令牌注入一律拦截
    expect(validateAndNormalizeBizUrl('https://evil.example/admin').valid).toBe(false);
    expect(validateAndNormalizeBizUrl('//evil.example/x').valid).toBe(false);
    expect(validateAndNormalizeBizUrl('/ext/notice/../etc').valid).toBe(false);
    expect(validateAndNormalizeBizUrl('/ext/notice?satoken-admin=leak').valid).toBe(false);
    expect(validateAndNormalizeBizUrl('/ext/notice?x=<script>').valid).toBe(false);

    // 合法路由解析：命中扩展直达桌面路由、workspace/directory 自动补 tab、task-center 落抽屉
    expect(resolveBizUrlTarget('/ext/workflow?taskId=501', ['workflow'])).toEqual({
      kind: 'desktop-route',
      extensionId: 'workflow',
      route: '/main/workflow?taskId=501',
    });
    expect(resolveBizUrlTarget('/ext/workspace/directory?userId=42', ['workspace'])).toEqual({
      kind: 'desktop-route',
      extensionId: 'workspace',
      route: '/main/workspace?userId=42&tab=directory',
    });
    expect(resolveBizUrlTarget('/ext/task-center?taskId=9001', ['task-center'])).toEqual({
      kind: 'desktop-drawer',
      extensionId: 'task-center',
      tabId: 'task-center',
      focusId: '9001',
    });
    // 未启用 workflow 或管理专属路由 /system/user 降级外跳 Web 后台
    expect(resolveBizUrlTarget('/ext/workflow?taskId=501', ['notice'])).toEqual({
      kind: 'web-admin',
      path: '/ext/workflow?taskId=501',
    });
    expect(resolveBizUrlTarget('/system/user', ['notice', 'workflow'])).toEqual({
      kind: 'web-admin',
      path: '/system/user',
    });

    // 端到端分发验证
    const navSpy = vi.fn();
    const drawerSpy = vi.fn();
    await dispatchBizUrl('/ext/workflow?taskId=501', {
      activeExtensionIds: ['workflow', 'task-center'],
      webAdminUrl: 'https://admin.example.com',
      navigateMain: navSpy,
      openDrawerInMain: drawerSpy,
    });
    expect(navSpy).toHaveBeenCalledWith('/main/workflow?taskId=501');

    await dispatchBizUrl('/ext/task-center?taskId=9001', {
      activeExtensionIds: ['workflow', 'task-center'],
      webAdminUrl: 'https://admin.example.com',
      navigateMain: navSpy,
      openDrawerInMain: drawerSpy,
    });
    expect(drawerSpy).toHaveBeenCalledWith('task-center', '9001');

    mockWindows('main');
    const openUrlSpy = vi.fn();
    mockIPC((cmd, args) => {
      if (cmd === 'plugin:opener|open_url') {
        openUrlSpy(args);
        return null;
      }
      return null;
    });

    await dispatchBizUrl('/system/user', {
      activeExtensionIds: ['notice'],
      webAdminUrl: 'https://admin.example.com',
    });
    expect(openUrlSpy).toHaveBeenCalledTimes(1);
    const opened = JSON.stringify(openUrlSpy.mock.calls[0]?.[0] ?? {});
    expect(opened).toContain('https://admin.example.com/system/user');
    expect(opened).not.toContain('satoken-admin');
  });
});
