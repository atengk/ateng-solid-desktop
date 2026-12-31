import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_EXTENSION_IDS,
  REGISTERED_EXTENSION_SLICES,
  resolveActiveExtensions,
} from '@/app/extension-wiring';
import type {
  AdminProfileVO,
  ExtensionHubSnapshot,
  ProfileRegistryData,
  ShellSnapshot,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { dispatchBizUrl, resolveBizUrlTarget } from '@/core/routing/biz-url';
import { MainWindowShell } from '@/core/shell/MainWindowShell';
import { useShellStore } from '@/core/state/shell-store';
import { CoreHomeView } from '@/core/views/CoreHomeView';
import { TrayPopoverView } from '@/core/views/TrayPopoverView';
import { useExtDesktopStore } from '@/modules/ext-desktop/ext-desktop-store';
import { useExtFileStore } from '@/modules/ext-file/ext-file-store';
import { useExtNoticeStore } from '@/modules/ext-notice/ext-notice-store';
import { useExtTaskCenterStore } from '@/modules/ext-task-center/ext-task-center-store';
import { useExtWorkflowStore } from '@/modules/ext-workflow/ext-workflow-store';
import { useExtWorkspaceStore } from '@/modules/ext-workspace/ext-workspace-store';

/**
 * 工单 #436 全 7 项扩展联合激活、RBAC 三重门控、0 扩展纯内核收敛与纯浏览器 `28003` 降级联合离线回归套件。
 *
 * 严格遵循最高 IPC 接缝原则（仅在 `mockIPC`/`mockWindows`/`fetch` 最外缘打桩），完整验证：
 * 1. 全 7 项扩展（`desktop` / `workspace` / `notice` / `workflow` / `file` / `document` / `task-center`）联合装配无冲突；
 * 2. 超管 `*:*:*` 全开态下导航、聚焦卡、统一右侧抽屉、托盘弹层与 `dispatchBizUrl` 协同工作；
 * 3. 普通员工（`permissions: []`）自动收敛隐藏 `ext-workflow` 与 `ext-document`，零 `403`；
 * 4. 纯内核 `enabledExtensions: []` 自动收敛为 3 项常驻导航，抽屉按钮与截屏扩展槽位归零；
 * 5. 纯浏览器 `28003` 降级态全壳零白屏、零未捕获异常。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const ALL_7_EXTS = [...DESKTOP_EXTENSION_IDS];

function makeUser(
  enabledExtensions: string[],
  permissions: string[],
): AdminProfileVO {
  return {
    userId: '8004099',
    tenantId: '88001',
    tenantName: '华东综合研发中心',
    username: 'linzhi',
    nickname: '林知',
    roles: permissions.includes('*:*:*') ? ['super_admin'] : ['employee'],
    permissions,
    enabledExtensions,
    tenantEnabled: true,
    passwordNeedsChange: false,
  };
}

function makeRegistry(user: AdminProfileVO): ProfileRegistryData {
  return {
    activeProfileId: 'prod',
    profiles: [
      {
        id: 'prod',
        name: '生产环境',
        apiBaseUrl: 'https://api.example.com',
        webAdminUrl: 'https://admin.example.com',
        allowInsecureHttp: false,
        lastLoginSummary: user,
      },
    ],
  };
}

function makeShellSnapshot(user: AdminProfileVO): ShellSnapshot {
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
    currentUser: user,
    pinEnabled: false,
    pinLocked: false,
    idleLockMinutes: 15,
    clipboardPaused: false,
    isDebugBuild: false,
  };
}

function resetAllStores(
  user: AdminProfileVO,
  runtimeMode: 'tauri' | 'browser' = 'tauri',
  hub: ExtensionHubSnapshot = { badges: {}, trayFeeds: {}, updatedAt: 0 },
): void {
  useShellStore.setState({
    initialized: true,
    runtimeMode,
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
    profiles: makeRegistry(user).profiles,
    activeProfileId: 'prod',
    authStatus: 'authenticated',
    currentUser: user,
    enabledExtensions: user.enabledExtensions,
    userPermissions: user.permissions,
    extensionBadges: { ...hub.badges },
    extensionTrayFeeds: { ...hub.trayFeeds },
    drawerOpen: false,
    activeDrawerTabId: null,
    drawerFocusId: null,
    pinEnabled: false,
    pinLocked: false,
    idleLockMinutes: 15,
    clipboardPaused: false,
    pendingRecoveryCodes: null,
    profileModalOpen: false,
    deviceFingerprintResetSuggested: false,
  });

  useExtDesktopStore.setState({
    channel: 'stable',
    capability: null,
    updatePolicy: null,
    securityNotice: null,
    pendingWipeAckCount: 0,
    checkingPolicy: false,
    installingUpdate: false,
    installProgress: null,
    lastInstallOutcome: null,
    updateModalOpen: false,
  });
  useExtWorkspaceStore.getState().reset();
  useExtNoticeStore.getState().reset();
  useExtWorkflowStore.getState().reset();
  useExtFileStore.getState().reset();
  useExtTaskCenterStore.getState().reset();
}

function installUnifiedMocks(
  user: AdminProfileVO,
  hub: ExtensionHubSnapshot,
): void {
  mockIPC((cmd, args) => {
    if (cmd === 'shell_get_snapshot') return makeShellSnapshot(user);
    if (cmd === 'profile_list') return makeRegistry(user);
    if (cmd === 'ext_hub_get_snapshot') return hub;
    if (cmd === 'bookmarks_list') return [];
    if (cmd === 'ext_desktop_get_snapshot') {
      return {
        channel: 'stable',
        updatePolicy: null,
        lastSecurityNotice: null,
        capability: {
          mode: 'browser_download',
          hasSigningKey: false,
          reason: '开源无签名构建包',
        },
        pendingWipeAckCount: 0,
      };
    }
    if (cmd === 'ext_desktop_check_update_policy') return null;
    if (cmd === 'ext_desktop_heartbeat') {
      return { status: 'ACTIVE', policy: null, securityNotice: null };
    }
    if (cmd === 'ext_notice_get_snapshot') {
      return {
        mode: 'connected',
        unreadCount: hub.badges.notice ?? 0,
        lastError: null,
      };
    }
    if (cmd === 'ext_notice_start_stream' || cmd === 'ext_notice_stop_stream') return null;
    if (cmd === 'ext_workflow_sync_hub') {
      return {
        todoCount: hub.badges.workflow ?? 0,
        unreadCcCount: 0,
        returnedCount: 0,
      };
    }
    if (cmd === 'ext_workspace_get_state') {
      return {
        syncing: false,
        lastSyncCursor: 0,
        lastSyncedAt: null,
        dirtyCount: 0,
        lastError: null,
      };
    }
    if (
      cmd === 'ext_workspace_list_notes' ||
      cmd === 'ext_workspace_list_todos' ||
      cmd === 'ext_workspace_list_snippets'
    ) {
      return [];
    }
    if (cmd === 'ext_workspace_set_tz_offset') return null;
    if (cmd === 'ext_file_list_upload_tasks') return [];
    if (cmd === 'ext_task_center_sync_badge') return null;
    if (cmd === 'gateway_request') {
      const req = args as { path: string };
      if (req.path.startsWith('/admin/ext/task-center/my/tasks/recent')) {
        return { runningCount: hub.badges['task-center'] ?? 0, items: [] };
      }
      if (req.path.startsWith('/admin/ext/task-center/my/tasks/page')) {
        return { records: [], total: 0, size: 15, current: 1, pages: 1 };
      }
      if (req.path.startsWith('/admin/ext/notice/preferences')) {
        return {
          dndEnabled: false,
          dndStart: '22:00',
          dndEnd: '08:00',
          mutedTypes: [],
          allowUrgentBreakthrough: true,
        };
      }
      if (req.path.startsWith('/admin/ext/workflow/tasks/workbench-counts')) {
        return { todoCount: hub.badges.workflow ?? 0, unreadCcCount: 0, returnedCount: 0 };
      }
      if (req.path.includes('/page')) {
        return { records: [], total: 0, size: 15, current: 1, pages: 1 };
      }
      return {};
    }
    return null;
  });
}

describe('工单 #436 全 7 项扩展联合激活、三重门控与纯浏览器 28003 回归', () => {
  beforeEach(() => {
    clearMocks();
    mockWindows('main');
  });

  afterEach(() => {
    clearMocks();
    vi.restoreAllMocks();
  });

  it('7 项官方扩展全量声明式注册完整无重，超管全开态各槽位与跨窗角标协同正常', async () => {
    const registeredIds = REGISTERED_EXTENSION_SLICES.map((s) => s.id);
    expect(registeredIds).toHaveLength(7);
    expect(new Set(registeredIds)).toEqual(new Set(ALL_7_EXTS));

    const superUser = makeUser(ALL_7_EXTS, ['*:*:*']);
    const hub: ExtensionHubSnapshot = {
      badges: {
        notice: 4,
        workflow: 2,
        file: 1,
        'task-center': 3,
      },
      trayFeeds: {
        notice: [
          {
            id: 'n-1',
            extensionId: 'notice',
            title: '系统安全巡检完成',
            subtitle: '刚刚',
            bizUrl: '/ext/notice?noticeId=101',
          },
        ],
      },
      updatedAt: 1735550000000,
    };
    installUnifiedMocks(superUser, hub);
    resetAllStores(superUser, 'tauri', hub);

    const wiring = resolveActiveExtensions(
      superUser.enabledExtensions,
      REGISTERED_EXTENSION_SLICES,
      superUser.permissions,
    );
    expect(wiring.activeExtensionIds).toHaveLength(7);
    expect(wiring.navItems.map((n) => n.extensionId)).toEqual([
      'notice',
      'workflow',
      'workspace',
      'file',
      'document',
    ]);
    expect(wiring.drawerTabs.map((t) => t.id)).toEqual(['file', 'task-center']);
    expect(wiring.captureActions.map((a) => a.extensionId)).toEqual(['file']);
    expect(wiring.spotlightProviders.map((p) => p.extensionId)).toEqual(['workspace']);
    expect(wiring.globalOverlays.map((g) => g.extensionId)).toEqual(['desktop']);

    const mainRender = render(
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

    // 1. 左侧主导航 3 常驻 + 5 扩展全部渲染且角标同步
    expect(await screen.findByTestId('nav-item-home')).toBeInTheDocument();
    expect(screen.getByTestId('nav-item-ext-notice')).toBeInTheDocument();
    expect(screen.getByTestId('nav-item-ext-workflow')).toBeInTheDocument();
    expect(screen.getByTestId('nav-item-ext-workspace')).toBeInTheDocument();
    expect(screen.getByTestId('nav-item-ext-file')).toBeInTheDocument();
    expect(screen.getByTestId('nav-item-ext-document')).toBeInTheDocument();
    expect(screen.getByTestId('nav-badge-ext-notice')).toHaveTextContent('4');
    expect(screen.getByTestId('nav-badge-ext-workflow')).toHaveTextContent('2');

    // 2. 顶栏统一抽屉聚合角标 = file(1) + task-center(3) = 4
    expect(screen.getByTestId('titlebar-drawer-badge')).toHaveTextContent('4');
    fireEvent.click(screen.getByTestId('titlebar-drawer-toggle'));
    expect(await screen.findByTestId('transfer-task-drawer-tablist')).toBeInTheDocument();
    expect(screen.getByTestId('transfer-task-tab-badge-file')).toHaveTextContent('1');
    expect(screen.getByTestId('transfer-task-tab-badge-task-center')).toHaveTextContent('3');

    // 3. dispatchBizUrl 精准分发 6 项站内扩展路由及 Web 管理后台兜底
    expect(resolveBizUrlTarget('/ext/notice?id=10', wiring.activeExtensionIds)).toEqual({
      kind: 'desktop-route',
      extensionId: 'notice',
      route: '/main/inbox?id=10',
    });
    expect(resolveBizUrlTarget('/ext/document?recordId=8', wiring.activeExtensionIds)).toEqual({
      kind: 'desktop-route',
      extensionId: 'document',
      route: '/main/document?recordId=8',
    });
    expect(resolveBizUrlTarget('/ext/task-center?taskId=55', wiring.activeExtensionIds)).toEqual({
      kind: 'desktop-drawer',
      extensionId: 'task-center',
      tabId: 'task-center',
      focusId: '55',
    });
    expect(resolveBizUrlTarget('/system/user', wiring.activeExtensionIds)).toEqual({
      kind: 'web-admin',
      path: '/system/user',
    });

    const openedRoutes: string[] = [];
    await dispatchBizUrl('/ext/file?tab=shares', {
      activeExtensionIds: wiring.activeExtensionIds,
      navigateMain: (r) => {
        openedRoutes.push(r);
      },
    });
    expect(openedRoutes).toEqual(['/main/file?tab=shares']);

    mainRender.unmount();

    // 4. 托盘弹层与 ExtensionRuntimeHub 跨窗共享未读动态
    const trayRender = render(
      <MemoryRouter initialEntries={['/tray-popover']}>
        <TrayPopoverView trayFeeds={wiring.trayFeeds} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('系统安全巡检完成')).toBeInTheDocument();
    trayRender.unmount();
  });

  it('普通员工零 RBAC 扩展权限自动收敛隐藏 workflow/document；0 扩展纯内核态无死入口', () => {
    // 1. 普通员工：后端 7 扩展全开，但 permissions 为空 -> 仅激活 5 项 @SaCheckLogin 扩展
    const normalWiring = resolveActiveExtensions(ALL_7_EXTS, REGISTERED_EXTENSION_SLICES, []);
    expect(normalWiring.activeExtensionIds).toEqual([
      'desktop',
      'workspace',
      'notice',
      'file',
      'task-center',
    ]);
    expect(normalWiring.navItems.map((n) => n.extensionId)).toEqual([
      'notice',
      'workspace',
      'file',
    ]);

    // 2. 纯内核 0 扩展态：所有扩展槽位归零（仅 globalOverlays 随编译留存）
    const pureWiring = resolveActiveExtensions([], REGISTERED_EXTENSION_SLICES, ['*:*:*']);
    expect(pureWiring.activeExtensionIds).toEqual([]);
    expect(pureWiring.navItems).toEqual([]);
    expect(pureWiring.focusCards).toEqual([]);
    expect(pureWiring.drawerTabs).toEqual([]);
    expect(pureWiring.captureActions).toEqual([]);
    expect(pureWiring.spotlightProviders).toEqual([]);
  });

  it('纯浏览器 28003 预览态加载全 7 扩展工作台零白屏、零未捕获异常', async () => {
    clearMocks();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    localStorage.setItem(`${BRAND_CONFIG.storagePrefix}:locale`, 'zh-CN');
    sessionStorage.setItem(`${BRAND_CONFIG.storagePrefix}:preview-session:browser-proxy`, 'preview-token-1');

    const browserUser = makeUser(ALL_7_EXTS, ['*:*:*']);
    resetAllStores(browserUser, 'browser');

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/admin/auth/info')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ code: 200, msg: 'ok', data: browserUser }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            code: 200,
            msg: 'ok',
            data: { records: [], total: 0, size: 15, current: 1, pages: 1, runningCount: 0, items: [] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    });

    const wiring = resolveActiveExtensions(
      browserUser.enabledExtensions,
      REGISTERED_EXTENSION_SLICES,
      browserUser.permissions,
    );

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

    expect(await screen.findByTestId('runtime-mode-pill')).toHaveTextContent('浏览器预览');
    expect(screen.getByTestId('nav-item-ext-file')).toBeInTheDocument();
    expect(screen.getByTestId('nav-item-ext-document')).toBeInTheDocument();
  });
});
