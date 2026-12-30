import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REGISTERED_EXTENSION_SLICES,
  resolveActiveExtensions,
} from '@/app/extension-wiring';
import {
  buildPublicFileShareUrl,
  downloadAndRevealTaskArtifact,
  listFileUploadTasks,
  type AdminProfileVO,
  type ExtFileVO,
  type FileShareVO,
  type FileUploadTaskRecord,
  type ProfileRegistryData,
  type ShellSnapshot,
  type TaskDetailVO,
  type TaskItemVO,
} from '@/bridge';
import { dispatchBizUrl } from '@/core/routing/biz-url';
import { MainWindowShell } from '@/core/shell/MainWindowShell';
import { useShellStore } from '@/core/state/shell-store';
import { CaptureOverlayView } from '@/core/views/CaptureOverlayView';
import { CoreHomeView } from '@/core/views/CoreHomeView';
import { useExtFileStore } from '@/modules/ext-file/ext-file-store';
import { useExtTaskCenterStore } from '@/modules/ext-task-center/ext-task-center-store';

/**
 * 工单 #434 `ext-file` 与 `ext-task-center` 双切片最高 IPC 接缝离线测试：
 * 1. Core 统一右侧「传输与任务抽屉」四态裁剪自适应（双开切 Tab 聚合徽标 / 单开 `file` / 单开 `task-center` / 双裁隐藏）；
 * 2. `ext-file` 「快传与外链」双页签：我的快传分页、下载、删除、创建受控外链（有效期 + 提取码 + 最大次数），
 *    以及我的外链查看本人提取码、复制 `<apiBaseUrl>/public/ext/file/share/{shareCode}` 与撤销外链；
 * 3. `ext-file` 文件传输抽屉页签：暂停、断点续传、源文件修改 `NEEDS_REBUILD` 一键重建；
 * 4. `CaptureOverlayView` 截屏标注「快传并复制外链」动作槽位闭环调用 `ext_file_capture_quick_share`；
 * 5. `ext-task-center` 异步任务抽屉页签：6 态筛选、取消、重跑、「下载并定位」（`ext_task_center_download_and_reveal`）
 *    与 `dispatchBizUrl('/ext/task-center?taskId=...')` 自动展抽屉并高亮聚焦任务；
 * 6. 纯浏览器 `28003` 预览态优雅降级行为校验。
 *
 * @author Ateng
 * @since 2026-12-30
 */

