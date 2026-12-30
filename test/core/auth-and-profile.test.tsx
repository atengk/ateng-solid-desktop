import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveActiveExtensions } from '@/app/extension-wiring';
import {
  fetchLoginConfig,
  getRuntimeMode,
  hydrateAdminProfile,
  submitDesktopLogin,
  type AdminProfileVO,
  type ProfileRegistryData,
  type ShellSnapshot,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { MainWindowShell } from '@/core/shell/MainWindowShell';
import { useShellStore } from '@/core/state/shell-store';
import { CoreHomeView } from '@/core/views/CoreHomeView';

/**
 * 工单 #423 最高接缝离线测试：
 * 覆盖多环境连接配置探活与内网 HTTP 警示、账密+验证码+101004 倒计时、
 * ext-auth-otp 短信发码与 112005 冷却、ext-auth-mfa 强制首绑离线 SVG 二维码与 8 组恢复码敏感复制、
 * 断网冷启动离线受控工作态及纯浏览器 28003 Vite 代理降级分支。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const SAMPLE_TENANT_USER: AdminProfileVO = {
  userId: '2001001',
  tenantId: '88001',
  tenantName: '华东研发中心',
  username: 'zhangsan',
  nickname: '张三',
  roles: ['employee'],
  permissions: [],
  enabledExtensions: [],
  tenantEnabled: true,
  passwordNeedsChange: false,
};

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
    isDebugBuild: true,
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

function renderShell() {
  const wiring = resolveActiveExtensions([]);
  return render(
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
}

describe('连接配置探活、内网 HTTP 警示与多态登录（#423）', () => {
  beforeEach(() => {
    resetShellStore();
    // happy-dom 中 HTMLDialogElement.showModal/close 轻量补齐
    if (typeof HTMLDialogElement !== 'undefined' && !HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '');
      };
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open');
      };
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('登录页按 login-config 动态装配多租户/验证码与 OTP 标签，拦截 101004 倒计时且无伪 SSO 按钮', async () => {
    mockWindows('main');
    const registry: ProfileRegistryData = {
      activeProfileId: 'lan-http',
      profiles: [
        {
          id: 'lan-http',
          name: '内网测试环境',
          apiBaseUrl: 'http://10.10.0.8:28100',
          webAdminUrl: 'http://10.10.0.8:28000',
          defaultTenantCode: '10086',
          allowInsecureHttp: true,
        },
      ],
    };
    const baseSnapshot: ShellSnapshot = {
      themeMode: 'light',
      localeMode: 'zh-CN',
      platform: 'windows',
      appVersion: '0.1.0',
      urlScheme: BRAND_CONFIG.urlScheme,
      deviceId: 'dt-win-0123456789abcdef0123456789abcdef',
      keyringMode: 'os_native',
      activeProfileId: 'lan-http',
      authStatus: 'unauthenticated',
      currentUser: null,
      isDebugBuild: false,
    };

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot' || cmd === 'auth_bootstrap_session') {
        return baseSnapshot;
      }
      if (cmd === 'profile_list') {
        return registry;
      }
      if (cmd === 'gateway_request') {
        const req = args as { path: string };
        if (req.path === '/admin/auth/login-config') {
          return {
            tenantEnabled: true,
            captchaEnabled: true,
            enabledGrantTypes: ['password', 'sms', 'email'],
            loginExtensions: [],
          };
        }
        if (req.path === '/admin/auth/captcha') {
          return {
            enabled: true,
            tenantEnabled: true,
            captchaKey: 'cap-1',
            imageBase64: 'data:image/png;base64,iVBORw0KGgo=',
            expireSeconds: 120,
          };
        }
      }
      if (cmd === 'auth_login') {
        throw {
          kind: 'Business',
          code: 101004,
          msg: '账号登录失败次数过多已锁定',
          details: { lockType: 'ACCOUNT', remainSeconds: 45 },
        };
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderShell();

    await waitFor(() => {
      expect(screen.getByTestId('titlebar-insecure-http-badge')).toBeInTheDocument();
    });
    expect(screen.getByLabelText('企业租户编码')).toBeInTheDocument();
    expect(screen.getByLabelText('图形验证码')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '短信验证码' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '邮箱验证码' })).toBeInTheDocument();
    // 绝不渲染伪 SSO / 社交登录按钮
    expect(screen.queryByText(/SSO|微信登录|企微|钉钉/i)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('登录账号'), { target: { value: 'zhangsan' } });
    fireEvent.change(screen.getByLabelText('登录密码'), { target: { value: 'wrong-pass' } });
    fireEvent.change(screen.getByLabelText('图形验证码'), { target: { value: 'ABCD' } });
    fireEvent.click(screen.getByRole('button', { name: '登录桌面工作台' }));

    await waitFor(() => {
      expect(screen.getByTestId('login-lock-countdown')).toHaveTextContent('45s');
    });
  });

  it('ext-auth-otp 短信登录正确处理 112005 冷却倒计时并水合非默认租户归属徽章', async () => {
    mockWindows('main');
    const registry: ProfileRegistryData = {
      activeProfileId: 'prod',
      profiles: [
        {
          id: 'prod',
          name: '生产环境',
          apiBaseUrl: 'https://api.example.com',
          allowInsecureHttp: false,
        },
      ],
    };
    const baseSnapshot: ShellSnapshot = {
      themeMode: 'light',
      localeMode: 'zh-CN',
      platform: 'windows',
      appVersion: '0.1.0',
      urlScheme: BRAND_CONFIG.urlScheme,
      deviceId: 'dt-win-0123456789abcdef0123456789abcdef',
      keyringMode: 'os_native',
      activeProfileId: 'prod',
      authStatus: 'unauthenticated',
      currentUser: null,
    };

    let sendAttempts = 0;
    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot' || cmd === 'auth_bootstrap_session') return baseSnapshot;
      if (cmd === 'profile_list') return registry;
      if (cmd === 'gateway_request') {
        const req = args as { path: string };
        if (req.path === '/admin/auth/login-config') {
          return {
            tenantEnabled: false,
            captchaEnabled: false,
            enabledGrantTypes: ['password', 'sms'],
            loginExtensions: [],
          };
        }
        if (req.path === '/admin/ext/auth-otp/send') {
          sendAttempts += 1;
          if (sendAttempts === 1) {
            throw {
              kind: 'Business',
              code: 112005,
              msg: '发送过于频繁，请稍后重试',
              details: { retryAfterSeconds: 30 },
            };
          }
          return {
            maskedTarget: '138****8000',
            expireSeconds: 300,
            resendCooldownSeconds: 60,
          };
        }
      }
      if (cmd === 'auth_login') {
        const req = args as { payload: { grantType: string; extras: Record<string, string> } };
        expect(req.payload.grantType).toBe('sms');
        expect(req.payload.extras).toEqual({ target: '13800138000', code: '654321' });
        return {
          authenticated: true,
          expireIn: 604800,
          tenantId: '88001',
          tenantName: '华东研发中心',
          mfaRequired: false,
          mfaSetupRequired: false,
          mfaMethods: [],
        };
      }
      if (cmd === 'auth_hydrate_info') return SAMPLE_TENANT_USER;
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderShell();

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '短信验证码' })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('tab', { name: '短信验证码' }));

    fireEvent.change(screen.getByLabelText('手机号码'), { target: { value: '13800138000' } });
    fireEvent.click(screen.getByRole('button', { name: '发送验证码' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /30s 后重发/ })).toBeDisabled();
    });

    fireEvent.change(screen.getByLabelText('一次性验证码'), { target: { value: '654321' } });
    fireEvent.click(screen.getByRole('button', { name: '登录桌面工作台' }));

    await waitFor(() => {
      expect(screen.getByTestId('owner-tenant-badge')).toHaveTextContent('华东研发中心');
    });
  });

  it('MFA 强制首绑离线渲染 SVG 二维码，完成后展示 8 组恢复码并调用 clipboard_write_sensitive', async () => {
    mockWindows('main');
    const sensitiveCopySpy = vi.fn();
    const recoveryCodes = [
      'AAAA-1111',
      'BBBB-2222',
      'CCCC-3333',
      'DDDD-4444',
      'EEEE-5555',
      'FFFF-6666',
      'GGGG-7777',
      'HHHH-8888',
    ];

    const baseSnapshot: ShellSnapshot = {
      themeMode: 'light',
      localeMode: 'zh-CN',
      platform: 'windows',
      appVersion: '0.1.0',
      urlScheme: BRAND_CONFIG.urlScheme,
      deviceId: 'dt-win-0123456789abcdef0123456789abcdef',
      keyringMode: 'os_native',
      activeProfileId: 'prod',
      authStatus: 'unauthenticated',
      currentUser: null,
    };

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot' || cmd === 'auth_bootstrap_session') return baseSnapshot;
      if (cmd === 'profile_list') {
        return {
          activeProfileId: 'prod',
          profiles: [
            {
              id: 'prod',
              name: '生产环境',
              apiBaseUrl: 'https://api.example.com',
              allowInsecureHttp: false,
            },
          ],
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
        if (req.path === '/admin/ext/auth-mfa/setup/init') {
          return {
            secret: 'JBSWY3DPEHPK3PXP',
            otpauthUri: 'otpauth://totp/ExampleIssuer:zhangsan?secret=JBSWY3DPEHPK3PXP&issuer=ExampleIssuer',
            issuer: 'ExampleIssuer',
            account: 'zhangsan',
            digits: 6,
            period: 30,
            expireSeconds: 300,
          };
        }
      }
      if (cmd === 'auth_login') {
        const req = args as { payload: { grantType?: string } };
        if (req.payload.grantType === 'mfa') {
          return {
            authenticated: true,
            expireIn: 604800,
            tenantId: '88001',
            tenantName: '华东研发中心',
            mfaRequired: false,
            mfaSetupRequired: false,
            mfaMethods: [],
            mfaRecoveryCodes: recoveryCodes,
          };
        }
        return {
          authenticated: false,
          expireIn: 0,
          mfaRequired: true,
          mfaSetupRequired: true,
          mfaChallengeToken: 'mfa-setup-ticket-1',
          mfaMethods: ['totp'],
        };
      }
      if (cmd === 'auth_hydrate_info') return SAMPLE_TENANT_USER;
      if (cmd === 'clipboard_write_sensitive') {
        sensitiveCopySpy(args);
        return null;
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderShell();

    await waitFor(() => {
      expect(screen.getByLabelText('登录账号')).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText('登录账号'), { target: { value: 'zhangsan' } });
    fireEvent.change(screen.getByLabelText('登录密码'), { target: { value: 'secret123' } });
    fireEvent.click(screen.getByRole('button', { name: '登录桌面工作台' }));

    await waitFor(() => {
      expect(screen.getByTestId('mfa-offline-qr')).toBeInTheDocument();
    });
    expect(screen.getByTestId('mfa-setup-secret')).toHaveTextContent('JBSWY3DPEHPK3PXP');

    fireEvent.change(screen.getByLabelText('认证器动态码 / 恢复码'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByRole('button', { name: '验证并进入工作台' }));

    await waitFor(() => {
      expect(screen.getByTestId('mfa-recovery-modal')).toBeInTheDocument();
    });
    expect(screen.getByTestId('mfa-recovery-list')).toHaveTextContent('AAAA-1111');

    fireEvent.click(screen.getByRole('button', { name: '安全复制（不写入剪贴板历史）' }));
    await waitFor(() => {
      expect(sensitiveCopySpy).toHaveBeenCalledWith({ text: recoveryCodes.join('\n') });
    });

    const proceedBtn = screen.getByRole('button', { name: '确认并进入工作台' });
    expect(proceedBtn).toBeDisabled();
    fireEvent.click(screen.getByLabelText('我已通过另存或安全渠道妥善保管上述 8 组恢复码'));
    expect(proceedBtn).toBeEnabled();
    fireEvent.click(proceedBtn);
  });

  it('断网冷启进入离线受控工作态并展示横幅，触发 online 事件后自动静默复核恢复在线', async () => {
    mockWindows('main');
    let bootstrapCount = 0;

    mockIPC((cmd) => {
      if (cmd === 'shell_get_snapshot') {
        return {
          themeMode: 'light',
          localeMode: 'zh-CN',
          platform: 'windows',
          appVersion: '0.1.0',
          urlScheme: BRAND_CONFIG.urlScheme,
          deviceId: 'dt-win-0123456789abcdef0123456789abcdef',
          keyringMode: 'memory_fallback',
          keyringDegradedReason: '未检测到系统密钥环服务，已 Fail-Closed 降级进程内存态。',
          activeProfileId: 'prod',
          authStatus: 'unauthenticated',
          currentUser: null,
        };
      }
      if (cmd === 'auth_bootstrap_session') {
        bootstrapCount += 1;
        return {
          themeMode: 'light',
          localeMode: 'zh-CN',
          platform: 'windows',
          appVersion: '0.1.0',
          urlScheme: BRAND_CONFIG.urlScheme,
          deviceId: 'dt-win-0123456789abcdef0123456789abcdef',
          keyringMode: 'memory_fallback',
          keyringDegradedReason: '未检测到系统密钥环服务，已 Fail-Closed 降级进程内存态。',
          activeProfileId: 'prod',
          authStatus: bootstrapCount === 1 ? 'offline' : 'authenticated',
          currentUser: SAMPLE_TENANT_USER,
        };
      }
      if (cmd === 'profile_list') {
        return {
          activeProfileId: 'prod',
          profiles: [
            {
              id: 'prod',
              name: '生产环境',
              apiBaseUrl: 'https://api.example.com',
              allowInsecureHttp: false,
              lastLoginSummary: SAMPLE_TENANT_USER,
            },
          ],
        };
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderShell();

    await waitFor(() => {
      expect(screen.getByTestId('offline-mode-banner')).toBeInTheDocument();
    });
    expect(screen.getByTestId('keyring-degraded-banner')).toBeInTheDocument();
    expect(screen.getByText('今日聚焦')).toBeInTheDocument();

    window.dispatchEvent(new Event('online'));
    await waitFor(() => {
      expect(screen.queryByTestId('offline-mode-banner')).not.toBeInTheDocument();
    });
    expect(bootstrapCount).toBe(2);
  });

  it('纯浏览器 28003 预览降级分支经同源 /admin 代理完成探活、登录与信息水合', async () => {
    clearMocks();
    expect(getRuntimeMode()).toBe('browser');

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/admin/auth/login-config') {
        return new Response(
          JSON.stringify({
            code: 200,
            msg: 'ok',
            data: {
              tenantEnabled: false,
              captchaEnabled: false,
              enabledGrantTypes: ['password'],
              loginExtensions: [],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/admin/auth/login') {
        return new Response(
          JSON.stringify({
            code: 200,
            msg: 'ok',
            data: {
              tokenName: 'satoken-admin',
              tokenValue: 'browser-dev-tok',
              expireIn: 604800,
              tenantId: '0',
              tenantName: '默认租户',
              mfaRequired: false,
              mfaSetupRequired: false,
              mfaMethods: [],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/admin/auth/info') {
        return new Response(
          JSON.stringify({
            code: 200,
            msg: 'ok',
            data: SAMPLE_TENANT_USER,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ code: 404, msg: 'not found' }), { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    const cfg = await fetchLoginConfig();
    expect(cfg.enabledGrantTypes).toEqual(['password']);

    const loginRes = await submitDesktopLogin({
      grantType: 'password',
      username: 'zhangsan',
      password: 'pw',
    });
    expect(loginRes.authenticated).toBe(true);
    expect('tokenValue' in loginRes).toBe(false);

    const info = await hydrateAdminProfile();
    expect(info.username).toBe('zhangsan');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
