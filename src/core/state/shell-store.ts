import { create } from 'zustand';
import {
  bootstrapDesktopSession,
  deleteConnectionProfile,
  detectFallbackPlatform,
  getRuntimeMode,
  getShellSnapshot,
  hydrateAdminProfile,
  isCurrentWindowMaximized,
  listConnectionProfiles,
  logoutDesktopSession,
  resetDesktopDeviceId,
  saveConnectionProfile,
  setLocalePreference,
  setThemePreference,
  switchConnectionProfile,
  type AdminProfileVO,
  type AuthStatus,
  type ConnectionProfile,
  type HostPlatform,
  type KeyringMode,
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
 * 统一托管运行期元信息、多环境连接配置、在线/离线认证态与 MFA 首绑一次性恢复码待确认态，
 * 严禁在前端 Store 中持有明文 `satoken-admin`。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface ShellStoreState {
  initialized: boolean;
  runtimeMode: RuntimeMode;
  platform: HostPlatform;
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
  isMaximized: boolean;
  /** 全部已保存的连接环境配置 */
  profiles: ConnectionProfile[];
  /** 当前激活环境 ID */
  activeProfileId: string | null;
  /** 认证生命周期态（未配置 / 未登录 / 已在线鉴权 / 离线受控工作态） */
  authStatus: AuthStatus;
  /** 当前登录员工非敏感身份快照 */
  currentUser: AdminProfileVO | null;
  /** 后端 `/admin/auth/info` 下发的已启用扩展 ID 集合（纯内核默认为空数组） */
  enabledExtensions: string[];
  /** MFA 强制首绑完成时一次性下发的 8 组恢复码（未确认保存前阻塞关闭弹窗） */
  pendingRecoveryCodes: string[] | null;
  /** 连接配置管理弹窗开关 */
  profileModalOpen: boolean;

  hydrateFromHost: () => Promise<void>;
  applyHostSnapshot: (snapshot: ShellSnapshot) => void;
  updateThemeMode: (mode: ThemeMode) => Promise<void>;
  updateLocaleMode: (mode: LocaleMode) => Promise<void>;
  syncSystemPrefersDark: (prefersDark: boolean) => void;
  setIsMaximized: (maximized: boolean) => void;
  setEnabledExtensions: (extensions: string[]) => void;
  setProfileModalOpen: (open: boolean) => void;
  refreshProfiles: () => Promise<void>;
  saveProfile: (input: SaveConnectionProfileInput) => Promise<void>;
  removeProfile: (profileId: string) => Promise<void>;
  switchProfile: (profileId: string) => Promise<void>;
  completeLoginAndHydrate: (recoveryCodes?: string[] | null) => Promise<AdminProfileVO>;
  retryOnlineHydration: () => Promise<void>;
  logout: () => Promise<void>;
  resetDeviceId: () => Promise<void>;
  clearPendingRecoveryCodes: () => void;
  handleSessionExpired: () => void;
}

const initialSystemDark = getSystemPrefersDark();

export const useShellStore = create<ShellStoreState>((set, get) => ({
  initialized: false,
  runtimeMode: getRuntimeMode(),
  platform: detectFallbackPlatform(),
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
  isMaximized: false,
  profiles: [],
  activeProfileId: null,
  authStatus: 'unauthenticated',
  currentUser: null,
  enabledExtensions: [],
  pendingRecoveryCodes: null,
  profileModalOpen: false,

  hydrateFromHost: async () => {
    const [snapshot, maximized, profileReg] = await Promise.all([
      getShellSnapshot(),
      isCurrentWindowMaximized(),
      listConnectionProfiles().catch(() => ({ activeProfileId: null, profiles: [] })),
    ]);
    get().applyHostSnapshot(snapshot);
    set({
      profiles: profileReg.profiles,
      activeProfileId: profileReg.activeProfileId ?? snapshot.activeProfileId ?? null,
      isMaximized: maximized,
      runtimeMode: getRuntimeMode(),
    });

    // 若初始快照尚未给出最终认证态，则触发 Rust 启动引导核验（自动处理在线/离线受控工作态）
    if (!snapshot.authStatus || snapshot.authStatus === 'unauthenticated') {
      try {
        const bootstrapped = await bootstrapDesktopSession();
        if (bootstrapped && typeof bootstrapped === 'object') {
          get().applyHostSnapshot(bootstrapped);
        }
      } catch {
        // 启动离线或 Mock 场景下保持现有快照
      }
    }

    set({ initialized: true });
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
      platform: snapshot.platform,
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
    });
    get().applyHostSnapshot(snapshot);
  },

  completeLoginAndHydrate: async (recoveryCodes) => {
    const user = await hydrateAdminProfile();
    const reg = await listConnectionProfiles().catch(() => null);
    set({
      authStatus: 'authenticated',
      currentUser: user,
      enabledExtensions: user.enabledExtensions ?? [],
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

  logout: async () => {
    const snapshot = await logoutDesktopSession();
    const reg = await listConnectionProfiles().catch(() => null);
    set({
      pendingRecoveryCodes: null,
      currentUser: null,
      enabledExtensions: [],
      ...(reg ? { profiles: reg.profiles, activeProfileId: reg.activeProfileId } : {}),
    });
    get().applyHostSnapshot(snapshot);
  },

  resetDeviceId: async () => {
    const snapshot = await resetDesktopDeviceId();
    get().applyHostSnapshot(snapshot);
  },

  clearPendingRecoveryCodes: () => set({ pendingRecoveryCodes: null }),

  handleSessionExpired: () => {
    set({
      authStatus: get().activeProfileId ? 'unauthenticated' : 'unconfigured',
      currentUser: null,
      enabledExtensions: [],
      pendingRecoveryCodes: null,
    });
  },
}));
