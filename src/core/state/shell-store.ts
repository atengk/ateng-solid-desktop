import { create } from 'zustand';
import {
  detectFallbackPlatform,
  getRuntimeMode,
  getShellSnapshot,
  isCurrentWindowMaximized,
  setLocalePreference,
  setThemePreference,
  type HostPlatform,
  type RuntimeMode,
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
  themeMode: ThemeMode;
  effectiveTheme: EffectiveTheme;
  systemPrefersDark: boolean;
  localeMode: LocaleMode;
  effectiveLocale: EffectiveLocale;
  isMaximized: boolean;
  /** 后端 `/admin/auth/info` 下发的已启用扩展 ID 集合（纯内核默认为空数组） */
  enabledExtensions: string[];
  hydrateFromHost: () => Promise<void>;
  applyHostSnapshot: (snapshot: ShellSnapshot) => void;
  updateThemeMode: (mode: ThemeMode) => Promise<void>;
  updateLocaleMode: (mode: LocaleMode) => Promise<void>;
  syncSystemPrefersDark: (prefersDark: boolean) => void;
  setIsMaximized: (maximized: boolean) => void;
  setEnabledExtensions: (extensions: string[]) => void;
}

const initialSystemDark = getSystemPrefersDark();

export const useShellStore = create<ShellStoreState>((set, get) => ({
  initialized: false,
  runtimeMode: getRuntimeMode(),
  platform: detectFallbackPlatform(),
  appVersion: '0.1.0',
  urlScheme: BRAND_CONFIG.urlScheme,
  themeMode: 'system',
  effectiveTheme: resolveEffectiveTheme('system', initialSystemDark),
  systemPrefersDark: initialSystemDark,
  localeMode: 'system',
  effectiveLocale: resolveEffectiveLocale('system'),
  isMaximized: false,
  enabledExtensions: [],

  hydrateFromHost: async () => {
    const [snapshot, maximized] = await Promise.all([
      getShellSnapshot(),
      isCurrentWindowMaximized(),
    ]);
    get().applyHostSnapshot(snapshot);
    set({ initialized: true, isMaximized: maximized, runtimeMode: getRuntimeMode() });
  },

  applyHostSnapshot: (snapshot) => {
    const effectiveTheme = applyThemeToDocument(snapshot.themeMode);
    const effectiveLocale = applyLocaleToDocument(snapshot.localeMode);
    set({
      themeMode: snapshot.themeMode,
      effectiveTheme,
      localeMode: snapshot.localeMode,
      effectiveLocale,
      platform: snapshot.platform,
      appVersion: snapshot.appVersion,
      urlScheme: snapshot.urlScheme,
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
}));
