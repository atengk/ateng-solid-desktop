import { invoke } from '@tauri-apps/api/core';
import { save as saveDialog } from '@tauri-apps/plugin-dialog';
import { BRAND_CONFIG } from '@/core/config/brand';
import { browserProxyFetch, detectFallbackPlatform, isTauriRuntime } from './runtime';
import { getShellSnapshot } from './shell';
import {
  DesktopApiException,
  normalizeDesktopApiError,
  type AdminLoginRequest,
  type AdminProfileVO,
  type CaptchaVO,
  type ConnectionProfile,
  type LoginConfigVO,
  type MfaSetupInitVO,
  type ProfileRegistryData,
  type SanitizedLoginResult,
  type SaveConnectionProfileInput,
  type SendOtpRequest,
  type SendOtpVO,
  type ShellSnapshot,
} from './types';

/**
 * 桌面统一网络网关、多环境连接配置、多态登录与敏感剪贴板/另存桥接层。
 *
 * 运行态双轨路由：
 * - Tauri 原生壳：所有请求经 Rust `GatewayRuntime` 校验站内相对路径并由 Rust Keyring 自动注入
 *   `satoken-admin`，前端 JS 内存与 IPC 响应全程零接触原始令牌；
 * - 纯浏览器 28003 预览态：经 Vite 同源 `/admin` 代理直连本地联调后端，不抛未捕获原生异常。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const BROWSER_PROFILES_KEY = `${BRAND_CONFIG.storagePrefix}:profiles`;
const BROWSER_DEVICE_ID_KEY = `${BRAND_CONFIG.storagePrefix}:device-id`;
const BROWSER_SESSION_PREFIX = `${BRAND_CONFIG.storagePrefix}:preview-session:`;

function getOrCreateBrowserDeviceId(): string {
  try {
    const existing = localStorage.getItem(BROWSER_DEVICE_ID_KEY);
    if (existing && /^[a-zA-Z0-9._:-]{8,64}$/.test(existing)) {
      return existing;
    }
    const randomHex = Array.from(crypto.getRandomValues(new Uint8Array(16)))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const created = `dt-web-${randomHex}`;
    localStorage.setItem(BROWSER_DEVICE_ID_KEY, created);
    return created;
  } catch {
    return 'dt-web-00000000000000000000000000000001';
  }
}

function readBrowserProfiles(): ProfileRegistryData {
  try {
    const raw = localStorage.getItem(BROWSER_PROFILES_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ProfileRegistryData;
      if (Array.isArray(parsed.profiles)) {
        return parsed;
      }
    }
  } catch {
    // 忽略损坏缓存
  }

  const defaultProfile: ConnectionProfile = {
    id: 'browser-proxy',
    name: '浏览器开发代理 (Vite /admin)',
    apiBaseUrl: BRAND_CONFIG.defaultApiBaseUrl || 'http://127.0.0.1:28100',
    webAdminUrl: BRAND_CONFIG.defaultWebAdminUrl || 'http://localhost:28000',
    defaultTenantCode: null,
    allowInsecureHttp: true,
    lastLoginSummary: null,
  };
  const seeded: ProfileRegistryData = {
    activeProfileId: defaultProfile.id,
    profiles: [defaultProfile],
  };
  writeBrowserProfiles(seeded);
  return seeded;
}

function writeBrowserProfiles(data: ProfileRegistryData): void {
  try {
    localStorage.setItem(BROWSER_PROFILES_KEY, JSON.stringify(data));
  } catch {
    // 忽略受限存储
  }
}

function getBrowserPreviewToken(profileId: string): string | null {
  try {
    return sessionStorage.getItem(`${BROWSER_SESSION_PREFIX}${profileId}`);
  } catch {
    return null;
  }
}

function setBrowserPreviewToken(profileId: string, token: string | null): void {
  try {
    const key = `${BROWSER_SESSION_PREFIX}${profileId}`;
    if (token) {
      sessionStorage.setItem(key, token);
    } else {
      sessionStorage.removeItem(key);
    }
  } catch {
    // 忽略受限存储
  }
}

async function executeBrowserProxyJson<T>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH',
  path: string,
  options?: {
    body?: unknown;
    anonymous?: boolean;
    tenantHeader?: string;
    profileId?: string;
  },
): Promise<T> {
  const reg = readBrowserProfiles();
  const profileId = options?.profileId ?? reg.activeProfileId ?? 'browser-proxy';
  const headers: Record<string, string> = {
    'X-Client-Device': 'DESKTOP',
    'X-Device-Id': getOrCreateBrowserDeviceId(),
    'X-App-Platform': 'WINDOWS',
    'X-App-Version': '0.1.0',
    'Accept-Language': document.documentElement.lang || 'zh-CN',
  };
  if (options?.tenantHeader) {
    headers['X-Tenant-Id'] = options.tenantHeader;
  }
  if (!options?.anonymous) {
    const token = getBrowserPreviewToken(profileId);
    if (token) {
      headers['satoken-admin'] = token;
    }
  }
  if (options?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  let response: Response;
  try {
    response = await browserProxyFetch(path, {
      method,
      headers,
      body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch (err) {
    throw new DesktopApiException({
      kind: 'Network',
      msg: err instanceof Error ? `无法连接到本地代理后端: ${err.message}` : '网络请求失败',
    });
  }

  let parsed: Record<string, unknown> | null;
  try {
    parsed = (await response.json()) as Record<string, unknown>;
  } catch {
    parsed = null;
  }

  if (response.status === 401 || parsed?.code === 401) {
    if (!options?.anonymous) {
      setBrowserPreviewToken(profileId, null);
    }
    throw new DesktopApiException({
      kind: 'Unauthorized',
      code: 401,
      msg: typeof parsed?.msg === 'string' ? parsed.msg : '登录会话已失效，请重新登录',
      traceId: typeof parsed?.traceId === 'string' ? parsed.traceId : undefined,
      httpStatus: response.status,
      details: parsed?.data,
    });
  }

  if (!parsed) {
    throw new DesktopApiException({
      kind: 'Http',
      msg: `服务端返回非 JSON 响应 (HTTP ${response.status})`,
      httpStatus: response.status,
    });
  }

  if (typeof parsed.code === 'number') {
    if (parsed.code === 200) {
      return (parsed.data ?? null) as T;
    }
    throw new DesktopApiException({
      kind: 'Business',
      code: parsed.code,
      msg: typeof parsed.msg === 'string' ? parsed.msg : '请求处理失败',
      traceId: typeof parsed.traceId === 'string' ? parsed.traceId : undefined,
      httpStatus: response.status,
      details: parsed.data,
    });
  }

  return parsed as unknown as T;
}

/** 列出全部连接配置 */
export async function listConnectionProfiles(): Promise<ProfileRegistryData> {
  if (!isTauriRuntime()) {
    return readBrowserProfiles();
  }
  return invoke<ProfileRegistryData>('profile_list');
}