function makeUser(enabledExtensions: string[] = ['file', 'task-center']): AdminProfileVO {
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
    urlScheme: 'solid-desktop',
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
    urlScheme: 'solid-desktop',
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
  useExtFileStore.getState().reset();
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

describe('工单 #434 ext-file 与 ext-task-center 双切片离线验证', () => {
  beforeEach(() => {
    clearMocks();
    mockWindows('main');
  });

  afterEach(() => {
    clearMocks();
    vi.restoreAllMocks();
  });

  it('统一右侧抽屉严格适配四态裁剪：双开聚合徽标切 Tab / 单开直出无 Tab 条 / 双裁彻底隐身', async () => {
    const setupBaseMocks = (user: AdminProfileVO, badges: Record<string, number>) => {
      mockIPC((cmd, args) => {
        if (cmd === 'shell_get_snapshot') return makeShellSnapshot(user);
        if (cmd === 'profile_list') return makeRegistry(user);
        if (cmd === 'ext_hub_get_snapshot') return { badges, trayFeeds: {} };
        if (cmd === 'ext_file_list_upload_tasks') return [];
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

    // 1. 双开模式（file + task-center）
    const bothUser = makeUser(['file', 'task-center']);
    setupBaseMocks(bothUser, { file: 2, 'task-center': 1 });
    resetStores(bothUser, { file: 2, 'task-center': 1 });
    const bothRender = renderDesktopShell('/main/home', bothUser);

    const toggleBtn = await screen.findByTestId('titlebar-drawer-toggle');
    expect(screen.getByTestId('titlebar-drawer-badge')).toHaveTextContent('3');
    fireEvent.click(toggleBtn);

    expect(await screen.findByTestId('transfer-task-drawer-tablist')).toBeInTheDocument();
    expect(screen.getByTestId('transfer-task-tab-file')).toHaveTextContent('文件传输');
    expect(screen.getByTestId('transfer-task-tab-task-center')).toHaveTextContent('异步任务');
    expect(screen.getByTestId('ext-file-drawer-tab')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('transfer-task-tab-task-center'));
    expect(await screen.findByTestId('ext-task-center-drawer-tab')).toBeInTheDocument();
    bothRender.unmount();

    // 2. 单开 ext-file：无顶部 Tab 切换条，直出「文件传输」
    const fileOnlyUser = makeUser(['file']);
    setupBaseMocks(fileOnlyUser, { file: 1 });
    resetStores(fileOnlyUser, { file: 1 });
    const fileRender = renderDesktopShell('/main/home', fileOnlyUser);
    fireEvent.click(await screen.findByTestId('titlebar-drawer-toggle'));
    expect(await screen.findByTestId('ext-file-drawer-tab')).toBeInTheDocument();
    expect(screen.queryByTestId('transfer-task-drawer-tablist')).not.toBeInTheDocument();
    fileRender.unmount();

    // 3. 单开 ext-task-center：无顶部 Tab 切换条，直出「异步任务」
    const taskOnlyUser = makeUser(['task-center']);
    setupBaseMocks(taskOnlyUser, { 'task-center': 1 });
    resetStores(taskOnlyUser, { 'task-center': 1 });
    const taskRender = renderDesktopShell('/main/home', taskOnlyUser);
    fireEvent.click(await screen.findByTestId('titlebar-drawer-toggle'));
    expect(await screen.findByTestId('ext-task-center-drawer-tab')).toBeInTheDocument();
    expect(screen.queryByTestId('transfer-task-drawer-tablist')).not.toBeInTheDocument();
    taskRender.unmount();

    // 4. 双裁模式（无 file、无 task-center）：入口按钮与抽屉彻底隐身
    const pureUser = makeUser([]);
    setupBaseMocks(pureUser, {});
    resetStores(pureUser, {});
    const pureRender = renderDesktopShell('/main/home', pureUser);
    expect(screen.queryByTestId('titlebar-drawer-toggle')).not.toBeInTheDocument();
    expect(screen.queryByTestId('transfer-task-drawer')).not.toBeInTheDocument();
    pureRender.unmount();
  });

  it('ext-file「快传与外链」支持个人文件分页、创建受控外链、展示提取码、撤销与断点队列重建', async () => {
    const user = makeUser(['file', 'task-center']);
    let personalFiles: ExtFileVO[] = [
      {
        id: '7001',
        originalName: 'Q4架构评审包.zip',
        fileExt: 'zip',
        fileCategory: 'ARCHIVE',
        fileSize: 28 * 1024 * 1024,
        bizScope: 'PERSONAL_DROP',
        createTime: '2026-12-30 10:00:00',
      },
    ];
    let myShares: FileShareVO[] = [
      {
        id: '8101',
        fileId: '7001',
        originalName: 'Q4架构评审包.zip',
        fileSize: 28 * 1024 * 1024,
        fileDeleted: false,
        shareCode: 'SolidShare88',
        hasExtractCode: true,
        extractCode: 'K9P2',
        expireTime: '2027-01-06 10:00:00',
        maxDownloads: 10,
        downloadCount: 2,
        status: 'ACTIVE',
      },
    ];
    const uploadTasks: FileUploadTaskRecord[] = [
      {
        taskId: 'up-paused-1',
        localPath: 'D:\\docs\\big-demo.mp4',
        fileName: 'big-demo.mp4',
        fileSize: 120 * 1024 * 1024,
        fileMtime: 1735550000000,
        uploadToken: 'tok-resume-1',
        uploadMode: 'PRESIGNED_MULTIPART',
        chunkSize: 10 * 1024 * 1024,
        totalParts: 12,
        uploadedParts: [1, 2, 3, 4],
        status: 'PAUSED',
        instantUploaded: false,
        progressPercent: 31,
        createdAt: 1735550000000,
        updatedAt: 1735550010000,
      },
      {
        taskId: 'up-rebuild-1',
        localPath: 'D:\\docs\\edited-spec.pdf',
        fileName: 'edited-spec.pdf',
        fileSize: 15 * 1024 * 1024,
        fileMtime: 1735550000000,
        totalParts: 3,
        uploadedParts: [1],
        status: 'NEEDS_REBUILD',
        errorMessage: '检测到本地源文件已被修改，原有续传会话已失效，请一键重建上传',
        instantUploaded: false,
        progressPercent: 31,
        createdAt: 1735550000000,
        updatedAt: 1735550005000,
      },
    ];

    const invokedCommands: string[] = [];
    const createdSharePayloads: Array<Record<string, unknown>> = [];

    mockIPC((cmd, args) => {
      invokedCommands.push(cmd);
      if (cmd === 'shell_get_snapshot') return makeShellSnapshot(user);
      if (cmd === 'profile_list') return makeRegistry(user);
      if (cmd === 'ext_hub_get_snapshot') return { badges: {}, trayFeeds: {} };
      if (cmd === 'ext_file_list_upload_tasks') return uploadTasks;
      if (cmd === 'ext_file_resume_upload') {
        return { ...uploadTasks[0]!, status: 'UPLOADING' };
      }
      if (cmd === 'ext_file_rebuild_upload') {
        return {
          ...uploadTasks[1]!,
          taskId: 'up-rebuilt-2',
          status: 'QUEUED',
          errorMessage: null,
          uploadedParts: [],
          progressPercent: 0,
        };
      }
      if (cmd === 'ext_file_download_personal') {
        return {
          fileId: '7001',
          fileName: 'Q4架构评审包.zip',
          localPath: 'C:\\Users\\admin\\Downloads\\Q4架构评审包.zip',
          byteSize: 28 * 1024 * 1024,
          revealedInDir: true,
        };
      }
      if (cmd === 'ext_task_center_sync_badge') return null;
      if (cmd === 'gateway_request') {
        const req = args as { method: string; path: string; body?: Record<string, unknown> };
        if (req.method === 'GET' && req.path.startsWith('/admin/ext/file/my/page')) {
          return {
            records: personalFiles,
            total: personalFiles.length,
            size: 15,
            current: 1,
            pages: 1,
          };
        }
        if (req.method === 'POST' && req.path === '/admin/ext/file/my/shares') {
          createdSharePayloads.push(req.body ?? {});
          const created: FileShareVO = {
            id: '8102',
            fileId: String(req.body?.fileId ?? '7001'),
            originalName: 'Q4架构评审包.zip',
            fileSize: 28 * 1024 * 1024,
            fileDeleted: false,
            shareCode: 'NewCode9988',
            hasExtractCode: Boolean(req.body?.extractCode),
            extractCode: (req.body?.extractCode as string | undefined) ?? null,
            expireTime: '2027-01-06 18:00:00',
            maxDownloads: (req.body?.maxDownloads as number | undefined) ?? null,
            downloadCount: 0,
            status: 'ACTIVE',
          };
          myShares = [created, ...myShares];
          return created;
        }
        if (req.method === 'GET' && req.path.startsWith('/admin/ext/file/my/shares/page')) {
          return {
            records: myShares,
            total: myShares.length,
            size: 15,
            current: 1,
            pages: 1,
          };
        }
        if (req.method === 'PUT' && req.path === '/admin/ext/file/my/shares/8101/revoke') {
          myShares = myShares.map((s) => (s.id === '8101' ? { ...s, status: 'REVOKED' } : s));
          return null;
        }
        if (req.method === 'DELETE' && req.path === '/admin/ext/file/my/7001') {
          personalFiles = [];
          return null;
        }
        if (req.path.startsWith('/admin/ext/task-center/my/tasks/recent')) {
          return { runningCount: 0, items: [] };
        }
      }
      return null;
    });

    resetStores(user);
    renderDesktopShell('/main/file', user);

    // 1. 断言「我的快传」列表渲染与创建受控外链
    expect(await screen.findByTestId('ext-file-row-7001')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ext-file-share-btn-7001'));
    expect(await screen.findByTestId('ext-file-share-modal')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('ext-file-share-extract-code-input'), {
      target: { value: 'AB12' },
    });
    fireEvent.change(screen.getByTestId('ext-file-share-max-downloads-input'), {
      target: { value: '5' },
    });
    fireEvent.click(screen.getByTestId('ext-file-share-submit-btn'));

    expect(await screen.findByTestId('ext-file-created-share-url')).toHaveTextContent(
      'https://api.example.com/public/ext/file/share/NewCode9988',
    );
    expect(screen.getByTestId('ext-file-created-extract-code')).toHaveTextContent('AB12');
    expect(createdSharePayloads[0]).toMatchObject({
      fileId: '7001',
      expireDays: 7,
      extractCode: 'AB12',
      maxDownloads: 5,
    });

    fireEvent.click(screen.getByRole('button', { name: '完成' }));

    // 2. 点击「下载」调用 Rust ext_file_download_personal
    fireEvent.click(screen.getByTestId('ext-file-download-btn-7001'));
    await waitFor(() => {
      expect(invokedCommands).toContain('ext_file_download_personal');
    });

    // 3. 切换至「我的外链」验证提取码显隐与撤销
    fireEvent.click(screen.getByTestId('ext-file-tab-shares'));
    expect(await screen.findByTestId('ext-file-share-row-8101')).toBeInTheDocument();
    expect(screen.getByTestId('ext-file-share-url-8101')).toHaveTextContent(
      'https://api.example.com/public/ext/file/share/SolidShare88',
    );
    expect(screen.getByTestId('ext-file-share-code-value-8101')).toHaveTextContent('••••');
    fireEvent.click(screen.getByTestId('ext-file-share-toggle-code-8101'));
    expect(screen.getByTestId('ext-file-share-code-value-8101')).toHaveTextContent('K9P2');

    fireEvent.click(screen.getByTestId('ext-file-share-revoke-8101'));
    await waitFor(() => {
      expect(screen.queryByTestId('ext-file-share-revoke-8101')).not.toBeInTheDocument();
    });

    // 4. 打开右侧传输队列：续传 PAUSED 任务并一键重建 NEEDS_REBUILD 任务
    fireEvent.click(screen.getByTestId('ext-file-open-queue-btn'));
    expect(await screen.findByTestId('ext-file-upload-item-up-paused-1')).toBeInTheDocument();
    expect(screen.getByTestId('ext-file-upload-item-up-rebuild-1')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ext-file-upload-resume-up-paused-1'));
    await waitFor(() => {
      expect(invokedCommands).toContain('ext_file_resume_upload');
    });

    fireEvent.click(screen.getByTestId('ext-file-upload-rebuild-up-rebuild-1'));
    await waitFor(() => {
      expect(invokedCommands).toContain('ext_file_rebuild_upload');
      expect(screen.getByTestId('ext-file-upload-item-up-rebuilt-2')).toBeInTheDocument();
    });
  });

  it('截屏标注覆盖窗挂载 ext-file「快传并复制外链」动作并调用 ext_file_capture_quick_share', async () => {
    const user = makeUser(['file']);
    const wiring = resolveActiveExtensions(
      user.enabledExtensions,
      REGISTERED_EXTENSION_SLICES,
      user.permissions,
    );
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    let uploadedBytesLen = 0;
    let cancelCalled = false;

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeShellSnapshot(user);
      if (cmd === 'profile_list') return makeRegistry(user);
      if (cmd === 'capture_get_session') {
        return {
          captureId: 'cap-434-1',
          createdAtMs: 1735550000000,
          monitor: {
            id: 1,
            name: 'Primary',
            logicalX: 0,
            logicalY: 0,
            logicalWidth: 1280,
            logicalHeight: 720,
            physicalWidth: 1280,
            physicalHeight: 720,
            scaleFactor: 1,
          },
        };
      }
      if (cmd === 'capture_get_frame_bytes') {
        return pngBytes.buffer;
      }
      if (cmd === 'ext_file_capture_quick_share') {
        const payload = args as { pngBytes: number[] };
        uploadedBytesLen = Array.isArray(payload.pngBytes) ? payload.pngBytes.length : 0;
        return {
          fileId: '9901',
          fileName: 'screenshot-1735550000000.png',
          shareId: '88001',
          shareCode: 'CapShare77',
          shareUrl: 'https://api.example.com/public/ext/file/share/CapShare77',
          expireTime: '2027-01-06 18:00:00',
        };
      }
      if (cmd === 'capture_cancel') {
        cancelCalled = true;
        return null;
      }
      return null;
    });

    resetStores(user);
    render(
      <MemoryRouter initialEntries={['/capture-overlay?id=cap-434-1']}>
        <CaptureOverlayView captureActions={wiring.captureActions} />
      </MemoryRouter>,
    );

    const canvas = await screen.findByTestId('capture-canvas');
    // 拖拽框选区域弹出底部标注工具栏
    fireEvent.mouseDown(canvas, { button: 0, clientX: 40, clientY: 40 });
    fireEvent.mouseMove(canvas, { clientX: 280, clientY: 200 });
    fireEvent.mouseUp(canvas);

    const quickShareBtn = await screen.findByTestId(
      'capture-ext-action-ext-file-capture-quick-share',
    );
    expect(quickShareBtn).toHaveTextContent('快传并复制外链');

    fireEvent.click(quickShareBtn);
    await waitFor(() => {
      expect(uploadedBytesLen).toBeGreaterThan(0);
      expect(cancelCalled).toBe(true);
    });
  });

  it('ext-task-center 支持 dispatchBizUrl 定位高亮、状态筛选、取消、重跑与「下载并定位」', async () => {
    const user = makeUser(['file', 'task-center']);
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
      if (cmd === 'ext_file_list_upload_tasks') return [];
      if (cmd === 'ext_task_center_sync_badge') return null;
      if (cmd === 'ext_task_center_download_and_reveal') {
        downloadInvokeArgs.push(args as Record<string, unknown>);
        return {
          taskId: '99102',
          filename: '12月结算汇总.xlsx',
          localPath: 'C:\\Users\\admin\\Downloads\\12月结算汇总.xlsx',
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

    // 1. 通过统一 dispatchBizUrl('/ext/task-center?taskId=99102') 打开右侧抽屉并聚焦 99102
    await dispatchBizUrl('/ext/task-center?taskId=99102', {
      activeExtensionIds: user.enabledExtensions,
      openDrawerInMain: (tabId, focusId) => useShellStore.getState().openDrawer(tabId, focusId),
    });

    const focusedCard = await screen.findByTestId('ext-task-item-99102');
    expect(focusedCard).toHaveAttribute('data-focused', 'true');
    expect(await screen.findByTestId('ext-task-summary-99102')).toHaveTextContent(
      '共导出 120 条结算记录，校验零异常',
    );

    // 2. 点击「下载并定位」调 Rust ext_task_center_download_and_reveal
    fireEvent.click(screen.getByTestId('ext-task-download-99102'));
    await waitFor(() => {
      expect(downloadInvokeArgs).toHaveLength(1);
      expect(downloadInvokeArgs[0]).toMatchObject({
        taskId: '99102',
        filename: '12月结算汇总.xlsx',
      });
    });

    // 3. 点击进行中任务「取消」与失败任务「重跑」
    fireEvent.click(screen.getByTestId('ext-task-cancel-99101'));
    await waitFor(() => {
      expect(invokedPaths).toContain('POST /admin/ext/task-center/my/tasks/99101/cancel');
    });

    fireEvent.click(screen.getByTestId('ext-task-rerun-99103'));
    await waitFor(() => {
      expect(invokedPaths).toContain('POST /admin/ext/task-center/my/tasks/99103/rerun');
    });

    // 4. 按状态过滤为 FAILED
    fireEvent.click(screen.getByTestId('ext-task-filter-FAILED'));
    await waitFor(() => {
      expect(invokedPaths.some((p) => p.includes('status=FAILED'))).toBe(true);
    });
  });

  it('纯浏览器 28003 预览态安全降级：公开外链构造精确、上传队列静默为空、产物下载回退现签短链', async () => {
    clearMocks();
    // 清除 Tauri 全局标记进入纯浏览器预览态
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;

    expect(buildPublicFileShareUrl('https://api.example.com/', 'ShareXYZ')).toBe(
      'https://api.example.com/public/ext/file/share/ShareXYZ',
    );
    expect(await listFileUploadTasks()).toEqual([]);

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
