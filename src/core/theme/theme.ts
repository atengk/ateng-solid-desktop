import { BRAND_CONFIG } from '@/core/config/brand';

/**
 * 三态主题（跟随系统 / 浅色 / 深色）解析与文档应用工具。
 * 遵循现代 color-scheme 元标签 + data-theme 双向同步及 matchMedia 变更监听规范。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export type ThemeMode = 'system' | 'light' | 'dark';
export type EffectiveTheme = 'light' | 'dark';

const STORAGE_KEY = `${BRAND_CONFIG.storagePrefix}:theme`;

/**
 * 读取当前操作系统或浏览器首选项是否为深色模式。
 */
export function getSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

/**
 * 将三态主题模式解析为实际生效的浅色或深色主题。
 */
export function resolveEffectiveTheme(
  mode: ThemeMode,
  systemPrefersDark = getSystemPrefersDark(),
): EffectiveTheme {
  if (mode === 'light' || mode === 'dark') {
    return mode;
  }
  return systemPrefersDark ? 'dark' : 'light';
}

/**
 * 将主题状态同步到 `<meta name="color-scheme">`、`html[data-theme]` 与 `localStorage`（防冷启动闪白）。
 */
export function applyThemeToDocument(mode: ThemeMode): EffectiveTheme {
  const effective = resolveEffectiveTheme(mode);

  if (typeof document !== 'undefined') {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (meta) {
      meta.content = mode === 'system' ? 'light dark' : mode;
    }
    document.documentElement.dataset.theme = effective;
  }

  try {
    if (mode === 'system') {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, mode);
    }
  } catch {
    // 忽略无存储权限环境
  }

  return effective;
}

/**
 * 订阅系统深浅色切换事件，在 `mode === 'system'` 时驱动实时刷新。
 */
export function subscribeSystemThemeChange(listener: (prefersDark: boolean) => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const mql = window.matchMedia('(prefers-color-scheme: dark)');
  const onChange = (event: MediaQueryListEvent) => {
    listener(event.matches);
  };
  mql.addEventListener('change', onChange);
  return () => {
    mql.removeEventListener('change', onChange);
  };
}
