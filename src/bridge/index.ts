/**
 * 桌面原生能力唯一桥接出口（`src/bridge`）。
 * 业务层与核心视图统一由此导入，严禁绕过本层直接调用底层 Tauri API。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export {
  clearClipboardHistory,
  deleteClipboardItem,
  listClipboardHistory,
  readClipboardImageDataUrl,
  setClipboardPaused,
  toggleClipboardPin,
  writeClipboardItemToSystem,
} from './clipboard';
export { SOLID_EVENTS, listenTauriEvent, useTauriEvent, type SolidEventName } from './events';
export {
  bootstrapDesktopSession,
  clipboardWriteSensitive,
  deleteConnectionProfile,
  fetchCaptcha,
  fetchLoginConfig,
  gatewayRequest,
  hydrateAdminProfile,
  initMfaSetup,
  listConnectionProfiles,
  logoutDesktopSession,
  probeConnectionProfile,
  resetDesktopDeviceId,
  saveConnectionProfile,
  saveRecoveryCodesTxt,
  sendOtpCode,
  submitDesktopLogin,
  switchConnectionProfile,
} from './gateway';
export {
  NativeCapabilityUnavailableError,
  browserProxyFetch,
  detectFallbackPlatform,
  getRuntimeMode,
  isTauriRuntime,
  type HostPlatform,
  type RuntimeMode,
} from './runtime';
export {
  configurePinLock,
  disablePinLock,
  exportDiagnosticsZip,
  fetchPersonalProfile,
  forgotPinReset,
  kickoutPersonalSession,
  listPersonalSessions,
  lockScreenNow,
  queryAutostartEnabled,
  setCloseBehaviorPreference,
  setIdleLockMinutesPreference,
  toggleAutostartEnabled,
  unlockWithPin,
  updateAccountPassword,
} from './security';
export {
  closeCurrentWindow,
  getShellSnapshot,
  isCurrentWindowMaximized,
  minimizeCurrentWindow,
  openSafeExternalUrl,
  setLocalePreference,
  setThemePreference,
  showMainWindow,
  toggleMaximizeCurrentWindow,
} from './shell';
export {
  DesktopApiException,
  isInsecureLanHttpUrl,
  normalizeDesktopApiError,
  type AdminLoginRequest,
  type AdminProfileVO,
  type ApiErrorKind,
  type AuthStatus,
  type CaptchaVO,
  type ClipboardItemKind,
  type ClipboardItemVO,
  type ClipboardListResponse,
  type ClipboardQueryInput,
  type CloseBehavior,
  type ConnectionProfile,
  type DesktopApiError,
  type DiagnosticsExportResult,
  type IdleLockMinutes,
  type KeyringMode,
  type LoginConfigVO,
  type LoginExtensionVO,
  type LoginLockDetailVO,
  type MfaSetupInitVO,
  type OnlineSessionVO,
  type OtpCooldownDetailVO,
  type PersonalProfileVO,
  type PinUnlockResponse,
  type ProfileRegistryData,
  type SanitizedLoginResult,
  type SaveConnectionProfileInput,
  type SendOtpRequest,
  type SendOtpVO,
  type ShellSnapshot,
} from './types';
