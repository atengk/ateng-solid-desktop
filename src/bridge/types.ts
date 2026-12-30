import type { LocaleMode } from '@/core/i18n/messages';
import type { ThemeMode } from '@/core/theme/theme';
import type { HostPlatform } from './runtime';

/**
 * 桌面桥接层与后端 `/admin/**` 1:1 强类型契约定义。
 * 严格遵循 `contracts.md`（雪花主键 string、空集合非 null、结构化错误明细）与凭据零入 WebView 原则。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export type KeyringMode = 'os_native' | 'memory_fallback' | 'dev_memory';

export type AuthStatus = 'unconfigured' | 'unauthenticated' | 'authenticated' | 'offline';

export type CloseBehavior = 'minimize_to_tray' | 'quit';

export type IdleLockMinutes = 0 | 5 | 15 | 30;

export type ApiErrorKind = 'Network' | 'Http' | 'Business' | 'Unauthorized' | 'Cancelled';

export interface DesktopApiError {
  kind: ApiErrorKind;
  code?: number;
  msg: string;
  traceId?: string;
  httpStatus?: number;
  details?: unknown;
}

/** 业务层可捕获的结构化桌面 API 异常 */
export class DesktopApiException extends Error {
  readonly kind: ApiErrorKind;
  readonly code?: number;
  readonly msg: string;
  readonly traceId?: string;
  readonly httpStatus?: number;
  readonly details?: unknown;

  constructor(payload: DesktopApiError) {
    super(payload.msg);
    this.name = 'DesktopApiException';
    this.kind = payload.kind;
    this.code = payload.code;
    this.msg = payload.msg;
    this.traceId = payload.traceId;
    this.httpStatus = payload.httpStatus;
    this.details = payload.details;
  }
}

/** 对应后端 `LoginLockDetailVO`（错误码 101004） */
export interface LoginLockDetailVO {
  lockType: 'IP' | 'ACCOUNT' | string;
  remainSeconds: number;
}

/** 对应后端 `OtpCooldownDetailVO`（错误码 112005） */
export interface OtpCooldownDetailVO {
  retryAfterSeconds: number;
}

/** 对应后端 `AdminProfileVO`（`GET /admin/auth/info`） */
export interface AdminProfileVO {
  userId: string;
  tenantId: string;
  tenantName: string;
  username: string;
  nickname: string;
  avatar?: string | null;
  roles: string[];
  permissions: string[];
  enabledExtensions: string[];
  tenantEnabled: boolean;
  passwordNeedsChange: boolean;
  loginIp?: string | null;
  loginDate?: string | null;
  createTime?: string | null;
  cachedAt?: number;
}

/** 对应后端 `PersonalProfileVO`（`GET /admin/auth/profile`） */
export interface PersonalProfileVO {
  userId: string;
  tenantId: string;
  tenantName: string;
  username: string;
  nickname: string;
  email?: string | null;
  phone?: string | null;
  gender?: string | null;
  avatar?: string | null;
  deptName?: string | null;
  postNames: string[];
  roles: string[];
  loginIp?: string | null;
  loginDate?: string | null;
  createTime?: string | null;
  passwordNeedsChange: boolean;
}

/** 对应后端 `OnlineSessionVO`（`GET /admin/auth/profile/sessions`） */
export interface OnlineSessionVO {
  sessionId: string;
  tokenMask: string;
  currentSession: boolean;
  userId: string;
  username: string;
  nickname?: string | null;
  tenantId: string;
  loginDevice: 'WEB' | 'DESKTOP' | string;
  deviceId?: string | null;
  clientIp?: string | null;
  loginTime?: string | null;
  tokenTimeout: number;
}

/** 离线 PIN 解锁结果 */
export interface PinUnlockResponse {
  unlocked: boolean;
  attemptsRemaining: number;
  wipedSession: boolean;
  snapshot: ShellSnapshot;
}

/** 脱敏诊断排障包导出结果 */
export interface DiagnosticsExportResult {
  filePath: string;
  includedLogFiles: number;
  archiveBytes: number;
}

