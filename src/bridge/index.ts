/**
 * 桌面原生能力唯一桥接出口（`src/bridge`）。
 * 业务层与核心视图统一由此导入，严禁绕过本层直接调用底层 Tauri API。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export { SOLID_EVENTS, listenTauriEvent, useTauriEvent, type SolidEventName } from './events';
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
  closeCurrentWindow,
  getShellSnapshot,
  isCurrentWindowMaximized,
  minimizeCurrentWindow,
  openSafeExternalUrl,
  setLocalePreference,
  setThemePreference,
  showMainWindow,
  toggleMaximizeCurrentWindow,
  type ShellSnapshot,
} from './shell';
