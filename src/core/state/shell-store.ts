import { create } from 'zustand';
import {
  bootstrapDesktopSession,
  configurePinLock,
  deleteConnectionProfile,
  detectFallbackPlatform,
  disablePinLock,
  forgotPinReset,
  getExtensionHubSnapshot,
  getRuntimeMode,
  getShellSnapshot,
  hydrateAdminProfile,
  isCurrentWindowMaximized,
  listConnectionProfiles,
  lockScreenNow,
  logoutDesktopSession,
  resetDesktopDeviceId,
  saveConnectionProfile,
  setClipboardPaused,
  setCloseBehaviorPreference,
  setIdleLockMinutesPreference,
  setLocalePreference,
  setThemePreference,
  switchConnectionProfile,
  unlockWithPin,
  updateAccountPassword,
  type AdminProfileVO,
  type AuthStatus,
  type CloseBehavior,
  type ConnectionProfile,
  type ExtensionHubSnapshot,
  type ExtensionTrayFeedItem,
  type HostPlatform,
  type IdleLockMinutes,
  type KeyringMode,
  type PinUnlockResponse,
  type RuntimeMode,
  type SaveConnectionProfileInput,
  type ShellSnapshot,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import {
  applyLocaleToDocument,
  resolveEffectiveLocale,
  type EffectiveLocale,
  type LocaleMode,
} from '@/core/i18n';
import {
  applyThemeToDocument,
  getSystemPrefersDark,
  resolveEffectiveTheme,
  type EffectiveTheme,
  type ThemeMode,
} from '@/core/theme/theme';

/**
 * 桌面主壳全局状态镜像（由 Rust `ShellRuntimeState` 单一真源经 `solid://state-changed` 驱动同步）。
 * 统一托管外观/双语/关闭行为、多环境连接配置、在线/离线认证态、本机 6 位离线 PIN 锁屏态
 * 及 MFA 首绑一次性恢复码待确认态，严禁在前端持有明文令牌或 PIN 密钥。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface ShellStoreState {
  initialized: boolean;
  runtimeMode: RuntimeMode;
  platform: HostPlatform;
  arch: string;
  appVersion: string;
  urlScheme: string;
  deviceId: string;
  keyringMode: KeyringMode;
  keyringDegradedReason: string | null;
  isDebugBuild: boolean;
  themeMode: ThemeMode;
  effectiveTheme: EffectiveTheme;
  systemPrefersDark: boolean;
  localeMode: LocaleMode;
  effectiveLocale: EffectiveLocale;
  closeBehavior: CloseBehavior;
  isMaximized: boolean;
  profiles: ConnectionProfile[];
  activeProfileId: string | null;
  authStatus: AuthStatus;
  currentUser: AdminProfileVO | null;
  enabledExtensions: string[];
  userPermissions: string[];
  extensionBadges: Record<string, number>;
  extensionTrayFeeds: Record<string, ExtensionTrayFeedItem[]>;
  drawerOpen: boolean;
  activeDrawerTabId: string | null;
  drawerFocusId: string | null;
  pinEnabled: boolean;
  pinLocked: boolean;
  idleLockMinutes: IdleLockMinutes;
  clipboardPaused: boolean;
  pendingRecoveryCodes: string[] | null;
  profileModalOpen: boolean;
  /** 收到 `129011`（设备已擦除）时置为 true，驱动登录页高亮「重置本机终端指纹」逃生按钮 */
  deviceFingerprintResetSuggested: boolean;

  hydrateFromHost: (isCancelled?: () => boolean) => Promise<void>;
  hydrateExtensionHub: (isCancelled?: () => boolean) => Promise<void>;
  applyHostSnapshot: (snapshot: ShellSnapshot) => void;
  applyExtensionHubSnapshot: (snapshot: ExtensionHubSnapshot) => void;
  openDrawer: (tabId?: string | null, focusId?: string | null) => void;
  closeDrawer: () => void;
  toggleDrawer: (defaultTabId?: string | null) => void;
  updateThemeMode: (mode: ThemeMode) => Promise<void>;
  updateLocaleMode: (mode: LocaleMode) => Promise<void>;
  updateCloseBehavior: (behavior: CloseBehavior) => Promise<void>;
  updateIdleLockMinutes: (minutes: IdleLockMinutes) => Promise<void>;
  updateClipboardPaused: (paused: boolean) => Promise<void>;
  syncSystemPrefersDark: (prefersDark: boolean) => void;
  setIsMaximized: (maximized: boolean) => void;
  setEnabledExtensions: (extensions: string[]) => void;
  setUserPermissions: (permissions: string[]) => void;
  setProfileModalOpen: (open: boolean) => void;
  refreshProfiles: () => Promise<void>;
  saveProfile: (input: SaveConnectionProfileInput) => Promise<void>;
  removeProfile: (profileId: string) => Promise<void>;
  switchProfile: (profileId: string) => Promise<void>;
  completeLoginAndHydrate: (recoveryCodes?: string[] | null) => Promise<AdminProfileVO>;
  retryOnlineHydration: () => Promise<void>;
  changePassword: (oldPassword: string, newPassword: string) => Promise<void>;
  logout: () => Promise<void>;
  resetDeviceId: () => Promise<void>;
  configurePin: (currentPin: string | null, newPin: string) => Promise<void>;
  disablePin: (currentPin: string) => Promise<void>;
  lockNow: () => Promise<void>;
  unlockPin: (pin: string) => Promise<PinUnlockResponse>;
  forgotPin: () => Promise<void>;
  clearPendingRecoveryCodes: () => void;
  setDeviceFingerprintResetSuggested: (suggested: boolean) => void;
  handleSessionExpired: () => void;
}