/** 纯本地剪贴板历史条目类型 */
export type ClipboardItemKind = 'text' | 'code' | 'image';

/** 对应 Rust `ClipboardItemVO`（纯本地隔离库条目，严禁上云） */
export interface ClipboardItemVO {
  id: string;
  kind: ClipboardItemKind;
  contentHash: string;
  title: string;
  textContent?: string | null;
  blobPath?: string | null;
  imageWidth?: number | null;
  imageHeight?: number | null;
  byteSize: number;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
}

/** 剪贴板历史查询入参 */
export interface ClipboardQueryInput {
  keyword?: string;
  kind?: ClipboardItemKind;
  pinnedOnly?: boolean;
  limit?: number;
}

/** 剪贴板历史列表查询结果 */
export interface ClipboardListResponse {
  items: ClipboardItemVO[];
  totalCount: number;
  paused: boolean;
}

/** 截屏结构化错误类型 */
export type CaptureErrorKind =
  | 'permission_denied'
  | 'wayland_restricted'
  | 'capture_failed'
  | 'session_not_found'
  | 'invalid_path';

/** 对应 Rust `CaptureError` */
export interface CaptureErrorPayload {
  kind: CaptureErrorKind;
  code: string;
  message: string;
  canOpenSystemSettings: boolean;
}

/** 对应 Rust `CapturedMonitorGeometry` */
export interface CapturedMonitorGeometry {
  monitorId: number;
  monitorName: string;
  x: number;
  y: number;
  logicalWidth: number;
  logicalHeight: number;
  physicalWidth: number;
  physicalHeight: number;
  scaleFactor: number;
}

/** 对应 Rust `CaptureSessionMeta`（严禁携带图像字节，帧经二进制直传） */
export interface CaptureSessionMeta {
  captureId: string;
  monitor: CapturedMonitorGeometry;
  byteSize: number;
  createdAt: number;
}

/** 3 组纯内核全局快捷键动作标识 */
export type ShortcutAction = 'spotlight' | 'capture' | 'clipboard';

/** 全局快捷键当前系统注册态 */
export type ShortcutStatus = 'registered' | 'conflict' | 'unsupported';

/** 对应 Rust `ShortcutBindingVO` */
export interface ShortcutBindingVO {
  action: ShortcutAction;
  label: string;
  accelerator: string;
  defaultAccelerator: string;
  status: ShortcutStatus;
  statusMessage?: string | null;
}

/** 对应 Rust `ExtensionTrayFeedItem`（跨窗口托盘轻量动态摘要） */
export interface ExtensionTrayFeedItem {
  id: string;
  extensionId: string;
  title: string;
  subtitle?: string | null;
  badge?: string | null;
  bizUrl?: string | null;
  timestamp?: number | null;
}

/** 对应 Rust `ExtensionHubSnapshot`（Rust `ExtensionRuntimeHub` 跨窗口广播快照） */
export interface ExtensionHubSnapshot {
  badges: Record<string, number>;
  trayFeeds: Record<string, ExtensionTrayFeedItem[]>;
  updatedAt: number;
}

/** 跨窗口滑出主窗右侧统一「传输与任务抽屉」事件载荷 */
export interface DrawerOpenPayload {
  tabId?: string | null;
  focusId?: string | null;
}

/** 对应 Rust `WebBookmark` */
export interface WebBookmark {
  id: string;
  title: string;
  path: string;
  description: string;
  builtin: boolean;
}

/** 新增或编辑自定义 Web 书签入参 */
export interface SaveWebBookmarkInput {
  id?: string | null;
  title: string;
  path: string;
  description?: string | null;
}

/** 单套多环境连接配置 */
export interface ConnectionProfile {
  id: string;
  name: string;
  apiBaseUrl: string;
  webAdminUrl?: string | null;
  defaultTenantCode?: string | null;
  allowInsecureHttp: boolean;
  lastLoginSummary?: AdminProfileVO | null;
}

export interface SaveConnectionProfileInput {
  id?: string | null;
  name: string;
  apiBaseUrl: string;
  webAdminUrl?: string | null;
  defaultTenantCode?: string | null;
  allowInsecureHttp: boolean;
}

