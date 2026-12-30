import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resolveActiveExtensions,
  type DesktopExtensionSlice,
} from '@/app/extension-wiring';
import type {
  AdminProfileVO,
  OnlineSessionVO,
  PersonalProfileVO,
  ProfileRegistryData,
  ShellSnapshot,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { MainWindowShell } from '@/core/shell/MainWindowShell';
import { useShellStore } from '@/core/state/shell-store';
import { CoreHomeView } from '@/core/views/CoreHomeView';
import { CoreSettingsView } from '@/core/views/CoreSettingsView';

/**
 * 工单 #424 最高接缝离线测试：
 * 覆盖设置中心左右分栏与扩展设置槽位、常规偏好（关闭行为/闲置自动锁屏）、
 * 个人账号摘要/`passwordNeedsChange` 提示/自助改密自动清态退登/本人在线终端精准下线（阻止自踢与 101007 兜底）、
 * 本机 6 位离线快捷 PIN（开启、快捷键 `Ctrl+Shift+L` 锁屏、错码剩余次数、5 次错码退登、忘记 PIN 逃生与 Linux 无密钥环禁能）
 * 以及一键导出脱敏诊断排障包（`.zip`）全流程。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const BASE_USER: AdminProfileVO = {
  userId: '3001001',
  tenantId: '0',
  tenantName: '默认租户',
  username: 'alice',
  nickname: '林微',
  roles: ['employee', 'ops'],
  permissions: [],
  enabledExtensions: [],
  tenantEnabled: false,
  passwordNeedsChange: true,
};

const BASE_PERSONAL_PROFILE: PersonalProfileVO = {
  userId: '3001001',
  tenantId: '0',
  tenantName: '默认租户',
  username: 'alice',
  nickname: '林微',
  email: 'alice@example.com',
  phone: '13800138000',
  deptName: '平台研发部',
  postNames: ['高级工程师'],
  roles: ['employee', 'ops'],
  passwordNeedsChange: true,
};

const BASE_SESSIONS: OnlineSessionVO[] = [
  {
    sessionId: 'sess-desktop-current',
    tokenMask: 'satoken-****desk',
    currentSession: true,
    userId: '3001001',
    username: 'alice',
    nickname: '林微',
    tenantId: '0',
    loginDevice: 'DESKTOP',
    deviceId: 'dt-win-0123456789abcdef0123456789abcdef',
    clientIp: '127.0.0.1',
    loginTime: '2026-12-30 09:00:00',
    tokenTimeout: 604800,
  },
  {
    sessionId: 'sess-web-other',
    tokenMask: 'satoken-****web1',
    currentSession: false,
    userId: '3001001',
    username: 'alice',
    nickname: '林微',
    tenantId: '0',
    loginDevice: 'WEB',
    deviceId: null,
    clientIp: '10.20.30.40',
    loginTime: '2026-12-30 08:30:00',
    tokenTimeout: 7200,
  },
];

const BASE_REGISTRY: ProfileRegistryData = {
  activeProfileId: 'prod',
  profiles: [
    {
      id: 'prod',
      name: '生产环境',
      apiBaseUrl: 'https://api.example.com',
      webAdminUrl: 'https://admin.example.com',
      allowInsecureHttp: false,
      lastLoginSummary: BASE_USER,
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
    currentUser: BASE_USER,
    pinEnabled: false,
    pinLocked: false,
    idleLockMinutes: 15,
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

function renderSettingsShell(
  initialPath = '/main/settings',
  extraSlices: readonly DesktopExtensionSlice[] = [],
  enabledExtensions: readonly string[] = [],
) {
  const wiring = resolveActiveExtensions(enabledExtensions, extraSlices);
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
            element={<CoreSettingsView settingsSections={wiring.settingsSections} />}
          />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('工单 #424：设置中心、个人账号与在线终端自管、6 位离线 PIN 与脱敏诊断包', () => {
  beforeEach(() => {
    resetShellStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('设置中心渲染左右分栏与扩展设置槽位，并持久化主窗关闭行为偏好', async () => {
    mockWindows('main');
    const setCloseBehaviorSpy = vi.fn();
    let currentSnapshot = makeSnapshot();

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return currentSnapshot;
      if (cmd === 'profile_list') return BASE_REGISTRY;
      if (cmd === 'plugin:autostart|is_enabled') return false;
      if (cmd === 'shell_set_close_behavior') {
        const req = args as { closeBehavior: 'minimize_to_tray' | 'quit' };
        setCloseBehaviorSpy(req.closeBehavior);
        currentSnapshot = makeSnapshot({ closeBehavior: req.closeBehavior });
        return currentSnapshot;
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    const extSlices: DesktopExtensionSlice[] = [
      {
        id: 'notice',
        settingsSections: [
          {
            id: 'notice-prefs',
            extensionId: 'notice',
            title: '站内信推送策略',
            order: 10,
            component: () => <div data-testid="ext-settings-body">消息扩展专属配置区</div>,
          },
        ],
      },
    ];

    renderSettingsShell('/main/settings', extSlices, ['notice']);

    await waitFor(() => {
      expect(screen.getByTestId('settings-tab-general')).toBeInTheDocument();
    });
    expect(screen.getByTestId('settings-tab-ext-notice-prefs')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '直接退出' }));
    await waitFor(() => {
      expect(setCloseBehaviorSpy).toHaveBeenCalledWith('quit');
    });

    fireEvent.click(screen.getByTestId('settings-tab-ext-notice-prefs'));
    expect(screen.getByTestId('ext-settings-body')).toHaveTextContent('消息扩展专属配置区');
  });

  it('账号与设备分栏展示个人摘要、passwordNeedsChange 警示、在线终端精准下线（禁踢当前端）及改密退登', async () => {
    mockWindows('main');
    const kickoutSpy = vi.fn();
    const updatePwdSpy = vi.fn();
    let currentSnapshot = makeSnapshot();

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return currentSnapshot;
      if (cmd === 'profile_list') return BASE_REGISTRY;
      if (cmd === 'gateway_request') {
        const req = args as { method: string; path: string };
        if (req.method === 'GET' && req.path === '/admin/auth/profile') {
          return BASE_PERSONAL_PROFILE;
        }
        if (req.method === 'GET' && req.path === '/admin/auth/profile/sessions') {
          return BASE_SESSIONS;
        }
        if (
          req.method === 'DELETE' &&
          req.path === '/admin/auth/profile/sessions/sess-web-other'
        ) {
          kickoutSpy(req.path);
          return null;
        }
        if (req.path === '/admin/auth/login-config') {
          return {
            tenantEnabled: false,
            captchaEnabled: false,
            enabledGrantTypes: ['password'],
            loginExtensions: [],
          };
        }
      }
      if (cmd === 'auth_update_password') {
        updatePwdSpy(args);
        currentSnapshot = makeSnapshot({
          authStatus: 'unauthenticated',
          currentUser: null,
          pinEnabled: false,
          pinLocked: false,
        });
        return currentSnapshot;
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderSettingsShell('/main/settings?tab=account');

    await waitFor(() => {
      expect(screen.getByTestId('password-needs-change-banner')).toBeInTheDocument();
    });
    expect(screen.getByTestId('titlebar-password-warning')).toBeInTheDocument();
    expect(screen.getByText('平台研发部')).toBeInTheDocument();
    expect(screen.getByText('高级工程师')).toBeInTheDocument();

    // 在线终端列表渲染 WEB 与 DESKTOP，当前设备按钮禁用，其他设备可精准下线
    await waitFor(() => {
      expect(screen.getByTestId('session-row-sess-desktop-current')).toBeInTheDocument();
      expect(screen.getByTestId('session-row-sess-web-other')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: '本机在线' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '下线设备' }));
    await waitFor(() => {
      expect(kickoutSpy).toHaveBeenCalledWith('/admin/auth/profile/sessions/sess-web-other');
      expect(screen.queryByTestId('session-row-sess-web-other')).not.toBeInTheDocument();
    });

    // 自助改密成功后自动清理本机会话并退回登录视图
    fireEvent.change(screen.getByLabelText('当前密码'), { target: { value: 'OldPass123!' } });
    fireEvent.change(screen.getByLabelText('新密码（不少于 8 位）'), {
      target: { value: 'NewStrongPass9!' },
    });
    fireEvent.change(screen.getByLabelText('确认新密码'), {
      target: { value: 'NewStrongPass9!' },
    });
    fireEvent.click(screen.getByRole('button', { name: '确认修改密码' }));

    await waitFor(() => {
      expect(updatePwdSpy).toHaveBeenCalledWith({
        oldPassword: 'OldPass123!',
        newPassword: 'NewStrongPass9!',
      });
      expect(screen.getByLabelText('登录账号')).toBeInTheDocument();
    });
  });

  it('启用 6 位离线 PIN、Ctrl+Shift+L 锁屏、错码反馈及第 5 次错码自动清空令牌退回登录页', async () => {
    mockWindows('main');
    let snapshot = makeSnapshot({ currentUser: { ...BASE_USER, passwordNeedsChange: false } });
    let wrongCount = 0;

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return snapshot;
      if (cmd === 'profile_list') return BASE_REGISTRY;
      if (cmd === 'pin_configure') {
        const req = args as { currentPin: string | null; newPin: string };
        expect(req.currentPin).toBeNull();
        expect(req.newPin).toBe('246810');
        snapshot = makeSnapshot({
          currentUser: { ...BASE_USER, passwordNeedsChange: false },
          pinEnabled: true,
          pinLocked: false,
        });
        return snapshot;
      }
      if (cmd === 'pin_lock_now') {
        snapshot = { ...snapshot, pinLocked: true };
        return snapshot;
      }
      if (cmd === 'pin_unlock') {
        const req = args as { pin: string };
        if (req.pin === '246810') {
          snapshot = { ...snapshot, pinLocked: false };
          return {
            unlocked: true,
            attemptsRemaining: 5,
            wipedSession: false,
            snapshot,
          };
        }
        wrongCount += 1;
        if (wrongCount >= 2) {
          // 模拟第 5 次错码触发清令牌与 PIN 退登
          snapshot = makeSnapshot({
            authStatus: 'unauthenticated',
            currentUser: null,
            pinEnabled: false,
            pinLocked: false,
          });
          return {
            unlocked: false,
            attemptsRemaining: 0,
            wipedSession: true,
            snapshot,
          };
        }
        return {
          unlocked: false,
          attemptsRemaining: 4,
          wipedSession: false,
          snapshot,
        };
      }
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
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderSettingsShell('/main/settings?tab=security');

    await waitFor(() => {
      expect(screen.getByTestId('pin-status-badge')).toHaveTextContent('默认关闭');
    });

    fireEvent.change(screen.getByLabelText('设置 6 位数字 PIN'), { target: { value: '246810' } });
    fireEvent.change(screen.getByLabelText('确认 6 位数字 PIN'), { target: { value: '246810' } });
    fireEvent.click(screen.getByRole('button', { name: '启用 6 位 PIN 锁屏' }));

    await waitFor(() => {
      expect(screen.getByTestId('pin-status-badge')).toHaveTextContent('已启用');
      expect(screen.getByTestId('titlebar-lock-btn')).toBeInTheDocument();
    });

    // 通过窗口快捷键 Ctrl+Shift+L 触发锁屏遮蔽覆层
    fireEvent.keyDown(window, { key: 'L', ctrlKey: true, shiftKey: true });
    await waitFor(() => {
      expect(screen.getByTestId('pin-lock-overlay')).toBeInTheDocument();
    });

    // 首次输错提示剩余尝试次数
    fireEvent.change(screen.getByLabelText('6 位解锁 PIN'), { target: { value: '111111' } });
    fireEvent.click(screen.getByRole('button', { name: '解锁工作台' }));
    await waitFor(() => {
      expect(screen.getByTestId('pin-unlock-error')).toHaveTextContent('剩余 4 次');
    });

    // 触发连错 5 次清令牌退登，返回登录视图
    fireEvent.change(screen.getByLabelText('6 位解锁 PIN'), { target: { value: '999999' } });
    fireEvent.click(screen.getByRole('button', { name: '解锁工作台' }));
    await waitFor(() => {
      expect(screen.queryByTestId('pin-lock-overlay')).not.toBeInTheDocument();
      expect(screen.getByLabelText('登录账号')).toBeInTheDocument();
    });
  });

  it('Linux 无密钥环 memory_fallback 态置灰持久 PIN 开关，且支持忘记 PIN 逃生与脱敏诊断包导出', async () => {
    mockWindows('main');
    const forgotSpy = vi.fn();
    const diagSpy = vi.fn();

    let snapshot = makeSnapshot({
      platform: 'linux',
      arch: 'x86_64',
      keyringMode: 'memory_fallback',
      keyringDegradedReason: '未检测到 Secret Service，已禁用持久化 PIN 锁屏。',
      pinEnabled: false,
      pinLocked: false,
    });

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return snapshot;
      if (cmd === 'profile_list') return BASE_REGISTRY;
      if (cmd === 'plugin:dialog|save') {
        return '/tmp/desktop-diag-20261230-151500.zip';
      }
      if (cmd === 'diagnostics_export_zip') {
        diagSpy(args);
        return {
          filePath: '/tmp/desktop-diag-20261230-151500.zip',
          includedLogFiles: 2,
          archiveBytes: 4096,
        };
      }
      if (cmd === 'pin_forgot_reset') {
        forgotSpy();
        snapshot = makeSnapshot({
          authStatus: 'unauthenticated',
          currentUser: null,
          pinEnabled: false,
          pinLocked: false,
        });
        return snapshot;
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderSettingsShell('/main/settings?tab=security');

    await waitFor(() => {
      expect(screen.getByTestId('pin-memory-fallback-notice')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: '启用 6 位 PIN 锁屏' })).toBeDisabled();

    // 切换至「诊断与关于」分栏并一键导出脱敏诊断包
    fireEvent.click(screen.getByTestId('settings-tab-diagnostics'));
    await waitFor(() => {
      expect(screen.getByText('linux / x86_64')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '一键导出脱敏诊断包' }));
    await waitFor(() => {
      expect(diagSpy).toHaveBeenCalledWith({
        filePath: '/tmp/desktop-diag-20261230-151500.zip',
      });
      expect(screen.getByTestId('diagnostics-export-result')).toHaveTextContent('日志 2 份');
    });

    // 验证锁屏覆层的「忘记 PIN？重新登录并重置」逃生按钮直接调起 pin_forgot_reset
    useShellStore.setState({ pinEnabled: true, pinLocked: true });
    await waitFor(() => {
      expect(screen.getByTestId('pin-forgot-reset-btn')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('pin-forgot-reset-btn'));
    await waitFor(() => {
      expect(forgotSpy).toHaveBeenCalledTimes(1);
    });
  });
});
