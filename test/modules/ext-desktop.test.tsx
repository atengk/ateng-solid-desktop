import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REGISTERED_EXTENSION_SLICES,
  resolveActiveExtensions,
} from '@/app/extension-wiring';
import {
  checkExtDesktopUpdatePolicy,
  listMyDesktopDevices,
  type AdminProfileVO,
  type DesktopDeviceVO,
  type DesktopUpdatePolicySnapshot,
  type ExtDesktopRuntimeSnapshot,
  type ProfileRegistryData,
  type ShellSnapshot,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { MainWindowShell } from '@/core/shell/MainWindowShell';
import { useShellStore } from '@/core/state/shell-store';
import { CoreHomeView } from '@/core/views/CoreHomeView';
import { CoreSettingsView } from '@/core/views/CoreSettingsView';
import { useExtDesktopStore } from '@/modules/ext-desktop/ext-desktop-store';

/**
 * 工单 #430 `ext-desktop` 切片最高 IPC 接缝离线测试：
 * 1. 冷启动未登录态匿名 `/policy` 裁决 `FORCE` 弹出不可跳过全屏强更阻断覆层，
 *    一档无公钥构建 / Linux `.deb` 自动降级为安全浏览器下载链接；
 * 2. 登录后 `OPTIONAL` 策略在顶栏呈现低调更新微标，有效 Ed25519 公钥下点击调用动态端点验签安装并提示重启；
 * 3. `129010`（已完成远程擦除）、`129009`（已吊销保留隔离库）与 `129011`（登录页高亮「重置本机终端指纹」）完整闭环；
 * 4. 设置页「账号与设备」内嵌历史桌面终端台账：展示在线/离线设备、严格禁用当前本机防误擦、并对遗失设备发起自助远程擦除；
 * 5. 纯浏览器 28003 预览降级链路经同源 `/public` 与 `/admin` 代理真实可用。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const SAMPLE_USER: AdminProfileVO = {
  userId: '8001001',
  tenantId: '88001',
  tenantName: '华东研发中心',
  username: 'chenmo',
  nickname: '陈默',
  roles: ['employee'],
  permissions: [],
  enabledExtensions: ['desktop'],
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

function makeShellSnapshot(overrides: Partial<ShellSnapshot> = {}): ShellSnapshot {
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

function resetStores(): void {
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
    authStatus: 'unauthenticated',
    currentUser: null,
    enabledExtensions: [],
    userPermissions: [],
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
}

function renderMainShell(initialPath = '/main/home', enabledExtensions: string[] = ['desktop']) {
  const wiring = resolveActiveExtensions(enabledExtensions, REGISTERED_EXTENSION_SLICES, []);
  return render(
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
          <Route
            path="settings"
            element={
              <CoreSettingsView
                settingsSections={wiring.settingsSections}
                accountSettingsSections={wiring.accountSettingsSections}
              />
            }
          />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('工单 #430：ext-desktop 三维防伪擦除闭环、历史设备自擦与双轨签名热更新', () => {
  beforeEach(() => {
    resetStores();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('未登录冷启动命中 FORCE 策略弹出不可跳过强更阻断覆层，无公钥开源包自动降级浏览器安全下载', async () => {
    mockWindows('main');
    const openUrlSpy = vi.fn();

    const forcePolicy: DesktopUpdatePolicySnapshot = {
      channel: 'stable',
      currentVersion: '0.1.0',
      target: 'linux',
      arch: 'x86_64',
      updateType: 'FORCE',
      forceUpdate: true,
      latestVersion: '0.3.0',
      minSupportedVersion: '0.2.0',
      releaseNotes: '包含重要安全补丁，请立即升级。',
      downloadUrl: 'https://downloads.example.com/desktop-app_0.3.0_amd64.deb',
      capability: {
        mode: 'browser_download_fallback',
        hasValidPubkey: false,
        bundleKind: 'deb',
        fallbackReason: '当前 Linux .deb 安装包不支持静默就地替换，已自动切换为安全浏览器下载。',
      },
      checkedAt: 1_700_000_100,
    };

    const extSnap: ExtDesktopRuntimeSnapshot = {
      channel: 'stable',
      capability: forcePolicy.capability,
      updatePolicy: null,
      lastSecurityNotice: null,
      pendingWipeAckCount: 0,
    };

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot' || cmd === 'auth_bootstrap_session') {
        return makeShellSnapshot({ authStatus: 'unauthenticated', currentUser: null });
      }
      if (cmd === 'profile_list') return SAMPLE_REGISTRY;
      if (cmd === 'ext_hub_get_snapshot') return { badges: {}, trayFeeds: {}, updatedAt: 0 };
      if (cmd === 'gateway_request') {
        const req = args as { path: string };
        if (req.path === '/admin/auth/login-config') {
          return {
            tenantEnabled: false,
            captchaEnabled: false,
            enabledGrantTypes: ['password'],
            loginExtensions: [],
          };
        }
      }
      if (cmd === 'ext_desktop_get_snapshot') return extSnap;
      if (cmd === 'ext_desktop_check_update_policy') return forcePolicy;
      if (cmd === 'ext_desktop_install_update') {
        return {
          mode: 'browser_download_fallback',
          installed: false,
          restartRequired: false,
          installedVersion: '0.3.0',
          fallbackDownloadUrl: forcePolicy.downloadUrl,
          message: '已切换安全浏览器下载',
        };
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

    renderMainShell('/main/home', []);

    await waitFor(() => {
      expect(screen.getByTestId('ext-desktop-force-update-overlay')).toBeInTheDocument();
    });
    expect(screen.getByTestId('ext-desktop-force-update-overlay')).toHaveTextContent('v0.3.0');
    expect(screen.getByTestId('ext-desktop-updater-fallback-hint')).toHaveTextContent('.deb');

    const actionBtn = screen.getByTestId('ext-desktop-force-update-action');
    expect(actionBtn).toHaveTextContent('在浏览器中安全下载安装包');
    fireEvent.click(actionBtn);

    await waitFor(() => {
      expect(openUrlSpy).toHaveBeenCalledTimes(1);
    });
    expect(JSON.stringify(openUrlSpy.mock.calls[0]?.[0] ?? {})).toContain(
      'https://downloads.example.com/desktop-app_0.3.0_amd64.deb',
    );
  });

  it('登录后自动心跳并展示顶栏 OPTIONAL 更新微标，有有效 Ed25519 公钥时执行原生验签安装并提示重启', async () => {
    mockWindows('main');
    const heartbeatSpy = vi.fn();
    const installSpy = vi.fn();
    const relaunchSpy = vi.fn();

    const optionalPolicy: DesktopUpdatePolicySnapshot = {
      channel: 'stable',
      currentVersion: '0.1.0',
      target: 'windows',
      arch: 'x86_64',
      updateType: 'OPTIONAL',
      forceUpdate: false,
      latestVersion: '0.2.0',
      minSupportedVersion: '0.1.0',
      releaseNotes: '新增桌面扩展切片体验优化。',
      downloadUrl: 'https://downloads.example.com/desktop-app_0.2.0_x64-setup.exe',
      capability: {
        mode: 'native_signed_updater',
        hasValidPubkey: true,
        bundleKind: 'nsis',
        fallbackReason: null,
      },
      checkedAt: 1_700_000_200,
    };

    mockIPC((cmd) => {
      if (cmd === 'shell_get_snapshot') return makeShellSnapshot();
      if (cmd === 'profile_list') return SAMPLE_REGISTRY;
      if (cmd === 'ext_hub_get_snapshot') return { badges: {}, trayFeeds: {}, updatedAt: 0 };
      if (cmd === 'bookmarks_list') return [];
      if (cmd === 'clipboard_list') return { items: [], totalCount: 0, paused: false };
      if (cmd === 'ext_desktop_get_snapshot') {
        return {
          channel: 'stable',
          capability: optionalPolicy.capability,
          updatePolicy: optionalPolicy,
          lastSecurityNotice: null,
          pendingWipeAckCount: 0,
        };
      }
      if (cmd === 'ext_desktop_check_update_policy') return optionalPolicy;
      if (cmd === 'ext_desktop_heartbeat') {
        heartbeatSpy();
        return {
          status: 'ACTIVE',
          deviceRecordId: 9001,
          secretRotated: true,
          securityNotice: null,
          updatePolicy: optionalPolicy,
        };
      }
      if (cmd === 'ext_desktop_install_update') {
        installSpy();
        return {
          mode: 'native_signed_updater',
          installed: true,
          restartRequired: true,
          installedVersion: '0.2.0',
          fallbackDownloadUrl: null,
          message: '更新已通过 Ed25519 验签安装完成',
        };
      }
      if (cmd === 'ext_desktop_relaunch_app') {
        relaunchSpy();
        return null;
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderMainShell('/main/home', ['desktop']);

    await waitFor(() => {
      expect(heartbeatSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('ext-desktop-update-pill')).toHaveTextContent('v0.2.0');
    });

    fireEvent.click(screen.getByTestId('ext-desktop-update-pill'));
    expect(screen.getByTestId('ext-desktop-optional-update-modal')).toBeInTheDocument();

    const installBtn = screen.getByTestId('ext-desktop-optional-update-action');
    expect(installBtn).toHaveTextContent('立即验签更新');
    fireEvent.click(installBtn);

    await waitFor(() => {
      expect(installSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: '立即重启生效' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '立即重启生效' }));
    await waitFor(() => {
      expect(relaunchSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('收到 129011 已擦除安全通知时弹出告知并在登录页高亮「重置本机终端指纹」逃生按钮', async () => {
    mockWindows('main');
    const clearNoticeSpy = vi.fn();
    const resetIdSpy = vi.fn();

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot' || cmd === 'auth_bootstrap_session') {
        return makeShellSnapshot({ authStatus: 'unauthenticated', currentUser: null });
      }
      if (cmd === 'profile_list') return SAMPLE_REGISTRY;
      if (cmd === 'ext_hub_get_snapshot') return { badges: {}, trayFeeds: {}, updatedAt: 0 };
      if (cmd === 'gateway_request') {
        const req = args as { path: string };
        if (req.path === '/admin/auth/login-config') {
          return {
            tenantEnabled: false,
            captchaEnabled: false,
            enabledGrantTypes: ['password'],
            loginExtensions: [],
          };
        }
      }
      if (cmd === 'ext_desktop_get_snapshot') {
        return {
          channel: 'stable',
          capability: {
            mode: 'browser_download_fallback',
            hasValidPubkey: false,
            bundleKind: 'nsis',
          },
          updatePolicy: null,
          lastSecurityNotice: {
            kind: 'already_wiped',
            code: 129011,
            profileId: 'prod',
            message: '当前桌面终端已完成擦除，请重置本机终端指纹或联系管理员恢复信任。',
            reason: '笔记本电脑遗失自擦',
            vaultShredded: false,
            wipeAckSent: false,
            occurredAt: 1_700_000_300,
          },
          pendingWipeAckCount: 0,
        };
      }
      if (cmd === 'ext_desktop_check_update_policy') {
        return {
          channel: 'stable',
          currentVersion: '0.1.0',
          target: 'windows',
          arch: 'x86_64',
          updateType: 'UP_TO_DATE',
          forceUpdate: false,
          capability: {
            mode: 'browser_download_fallback',
            hasValidPubkey: false,
            bundleKind: 'nsis',
          },
          checkedAt: 1_700_000_301,
        };
      }
      if (cmd === 'ext_desktop_clear_security_notice') {
        clearNoticeSpy();
        return null;
      }
      if (cmd === 'device_reset_id') {
        resetIdSpy();
        return makeShellSnapshot({
          authStatus: 'unauthenticated',
          currentUser: null,
          deviceId: 'dt-win-fedcba9876543210fedcba9876543210',
        });
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderMainShell('/main/home', ['desktop']);

    await waitFor(() => {
      expect(screen.getByTestId('ext-desktop-security-notice-modal')).toBeInTheDocument();
      expect(screen.getByTestId('ext-desktop-security-notice-reason')).toHaveTextContent(
        '笔记本电脑遗失自擦',
      );
    });

    fireEvent.click(screen.getByTestId('ext-desktop-security-notice-confirm'));
    await waitFor(() => {
      expect(clearNoticeSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('login-device-reset-escape')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('login-reset-device-id-btn'));
    await waitFor(() => {
      expect(resetIdSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('login-device-reset-escape')).not.toBeInTheDocument();
    });
  });

  it('设置页「账号与设备」展示员工全部历史桌面终端：禁用当前本机防误擦，并对遗失设备发起自助远程擦除', async () => {
    mockWindows('main');
    const wipeSpy = vi.fn();
    const myDevices: DesktopDeviceVO[] = [
      {
        id: '9101',
        deviceId: 'dt-win-0123456789abcdef0123456789abcdef',
        deviceName: 'OFFICE-WIN-CURRENT',
        osType: 'WINDOWS',
        osVersion: '11.0',
        arch: 'x86_64',
        appVersion: '0.1.0',
        channel: 'stable',
        trustStatus: 'ACTIVE',
        lastIp: '10.0.1.8',
        lastHeartbeatTime: '2026-12-30 16:00:00',
        currentDevice: true,
      },
      {
        id: '9102',
        deviceId: 'dt-mac-abcdef0123456789abcdef0123456789',
        deviceName: 'LOST-MACBOOK-PRO',
        osType: 'MACOS',
        osVersion: '15.2',
        arch: 'aarch64',
        appVersion: '0.1.0',
        channel: 'stable',
        trustStatus: 'ACTIVE',
        lastIp: '10.0.2.15',
        lastHeartbeatTime: '2026-12-28 09:30:00',
        currentDevice: false,
      },
    ];

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeShellSnapshot();
      if (cmd === 'profile_list') return SAMPLE_REGISTRY;
      if (cmd === 'ext_hub_get_snapshot') return { badges: {}, trayFeeds: {}, updatedAt: 0 };
      if (cmd === 'ext_desktop_get_snapshot') {
        return {
          channel: 'stable',
          capability: {
            mode: 'browser_download_fallback',
            hasValidPubkey: false,
            bundleKind: 'nsis',
          },
          updatePolicy: null,
          lastSecurityNotice: null,
          pendingWipeAckCount: 0,
        };
      }
      if (cmd === 'ext_desktop_check_update_policy') {
        return {
          channel: 'stable',
          currentVersion: '0.1.0',
          target: 'windows',
          arch: 'x86_64',
          updateType: 'UP_TO_DATE',
          forceUpdate: false,
          capability: {
            mode: 'browser_download_fallback',
            hasValidPubkey: false,
            bundleKind: 'nsis',
          },
          checkedAt: 1_700_000_400,
        };
      }
      if (cmd === 'ext_desktop_heartbeat') {
        return {
          status: 'ACTIVE',
          deviceRecordId: 9101,
          secretRotated: false,
          securityNotice: null,
          updatePolicy: null,
        };
      }
      if (cmd === 'gateway_request') {
        const req = args as { method: string; path: string; body?: { reason?: string } };
        if (req.path === '/admin/auth/profile') {
          return {
            ...SAMPLE_USER,
            deptName: '平台研发部',
            postNames: ['高级工程师'],
          };
        }
        if (req.path === '/admin/auth/profile/sessions') return [];
        if (req.path === '/admin/ext/desktop/devices/my') return myDevices;
        if (req.path === '/admin/ext/desktop/devices/my/9102/wipe' && req.method === 'POST') {
          wipeSpy(req.body);
          return { ...myDevices[1], trustStatus: 'WIPE_PENDING' };
        }
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderMainShell('/main/settings?tab=account', ['desktop']);

    await waitFor(() => {
      expect(screen.getByTestId('ext-desktop-my-devices-section')).toBeInTheDocument();
      expect(screen.getByTestId('desktop-device-row-9101')).toBeInTheDocument();
      expect(screen.getByTestId('desktop-device-row-9102')).toBeInTheDocument();
    });

    // 当前本机按钮严格禁用不可误擦
    expect(screen.getByTestId('desktop-device-current-badge-9101')).toHaveTextContent('当前本机');
    expect(screen.getByTestId('desktop-device-wipe-btn-9101')).toBeDisabled();

    // 遗失设备允许发起自助远程擦除
    const lostWipeBtn = screen.getByTestId('desktop-device-wipe-btn-9102');
    expect(lostWipeBtn).toBeEnabled();
    fireEvent.click(lostWipeBtn);

    expect(screen.getByTestId('ext-desktop-wipe-confirm-box')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ext-desktop-confirm-wipe-btn'));

    await waitFor(() => {
      expect(wipeSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('desktop-device-row-9102')).toHaveTextContent('待擦除');
      expect(screen.getByTestId('desktop-device-wipe-btn-9102')).toBeDisabled();
    });
  });

  it('纯浏览器 28003 预览态经同源 /public 与 /admin 代理正常查询更新策略与本人设备台账', async () => {
    clearMocks();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/public/ext/desktop/updates/stable/') && url.endsWith('/policy')) {
        return new Response(
          JSON.stringify({
            code: 200,
            msg: 'ok',
            data: {
              updateType: 'OPTIONAL',
              forceUpdate: false,
              latestVersion: '0.2.1',
              downloadUrl: 'https://downloads.example.com/desktop-0.2.1.exe',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/admin/ext/desktop/devices/my') {
        return new Response(
          JSON.stringify({
            code: 200,
            msg: 'ok',
            data: [
              {
                id: '9201',
                deviceId: 'dt-web-preview-01',
                deviceName: 'Browser Preview',
                osType: 'WINDOWS',
                trustStatus: 'ACTIVE',
                currentDevice: true,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ code: 404, msg: 'not found' }), { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const policy = await checkExtDesktopUpdatePolicy('stable');
    expect(policy.updateType).toBe('OPTIONAL');
    expect(policy.latestVersion).toBe('0.2.1');
    expect(policy.capability.mode).toBe('browser_download_fallback');

    const devices = await listMyDesktopDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0]?.deviceName).toBe('Browser Preview');
  });
});