export interface ProfileRegistryData {
  activeProfileId: string | null;
  profiles: ConnectionProfile[];
}

/** Rust 单一状态真源暴露给所有前端窗口的快照（严禁包含明文令牌） */
export interface ShellSnapshot {
  themeMode: ThemeMode;
  localeMode: LocaleMode;
  closeBehavior?: CloseBehavior;
  platform: HostPlatform;
  arch?: string;
  appVersion: string;
  urlScheme: string;
  deviceId?: string;
  keyringMode?: KeyringMode;
  keyringDegradedReason?: string | null;
  activeProfileId?: string | null;
  authStatus?: AuthStatus;
  currentUser?: AdminProfileVO | null;
  pinEnabled?: boolean;
  pinLocked?: boolean;
  idleLockMinutes?: IdleLockMinutes;
  clipboardPaused?: boolean;
  isDebugBuild?: boolean;
}

/** 对应后端 `LoginConfigVO`（`GET /admin/auth/login-config`） */
export interface LoginExtensionVO {
  id: string;
  metadata: Record<string, unknown>;
}

export interface LoginConfigVO {
  tenantEnabled: boolean;
  captchaEnabled: boolean;
  enabledGrantTypes: string[];
  loginExtensions: LoginExtensionVO[];
}

/** 对应后端 `CaptchaVO`（`GET /admin/auth/captcha`） */
export interface CaptchaVO {
  enabled: boolean;
  tenantEnabled: boolean;
  captchaKey: string;
  imageBase64: string;
  expireSeconds: number;
}

/** 对应后端 `SendOtpRequest`（`POST /admin/ext/auth-otp/send`） */
export interface SendOtpRequest {
  channel: 'sms' | 'email';
  target: string;
  tenantCode?: string;
  captchaKey?: string;
  captchaCode?: string;
}

/** 对应后端 `SendOtpVO` */
export interface SendOtpVO {
  maskedTarget: string;
  expireSeconds: number;
  resendCooldownSeconds: number;
}

/** 对应后端 `AdminLoginRequest`（`POST /admin/auth/login`） */
export interface AdminLoginRequest {
  tenantCode?: string;
  username?: string;
  password?: string;
  captchaKey?: string;
  captchaCode?: string;
  grantType?: 'password' | 'sms' | 'email' | 'mfa';
  extras?: Record<string, string>;
}

/** Rust 网关截留 `tokenValue` 后返回给前端的安全登录结果（不含令牌字段） */
export interface SanitizedLoginResult {
  authenticated: boolean;
  expireIn: number;
  tenantId?: string | null;
  tenantName?: string | null;
  mfaRequired: boolean;
  mfaSetupRequired: boolean;
  mfaChallengeToken?: string | null;
  mfaMethods: string[];
  mfaChallengeExpireSeconds?: number | null;
  mfaRecoveryCodes?: string[] | null;
}

/** 对应后端 `MfaSetupInitVO`（`POST /admin/ext/auth-mfa/setup/init`） */
export interface MfaSetupInitVO {
  secret: string;
  otpauthUri: string;
  issuer: string;
  account: string;
  digits: number;
  period: number;
  expireSeconds: number;
}

/** 将未知 Tauri / 网络错误统一规整为 `DesktopApiException` */
export function normalizeDesktopApiError(error: unknown): DesktopApiException {
  if (error instanceof DesktopApiException) {
    return error;
  }
  if (typeof error === 'object' && error !== null && 'kind' in error && 'msg' in error) {
    const candidate = error as DesktopApiError;
    return new DesktopApiException(candidate);
  }
  if (typeof error === 'string') {
    return new DesktopApiException({ kind: 'Business', msg: error });
  }
  if (error instanceof Error) {
    return new DesktopApiException({ kind: 'Network', msg: error.message });
  }
  return new DesktopApiException({ kind: 'Network', msg: '未知请求错误，请稍后重试' });
}

/** 判断连接配置是否指向非回环明文 HTTP 地址（需展示警示徽章） */
export function isInsecureLanHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]';
  } catch {
    return false;
  }
}