/** 新增或编辑连接配置 */
export async function saveConnectionProfile(
  input: SaveConnectionProfileInput,
): Promise<ProfileRegistryData> {
  if (!isTauriRuntime()) {
    const reg = readBrowserProfiles();
    const normalizedUrl = input.apiBaseUrl.trim().replace(/\/+$/, '');
    if (!normalizedUrl) {
      throw new DesktopApiException({ kind: 'Business', code: 400, msg: '后端服务地址不能为空' });
    }
    const existing = input.id ? reg.profiles.find((p) => p.id === input.id) : undefined;
    if (existing) {
      existing.name = input.name.trim();
      existing.apiBaseUrl = normalizedUrl;
      existing.webAdminUrl = input.webAdminUrl?.trim() || null;
      existing.defaultTenantCode = input.defaultTenantCode?.trim() || null;
      existing.allowInsecureHttp = input.allowInsecureHttp;
    } else {
      const created: ConnectionProfile = {
        id: `prof-${Date.now().toString(36)}`,
        name: input.name.trim(),
        apiBaseUrl: normalizedUrl,
        webAdminUrl: input.webAdminUrl?.trim() || null,
        defaultTenantCode: input.defaultTenantCode?.trim() || null,
        allowInsecureHttp: input.allowInsecureHttp,
        lastLoginSummary: null,
      };
      reg.profiles.push(created);
      if (!reg.activeProfileId) {
        reg.activeProfileId = created.id;
      }
    }
    writeBrowserProfiles(reg);
    return reg;
  }
  try {
    return await invoke<ProfileRegistryData>('profile_save', { input });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 删除指定连接配置 */
export async function deleteConnectionProfile(profileId: string): Promise<ProfileRegistryData> {
  if (!isTauriRuntime()) {
    const reg = readBrowserProfiles();
    reg.profiles = reg.profiles.filter((p) => p.id !== profileId);
    if (reg.activeProfileId === profileId) {
      reg.activeProfileId = reg.profiles[0]?.id ?? null;
    }
    setBrowserPreviewToken(profileId, null);
    writeBrowserProfiles(reg);
    return reg;
  }
  try {
    return await invoke<ProfileRegistryData>('profile_delete', { profileId });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 探活指定后端基址的登录前置能力 */
export async function probeConnectionProfile(
  apiBaseUrl: string,
  allowInsecureHttp: boolean,
): Promise<LoginConfigVO> {
  if (!isTauriRuntime()) {
    return executeBrowserProxyJson<LoginConfigVO>('GET', '/admin/auth/login-config', {
      anonymous: true,
    });
  }
  try {
    return await invoke<LoginConfigVO>('profile_probe', {
      apiBaseUrl,
      allowInsecureHttp,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 一键切换当前激活连接配置并恢复对应环境会话与隔离库 */
export async function switchConnectionProfile(profileId: string): Promise<ShellSnapshot> {
  if (!isTauriRuntime()) {
    const reg = readBrowserProfiles();
    reg.activeProfileId = profileId;
    writeBrowserProfiles(reg);
    return bootstrapDesktopSession();
  }
  try {
    return await invoke<ShellSnapshot>('profile_switch', { profileId });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 通用受控站内相对路径请求代理（`/admin/**` 与 `/public/**`） */
export async function gatewayRequest<T>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH',
  path: string,
  options?: {
    body?: unknown;
    anonymous?: boolean;
    tenantHeader?: string;
  },
): Promise<T> {
  if (!isTauriRuntime()) {
    return executeBrowserProxyJson<T>(method, path, options);
  }
  try {
    return await invoke<T>('gateway_request', {
      method,
      path,
      body: options?.body ?? null,
      anonymous: options?.anonymous ?? false,
      tenantHeader: options?.tenantHeader ?? null,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 拉取当前激活环境的 `GET /admin/auth/login-config` */
export async function fetchLoginConfig(): Promise<LoginConfigVO> {
  return gatewayRequest<LoginConfigVO>('GET', '/admin/auth/login-config', { anonymous: true });
}

/** 拉取图形验证码 `GET /admin/auth/captcha` */
export async function fetchCaptcha(): Promise<CaptchaVO> {
  return gatewayRequest<CaptchaVO>('GET', '/admin/auth/captcha', { anonymous: true });
}

/** 发送短信或邮箱一次性验证码 `POST /admin/ext/auth-otp/send` */
export async function sendOtpCode(payload: SendOtpRequest): Promise<SendOtpVO> {
  return gatewayRequest<SendOtpVO>('POST', '/admin/ext/auth-otp/send', {
    body: payload,
    anonymous: true,
  });
}

/** 初始化 MFA 强制首绑二维码与密钥 `POST /admin/ext/auth-mfa/setup/init` */
export async function initMfaSetup(challengeToken: string): Promise<MfaSetupInitVO> {
  return gatewayRequest<MfaSetupInitVO>('POST', '/admin/ext/auth-mfa/setup/init', {
    body: { challengeToken },
    anonymous: true,
  });
}

/** 执行多态登录（Tauri 原生态由 Rust 直接截留 `satoken-admin`，绝不返回给前端） */
export async function submitDesktopLogin(
  payload: AdminLoginRequest,
  tenantHeader?: string,
): Promise<SanitizedLoginResult> {
  if (!isTauriRuntime()) {
    const reg = readBrowserProfiles();
    const profileId = reg.activeProfileId ?? 'browser-proxy';
    const raw = await executeBrowserProxyJson<
      SanitizedLoginResult & { tokenValue?: string | null }
    >('POST', '/admin/auth/login', {
      body: payload,
      anonymous: true,
      tenantHeader,
      profileId,
    });
    const authenticated = Boolean(!raw.mfaRequired && !raw.mfaSetupRequired && raw.tokenValue);
    if (authenticated && raw.tokenValue) {
      setBrowserPreviewToken(profileId, raw.tokenValue);
    }
    return {
      authenticated,
      expireIn: raw.expireIn ?? 0,
      tenantId: raw.tenantId ?? null,
      tenantName: raw.tenantName ?? null,
      mfaRequired: Boolean(raw.mfaRequired),
      mfaSetupRequired: Boolean(raw.mfaSetupRequired),
      mfaChallengeToken: raw.mfaChallengeToken ?? null,
      mfaMethods: Array.isArray(raw.mfaMethods) ? raw.mfaMethods : [],
      mfaChallengeExpireSeconds: raw.mfaChallengeExpireSeconds ?? null,
      mfaRecoveryCodes: raw.mfaRecoveryCodes ?? null,
    };
  }

  try {
    return await invoke<SanitizedLoginResult>('auth_login', {
      payload,
      tenantHeader: tenantHeader ?? null,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 拉取 `GET /admin/auth/info` 水合用户身份并打开当前账号物理隔离库 */
export async function hydrateAdminProfile(): Promise<AdminProfileVO> {
  if (!isTauriRuntime()) {
    const reg = readBrowserProfiles();
    const active = reg.profiles.find((p) => p.id === reg.activeProfileId);
    const info = await executeBrowserProxyJson<AdminProfileVO>('GET', '/admin/auth/info');
    if (active) {
      active.lastLoginSummary = { ...info, cachedAt: Math.floor(Date.now() / 1000) };
      writeBrowserProfiles(reg);
    }
    return info;
  }
  try {
    return await invoke<AdminProfileVO>('auth_hydrate_info');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 启动或断网重连引导：自动核验会话，网络不可达且存在本地令牌与缓存快照时进入离线受控工作态 */
export async function bootstrapDesktopSession(): Promise<ShellSnapshot> {
  if (!isTauriRuntime()) {
    const shellBase = await getShellSnapshot();
    const reg = readBrowserProfiles();
    const active = reg.profiles.find((p) => p.id === reg.activeProfileId) ?? null;
    const baseSnapshot: ShellSnapshot = {
      ...shellBase,
      platform: shellBase.platform ?? detectFallbackPlatform(),
      appVersion: shellBase.appVersion ?? '0.1.0',
      urlScheme: shellBase.urlScheme ?? BRAND_CONFIG.urlScheme,
      deviceId: getOrCreateBrowserDeviceId(),
      keyringMode: 'memory_fallback',
      keyringDegradedReason: null,
      activeProfileId: active?.id ?? null,
      authStatus: active ? 'unauthenticated' : 'unconfigured',
      currentUser: null,
      isDebugBuild: import.meta.env.DEV,
    };
    if (!active) {
      return baseSnapshot;
    }
    const token = getBrowserPreviewToken(active.id);
    if (!token) {
      return baseSnapshot;
    }
    try {
      const info = await hydrateAdminProfile();
      return { ...baseSnapshot, authStatus: 'authenticated', currentUser: info };
    } catch (err) {
      const apiErr = normalizeDesktopApiError(err);
      if (apiErr.kind === 'Network' && active.lastLoginSummary) {
        return {
          ...baseSnapshot,
          authStatus: 'offline',
          currentUser: active.lastLoginSummary,
        };
      }
      return baseSnapshot;
    }
  }

  try {
    return await invoke<ShellSnapshot>('auth_bootstrap_session');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 主动注销当前桌面长会话并清理本机令牌、关闭隔离库 */
export async function logoutDesktopSession(): Promise<ShellSnapshot> {
  if (!isTauriRuntime()) {
    const reg = readBrowserProfiles();
    const active = reg.profiles.find((p) => p.id === reg.activeProfileId);
    if (active) {
      try {
        await executeBrowserProxyJson('POST', '/admin/auth/logout');
      } catch {
        // 离线或已过期时仍继续清理本地状态
      }
      setBrowserPreviewToken(active.id, null);
      active.lastLoginSummary = null;
      writeBrowserProfiles(reg);
    }
    return bootstrapDesktopSession();
  }
  try {
    return await invoke<ShellSnapshot>('auth_logout');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 手动重置本机持久终端指纹 `X-Device-Id`（`129011` 逃生按钮） */
export async function resetDesktopDeviceId(): Promise<ShellSnapshot> {
  if (!isTauriRuntime()) {
    try {
      localStorage.removeItem(BROWSER_DEVICE_ID_KEY);
    } catch {
      // ignore
    }
    return bootstrapDesktopSession();
  }
  try {
    return await invoke<ShellSnapshot>('device_reset_id');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 敏感内容写入系统剪贴板并登记一次性 SHA-256 豁免（专供 MFA 恢复码复制） */
export async function clipboardWriteSensitive(text: string): Promise<void> {
  if (!isTauriRuntime()) {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    }
    return;
  }
  try {
    await invoke('clipboard_write_sensitive', { text });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 经系统原生保存弹窗将 8 组 MFA 紧急恢复码另存为 `.txt` */
export async function saveRecoveryCodesTxt(codes: readonly string[]): Promise<boolean> {
  if (!isTauriRuntime()) {
    const body = [
      `${BRAND_CONFIG.appTitle} — MFA 一次性紧急恢复码`,
      '请妥善离线保管，每组恢复码仅可使用一次。',
      '========================================',
      ...codes.map((code, idx) => `${String(idx + 1).padStart(2, '0')}. ${code}`),
      '',
    ].join('\n');
    const blob = new Blob([body], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${BRAND_CONFIG.storagePrefix}-mfa-recovery-codes.txt`;
    link.click();
    URL.revokeObjectURL(url);
    return true;
  }

  const targetPath = await saveDialog({
    title: '保存 MFA 紧急恢复码',
    defaultPath: `${BRAND_CONFIG.storagePrefix}-mfa-recovery-codes.txt`,
    filters: [{ name: '纯文本文件', extensions: ['txt'] }],
  });
  if (!targetPath) {
    return false;
  }
  try {
    await invoke('auth_save_recovery_codes_txt', {
      filePath: targetPath,
      codes: [...codes],
    });
    return true;
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}