const initialSystemDark = getSystemPrefersDark();
const fallbackPlatform = detectFallbackPlatform();

export const useShellStore = create<ShellStoreState>((set, get) => ({
  initialized: false,
  runtimeMode: getRuntimeMode(),
  platform: fallbackPlatform,
  arch: 'unknown',
  appVersion: '0.1.0',
  urlScheme: BRAND_CONFIG.urlScheme,
  deviceId: '',
  keyringMode: 'os_native',
  keyringDegradedReason: null,
  isDebugBuild: import.meta.env.DEV,
  themeMode: 'system',
  effectiveTheme: resolveEffectiveTheme('system', initialSystemDark),
  systemPrefersDark: initialSystemDark,
  localeMode: 'system',
  effectiveLocale: resolveEffectiveLocale('system'),
  closeBehavior: fallbackPlatform === 'linux' ? 'quit' : 'minimize_to_tray',
  isMaximized: false,
  profiles: [],
  activeProfileId: null,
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

  hydrateFromHost: async (isCancelled) => {
    const [snapshot, maximized, profileReg] = await Promise.all([
      getShellSnapshot(),
      isCurrentWindowMaximized(),
      listConnectionProfiles().catch(() => ({ activeProfileId: null, profiles: [] })),
    ]);
    if (isCancelled?.()) {
      return;
    }
    get().applyHostSnapshot(snapshot);
    set({
      profiles: profileReg.profiles,
      activeProfileId: profileReg.activeProfileId ?? snapshot.activeProfileId ?? null,
      isMaximized: maximized,
      runtimeMode: getRuntimeMode(),
    });

    if (!snapshot.authStatus || snapshot.authStatus === 'unauthenticated') {
      try {
        const bootstrapped = await bootstrapDesktopSession();
        if (isCancelled?.()) {
          return;
        }
        if (bootstrapped && typeof bootstrapped === 'object') {
          get().applyHostSnapshot(bootstrapped);
        }
      } catch {
        // 启动离线或 Mock 场景下保持现有快照
      }
    }

    if (isCancelled?.()) {
      return;
    }
    set({ initialized: true });
  },

  hydrateExtensionHub: async (isCancelled) => {
    try {
      const hub = await getExtensionHubSnapshot();
      if (isCancelled?.()) {
        return;
      }
      if (hub && typeof hub === 'object') {
        get().applyExtensionHubSnapshot(hub);
      }
    } catch {
      // ignore fallback errors
    }
  },

  applyExtensionHubSnapshot: (snapshot) => {
    set({
      extensionBadges: { ...(snapshot.badges ?? {}) },
      extensionTrayFeeds: { ...(snapshot.trayFeeds ?? {}) },
    });
  },

  openDrawer: (tabId, focusId) => {
    set((state) => ({
      drawerOpen: true,
      activeDrawerTabId: tabId !== undefined ? (tabId ?? state.activeDrawerTabId) : state.activeDrawerTabId,
      drawerFocusId: focusId !== undefined ? focusId : null,
    }));
  },

  closeDrawer: () => {
    set({ drawerOpen: false, drawerFocusId: null });
  },

  toggleDrawer: (defaultTabId) => {
    set((state) => {
      if (state.drawerOpen) {
        return { drawerOpen: false, drawerFocusId: null };
      }
      return {
        drawerOpen: true,
        activeDrawerTabId: state.activeDrawerTabId ?? defaultTabId ?? null,
        drawerFocusId: null,
      };
    });
  },

  applyHostSnapshot: (snapshot) => {
    const effectiveTheme = applyThemeToDocument(snapshot.themeMode);
    const effectiveLocale = applyLocaleToDocument(snapshot.localeMode);
    const current = get();
    const nextUser =
      snapshot.currentUser !== undefined ? snapshot.currentUser : current.currentUser;
    const nextAuthStatus = snapshot.authStatus ?? current.authStatus;

    set({
      themeMode: snapshot.themeMode,
      effectiveTheme,
      localeMode: snapshot.localeMode,
      effectiveLocale,
      closeBehavior: snapshot.closeBehavior ?? current.closeBehavior,
      platform: snapshot.platform,
      arch: snapshot.arch ?? current.arch,
      appVersion: snapshot.appVersion,
      urlScheme: snapshot.urlScheme,
      deviceId: snapshot.deviceId ?? current.deviceId,
      keyringMode: snapshot.keyringMode ?? current.keyringMode,
      keyringDegradedReason:
        snapshot.keyringDegradedReason !== undefined
          ? snapshot.keyringDegradedReason
          : current.keyringDegradedReason,
      isDebugBuild: snapshot.isDebugBuild ?? current.isDebugBuild,
      activeProfileId:
        snapshot.activeProfileId !== undefined
          ? snapshot.activeProfileId
          : current.activeProfileId,
      authStatus: nextAuthStatus,
      currentUser: nextUser,
      enabledExtensions: nextUser?.enabledExtensions ?? current.enabledExtensions,
      userPermissions: nextUser?.permissions ?? current.userPermissions,
      pinEnabled: snapshot.pinEnabled ?? current.pinEnabled,
      pinLocked: snapshot.pinLocked ?? current.pinLocked,
      idleLockMinutes: snapshot.idleLockMinutes ?? current.idleLockMinutes,
      clipboardPaused: snapshot.clipboardPaused ?? current.clipboardPaused,
    });
  },

  updateThemeMode: async (mode) => {
    const effectiveTheme = applyThemeToDocument(mode);
    set({ themeMode: mode, effectiveTheme });
    const updated = await setThemePreference(mode);
    get().applyHostSnapshot(updated);
  },

  updateLocaleMode: async (mode) => {
    const effectiveLocale = applyLocaleToDocument(mode);
    set({ localeMode: mode, effectiveLocale });
    const updated = await setLocalePreference(mode);
    get().applyHostSnapshot(updated);
  },

  updateCloseBehavior: async (behavior) => {
    set({ closeBehavior: behavior });
    const updated = await setCloseBehaviorPreference(behavior);
    get().applyHostSnapshot(updated);
  },

  updateIdleLockMinutes: async (minutes) => {
    set({ idleLockMinutes: minutes });
    const updated = await setIdleLockMinutesPreference(minutes);
    get().applyHostSnapshot(updated);
  },

  updateClipboardPaused: async (paused) => {
    set({ clipboardPaused: paused });
    const updated = await setClipboardPaused(paused);
    get().applyHostSnapshot(updated);
  },

  syncSystemPrefersDark: (prefersDark) => {
    const { themeMode } = get();
    const effectiveTheme = resolveEffectiveTheme(themeMode, prefersDark);
    if (themeMode === 'system' && typeof document !== 'undefined') {
      document.documentElement.dataset.theme = effectiveTheme;
    }
    set({ systemPrefersDark: prefersDark, effectiveTheme });
  },

  setIsMaximized: (maximized) => set({ isMaximized: maximized }),

  setEnabledExtensions: (extensions) => set({ enabledExtensions: [...extensions] }),

  setUserPermissions: (permissions) => set({ userPermissions: [...permissions] }),

  setProfileModalOpen: (open) => set({ profileModalOpen: open }),

  refreshProfiles: async () => {
    const reg = await listConnectionProfiles();
    set({
      profiles: reg.profiles,
      activeProfileId: reg.activeProfileId,
    });
  },

  saveProfile: async (input) => {
    const reg = await saveConnectionProfile(input);
    const nextAuthStatus =
      reg.activeProfileId && get().authStatus === 'unconfigured'
        ? 'unauthenticated'
        : get().authStatus;
    set({
      profiles: reg.profiles,
      activeProfileId: reg.activeProfileId,
      authStatus: nextAuthStatus,
    });
  },

  removeProfile: async (profileId) => {
    const wasActive = get().activeProfileId === profileId;
    const reg = await deleteConnectionProfile(profileId);
    set({
      profiles: reg.profiles,
      activeProfileId: reg.activeProfileId,
      ...(wasActive
        ? {
            authStatus: reg.activeProfileId ? 'unauthenticated' : 'unconfigured',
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
          }
        : {}),
    });
  },

  switchProfile: async (profileId) => {
    const snapshot = await switchConnectionProfile(profileId);
    const reg = await listConnectionProfiles();
    set({
      profiles: reg.profiles,
      activeProfileId: reg.activeProfileId,
      pendingRecoveryCodes: null,
      extensionBadges: {},
      extensionTrayFeeds: {},
      drawerOpen: false,
      activeDrawerTabId: null,
      drawerFocusId: null,
    });
    get().applyHostSnapshot(snapshot);
  },

  completeLoginAndHydrate: async (recoveryCodes) => {
    const user = await hydrateAdminProfile();
    const [reg, freshSnapshot] = await Promise.all([
      listConnectionProfiles().catch(() => null),
      getShellSnapshot().catch(() => null),
    ]);
    if (freshSnapshot) {
      get().applyHostSnapshot(freshSnapshot);
    }
    set({
      authStatus: 'authenticated',
      currentUser: user,
      enabledExtensions: user.enabledExtensions ?? [],
      userPermissions: user.permissions ?? [],
      pendingRecoveryCodes:
        recoveryCodes && recoveryCodes.length > 0 ? [...recoveryCodes] : null,
      ...(reg ? { profiles: reg.profiles, activeProfileId: reg.activeProfileId } : {}),
    });
    return user;
  },

  retryOnlineHydration: async () => {
    const snapshot = await bootstrapDesktopSession();
    get().applyHostSnapshot(snapshot);
  },

  changePassword: async (oldPassword, newPassword) => {
    const snapshot = await updateAccountPassword(oldPassword, newPassword);
    set({
      currentUser: null,
      enabledExtensions: [],
      userPermissions: [],
      extensionBadges: {},
      extensionTrayFeeds: {},
      drawerOpen: false,
      activeDrawerTabId: null,
      drawerFocusId: null,
      pinLocked: false,
      pendingRecoveryCodes: null,
    });
    get().applyHostSnapshot(snapshot);
  },

  logout: async () => {
    const snapshot = await logoutDesktopSession();
    const reg = await listConnectionProfiles().catch(() => null);
    set({
      pendingRecoveryCodes: null,
      currentUser: null,
      enabledExtensions: [],
      userPermissions: [],
      extensionBadges: {},
      extensionTrayFeeds: {},
      drawerOpen: false,
      activeDrawerTabId: null,
      drawerFocusId: null,
      pinLocked: false,
      ...(reg ? { profiles: reg.profiles, activeProfileId: reg.activeProfileId } : {}),
    });
    get().applyHostSnapshot(snapshot);
  },

  resetDeviceId: async () => {
    const snapshot = await resetDesktopDeviceId();
    set({ deviceFingerprintResetSuggested: false });
    get().applyHostSnapshot(snapshot);
  },

  configurePin: async (currentPin, newPin) => {
    const snapshot = await configurePinLock(currentPin, newPin);
    get().applyHostSnapshot(snapshot);
  },

  disablePin: async (currentPin) => {
    const snapshot = await disablePinLock(currentPin);
    get().applyHostSnapshot(snapshot);
  },

  lockNow: async () => {
    const snapshot = await lockScreenNow();
    get().applyHostSnapshot(snapshot);
  },

  unlockPin: async (pin) => {
    const result = await unlockWithPin(pin);
    get().applyHostSnapshot(result.snapshot);
    return result;
  },

  forgotPin: async () => {
    const snapshot = await forgotPinReset();
    set({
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
    });
    get().applyHostSnapshot(snapshot);
  },

  clearPendingRecoveryCodes: () => set({ pendingRecoveryCodes: null }),

  setDeviceFingerprintResetSuggested: (suggested) =>
    set({ deviceFingerprintResetSuggested: suggested }),

  handleSessionExpired: () => {
    set({
      authStatus: get().activeProfileId ? 'unauthenticated' : 'unconfigured',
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
      pendingRecoveryCodes: null,
    });
  },
}));
