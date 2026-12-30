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
  listFileUploadTasks,
  type AdminProfileVO,
  type ExtFileVO,
  type FileShareVO,
  type FileUploadTaskRecord,
  type ProfileRegistryData,
  type ShellSnapshot,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { MainWindowShell } from '@/core/shell/MainWindowShell';
import { useShellStore } from '@/core/state/shell-store';
import { CaptureOverlayView } from '@/core/views/CaptureOverlayView';
import { CoreHomeView } from '@/core/views/CoreHomeView';
import { useExtFileStore } from '@/modules/ext-file/ext-file-store';

/**
 * `ext-file` 独立桌面切片最高 IPC 接缝离线测试（零跨扩展横向依赖）：
 * 1. Core 统一右侧「传输与任务抽屉」在单开 `ext-file` 时直出无顶部 Tab 条、在无文件扩展时隐藏；
 * 2. 「快传与外链」双页签：我的快传分页、下载、删除、创建受控外链（有效期 + 提取码 + 最大次数），
 *    以及我的外链查看本人提取码、复制公开外链与撤销外链；
 * 3. 文件传输抽屉页签：暂停、断点续传、源文件修改 `NEEDS_REBUILD` 一键重建；
 * 4. `CaptureOverlayView` 截屏标注「快传并复制外链」动作槽位闭环调用 `ext_file_capture_quick_share`；
 * 5. 纯浏览器 `28003` 预览态优雅降级行为校验。
 *
 * @author Ateng
 * @since 2026-12-30
 */

function makeUser(enabledExtensions: string[] = ['file']): AdminProfileVO {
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
  useExtFileStore.getState().reset();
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

describe('ext-file 独立桌面切片离线验证', () => {
  beforeEach(() => {
    clearMocks();
    mockWindows('main');
  });

  afterEach(() => {
    clearMocks();
    vi.restoreAllMocks();
  });

  it('单开 ext-file 时右侧抽屉无 Tab 切换条直出「文件传输」，关闭时入口彻底隐身', async () => {
    const setupMocks = (user: AdminProfileVO, badges: Record<string, number>) => {
      mockIPC((cmd) => {
        if (cmd === 'shell_get_snapshot') return makeShellSnapshot(user);
        if (cmd === 'profile_list') return makeRegistry(user);
        if (cmd === 'ext_hub_get_snapshot') return { badges, trayFeeds: {} };
        if (cmd === 'ext_file_list_upload_tasks') return [];
        return null;
      });
    };

    const fileOnlyUser = makeUser(['file']);
    setupMocks(fileOnlyUser, { file: 2 });
    resetStores(fileOnlyUser, { file: 2 });
    const fileRender = renderDesktopShell('/main/home', fileOnlyUser);
    expect(await screen.findByTestId('titlebar-drawer-badge')).toHaveTextContent('2');
    fireEvent.click(screen.getByTestId('titlebar-drawer-toggle'));
    expect(await screen.findByTestId('ext-file-drawer-tab')).toBeInTheDocument();
    expect(screen.queryByTestId('transfer-task-drawer-tablist')).not.toBeInTheDocument();
    fileRender.unmount();

    const pureUser = makeUser([]);
    setupMocks(pureUser, {});
    resetStores(pureUser, {});
    const pureRender = renderDesktopShell('/main/home', pureUser);
    expect(screen.queryByTestId('titlebar-drawer-toggle')).not.toBeInTheDocument();
    expect(screen.queryByTestId('transfer-task-drawer')).not.toBeInTheDocument();
    pureRender.unmount();
  });

  it('ext-file「快传与外链」支持个人文件分页、创建受控外链、展示提取码、撤销与断点队列重建', async () => {
    const user = makeUser(['file']);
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
        shareCode: 'DropShare88',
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
          localPath: '/tmp/downloads/Q4架构评审包.zip',
          byteSize: 28 * 1024 * 1024,
          revealedInDir: true,
        };
      }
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
      }
      return null;
    });

    resetStores(user);
    renderDesktopShell('/main/file', user);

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

    fireEvent.click(screen.getByTestId('ext-file-download-btn-7001'));
    await waitFor(() => {
      expect(invokedCommands).toContain('ext_file_download_personal');
    });

    fireEvent.click(screen.getByTestId('ext-file-tab-shares'));
    expect(await screen.findByTestId('ext-file-share-row-8101')).toBeInTheDocument();
    expect(screen.getByTestId('ext-file-share-url-8101')).toHaveTextContent(
      'https://api.example.com/public/ext/file/share/DropShare88',
    );
    expect(screen.getByTestId('ext-file-share-code-value-8101')).toHaveTextContent('••••');
    fireEvent.click(screen.getByTestId('ext-file-share-toggle-code-8101'));
    expect(screen.getByTestId('ext-file-share-code-value-8101')).toHaveTextContent('K9P2');

    fireEvent.click(screen.getByTestId('ext-file-share-revoke-8101'));
    await waitFor(() => {
      expect(screen.queryByTestId('ext-file-share-revoke-8101')).not.toBeInTheDocument();
    });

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

  it('纯浏览器 28003 预览态安全降级：公开外链构造精确且上传队列静默为空', async () => {
    clearMocks();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;

    expect(buildPublicFileShareUrl('https://api.example.com/', 'ShareXYZ')).toBe(
      'https://api.example.com/public/ext/file/share/ShareXYZ',
    );
    expect(await listFileUploadTasks()).toEqual([]);
  });
});
