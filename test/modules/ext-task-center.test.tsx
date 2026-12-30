import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REGISTERED_EXTENSION_SLICES,
  resolveActiveExtensions,
} from '@/app/extension-wiring';
import {
  downloadAndRevealTaskArtifact,
  type AdminProfileVO,
  type ProfileRegistryData,
  type ShellSnapshot,
  type TaskDetailVO,
  type TaskItemVO,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { dispatchBizUrl } from '@/core/routing/biz-url';
import { MainWindowShell } from '@/core/shell/MainWindowShell';
import { useShellStore } from '@/core/state/shell-store';
import { CoreHomeView } from '@/core/views/CoreHomeView';
import { useExtTaskCenterStore } from '@/modules/ext-task-center/ext-task-center-store';

/**
 * `ext-task-center` 独立桌面切片最高 IPC 接缝离线测试（零跨扩展横向依赖）：
 * 1. Core 统一右侧「传输与任务抽屉」在单开 `ext-task-center` 时直出无顶部 Tab 条、关闭时彻底隐身；
 * 2. 异步任务抽屉页签：6 态筛选、取消、重跑、「下载并定位」（`ext_task_center_download_and_reveal`）
 *    与 `dispatchBizUrl('/ext/task-center?taskId=...')` 自动展抽屉并高亮聚焦任务；
 * 3. 纯浏览器 `28003` 预览态产物下载回退现签短链优雅降级校验。
 *
 * @author Ateng
 * @since 2026-12-30
 */

function makeUser(enabledExtensions: string[] = ['task-center']): AdminProfileVO {
  return {
    userId: '8004002',
    tenantId: '88001',
    tenantName: '华东研发中心',
    username: 'qiaoan',
    nickname: '乔安',
    roles: ['employee'],
    permissions: [],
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

function resetStores(user: AdminProfileVO, badges: Record<string, number> = {}): void {
  useShellStore.setState({
    initialized: true,
    runtimeMode: 'tauri',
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
    extensionBadges: badges,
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
    deviceFingerprintResetSuggested: false,
  });
  useExtTaskCenterStore.getState().reset();
}

function renderDesktopShell(initialPath: string, user: AdminProfileVO) {
  const wiring = resolveActiveExtensions(
    user.enabledExtensions,
    REGISTERED_EXTENSION_SLICES,
    user.permissions,
  );
  return {
    wiring,
    ...render(
      <MemoryRouter initialEntries={[initialPath]}>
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
            {wiring.navItems.map((slot) => {
              const Comp = slot.component;
              return (
                <Route
                  key={slot.id}
                  path={slot.path.replace(/^\/main\//, '')}
                  element={<Comp />}
                />
              );
            })}
          </Route>
        </Routes>
      </MemoryRouter>,
    ),
  };
}

describe('ext-task-center 独立桌面切片离线验证', () => {
  beforeEach(() => {
    clearMocks();
    mockWindows('main');
  });

  afterEach(() => {
    clearMocks();
    vi.restoreAllMocks();
  });

  it('单开 ext-task-center 时右侧抽屉无 Tab 切换条直出「异步任务」，关闭时入口彻底隐身', async () => {
    const setupMocks = (user: AdminProfileVO, badges: Record<string, number>) => {
      mockIPC((cmd, args) => {
        if (cmd === 'shell_get_snapshot') return makeShellSnapshot(user);
        if (cmd === 'profile_list') return makeRegistry(user);
        if (cmd === 'ext_hub_get_snapshot') return { badges, trayFeeds: {} };
        if (cmd === 'ext_task_center_sync_badge') return null;
        if (cmd === 'gateway_request') {
          const payload = args as { path: string };
          if (payload.path.startsWith('/admin/ext/task-center/my/tasks/recent')) {
            return { runningCount: badges['task-center'] ?? 0, items: [] };
          }
          if (payload.path.startsWith('/admin/ext/task-center/my/tasks/page')) {
            return { records: [], total: 0, size: 15, current: 1, pages: 1 };
          }
        }
        return null;
      });
    };

    const taskOnlyUser = makeUser(['task-center']);
    setupMocks(taskOnlyUser, { 'task-center': 1 });
    resetStores(taskOnlyUser, { 'task-center': 1 });
    const taskRender = renderDesktopShell('/main/home', taskOnlyUser);
    expect(await screen.findByTestId('titlebar-drawer-badge')).toHaveTextContent('1');
    fireEvent.click(screen.getByTestId('titlebar-drawer-toggle'));
    expect(await screen.findByTestId('ext-task-center-drawer-tab')).toBeInTheDocument();
    expect(screen.queryByTestId('transfer-task-drawer-tablist')).not.toBeInTheDocument();
    taskRender.unmount();

    const pureUser = makeUser([]);
    setupMocks(pureUser, {});
    resetStores(pureUser, {});
    const pureRender = renderDesktopShell('/main/home', pureUser);
    expect(screen.queryByTestId('titlebar-drawer-toggle')).not.toBeInTheDocument();
    expect(screen.queryByTestId('transfer-task-drawer')).not.toBeInTheDocument();
    pureRender.unmount();
  });

  it('ext-task-center 支持 dispatchBizUrl 定位高亮、状态筛选、取消、重跑与「下载并定位」', async () => {
    const user = makeUser(['task-center']);
    const allTasks: TaskItemVO[] = [
      {
        id: '99101',
        taskCode: 'TK-20261230-01',
        taskType: 'USER_EXPORT',
        taskTypeLabel: '员工花名册导出',
        title: '华东区在职员工花名册导出',
        status: 'RUNNING',
        progress: 64,
        stageMessage: '正在写入 Excel 明细表',
        totalCount: 500,
        processedCount: 320,
        successCount: 320,
        failCount: 0,
        hasArtifact: false,
        artifactCleaned: false,
        canCancel: true,
        canDownload: false,
        canRerun: false,
      },
      {
        id: '99102',
        taskCode: 'TK-20261230-02',
        taskType: 'ORDER_EXPORT',
        taskTypeLabel: '结算单导出',
        title: '12 月度结算汇总表导出',
        status: 'SUCCESS',
        progress: 100,
        stageMessage: '导出完成，可下载产物',
        totalCount: 120,
        processedCount: 120,
        successCount: 120,
        failCount: 0,
        hasArtifact: true,
        artifactCleaned: false,
        artifactFilename: '12月结算汇总.xlsx',
        artifactFileSize: 409600,
        canCancel: false,
        canDownload: true,
        canRerun: false,
      },
      {
        id: '99103',
        taskCode: 'TK-20261230-03',
        taskType: 'ASSET_IMPORT',
        taskTypeLabel: '资产批量导入',
        title: '固定资产台账导入',
        status: 'FAILED',
        progress: 40,
        errorMessage: '第 18 行部门编码不存在',
        hasArtifact: false,
        artifactCleaned: false,
        canCancel: false,
        canDownload: false,
        canRerun: true,
      },
    ];
    const detail99102: TaskDetailVO = {
      ...allTasks[1]!,
      resultSummary: '共导出 120 条结算记录，校验零异常',
      traceId: 'trace-99102',
    };

    const invokedPaths: string[] = [];
    const downloadInvokeArgs: Array<Record<string, unknown>> = [];

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeShellSnapshot(user);
      if (cmd === 'profile_list') return makeRegistry(user);
      if (cmd === 'ext_hub_get_snapshot') return { badges: { 'task-center': 1 }, trayFeeds: {} };
      if (cmd === 'ext_task_center_sync_badge') return null;
      if (cmd === 'ext_task_center_download_and_reveal') {
        downloadInvokeArgs.push(args as Record<string, unknown>);
        return {
          taskId: '99102',
          filename: '12月结算汇总.xlsx',
          localPath: '/tmp/downloads/12月结算汇总.xlsx',
          byteSize: 409600,
          revealedInDir: true,
        };
      }
      if (cmd === 'gateway_request') {
        const req = args as { method: string; path: string };
        invokedPaths.push(`${req.method} ${req.path}`);
        if (req.path.startsWith('/admin/ext/task-center/my/tasks/recent')) {
          return { runningCount: 1, items: allTasks };
        }
        if (req.path.startsWith('/admin/ext/task-center/my/tasks/page')) {
          const statusMatch = req.path.match(/status=([A-Z_]+)/);
          const filtered = statusMatch
            ? allTasks.filter((t) => t.status === statusMatch[1])
            : allTasks;
          return {
            records: filtered,
            total: filtered.length,
            size: 15,
            current: 1,
            pages: 1,
          };
        }
        if (req.path === '/admin/ext/task-center/my/tasks/99102') {
          return detail99102;
        }
        if (req.method === 'POST' && req.path === '/admin/ext/task-center/my/tasks/99101/cancel') {
          return null;
        }
        if (req.method === 'POST' && req.path === '/admin/ext/task-center/my/tasks/99103/rerun') {
          return { taskId: '99104', status: 'PENDING', message: '已重新加入队列' };
        }
      }
      return null;
    });

    resetStores(user, { 'task-center': 1 });
    renderDesktopShell('/main/home', user);

    await dispatchBizUrl('/ext/task-center?taskId=99102', {
      activeExtensionIds: user.enabledExtensions,
      openDrawerInMain: (tabId, focusId) => useShellStore.getState().openDrawer(tabId, focusId),
    });

    const focusedCard = await screen.findByTestId('ext-task-item-99102');
    expect(focusedCard).toHaveAttribute('data-focused', 'true');
    expect(await screen.findByTestId('ext-task-summary-99102')).toHaveTextContent(
      '共导出 120 条结算记录，校验零异常',
    );

    fireEvent.click(screen.getByTestId('ext-task-download-99102'));
    await waitFor(() => {
      expect(downloadInvokeArgs).toHaveLength(1);
      expect(downloadInvokeArgs[0]).toMatchObject({
        taskId: '99102',
        filename: '12月结算汇总.xlsx',
      });
    });

    fireEvent.click(screen.getByTestId('ext-task-cancel-99101'));
    await waitFor(() => {
      expect(invokedPaths).toContain('POST /admin/ext/task-center/my/tasks/99101/cancel');
    });

    fireEvent.click(screen.getByTestId('ext-task-rerun-99103'));
    await waitFor(() => {
      expect(invokedPaths).toContain('POST /admin/ext/task-center/my/tasks/99103/rerun');
    });

    fireEvent.click(screen.getByTestId('ext-task-filter-FAILED'));
    await waitFor(() => {
      expect(invokedPaths.some((p) => p.includes('status=FAILED'))).toBe(true);
    });
  });

  it('纯浏览器 28003 预览态产物下载回退现签短链安全降级', async () => {
    clearMocks();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 200,
          msg: 'ok',
          data: {
            taskId: '99201',
            url: 'https://oss.example.com/artifacts/report.xlsx?sig=abc',
            filename: 'report.xlsx',
            fileSize: 10240,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const dl = await downloadAndRevealTaskArtifact('99201', 'report.xlsx');
    expect(dl.revealedInDir).toBe(false);
    expect(dl.browserDownloadUrl).toBe('https://oss.example.com/artifacts/report.xlsx?sig=abc');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
