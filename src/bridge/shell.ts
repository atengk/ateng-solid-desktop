import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { openUrl } from '@tauri-apps/plugin-opener';
import { BRAND_CONFIG } from '@/core/config/brand';
import type { LocaleMode } from '@/core/i18n/messages';
import type { ThemeMode } from '@/core/theme/theme';
import {
  detectFallbackPlatform,
  isTauriRuntime,
  type HostPlatform,
} from './runtime';

/**
 * 桌面原生主窗壳与全局状态真源 IPC 桥接层。
 * 统一收口窗口显隐、最小化/最大化/关闭、外部链接安全跳转与 Rust 状态真源读写，
 * 在纯浏览器 28003 预览态下自动退化为本地存储与浏览器窗口行为。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface ShellSnapshot {
  /** 外观主题模式（跟随系统 / 浅色 / 深色） */
  themeMode: ThemeMode;
  /** 界面双语模式（跟随系统 / 简体中文 / 英文） */
  localeMode: LocaleMode;
  /** 宿主操作系统类型 */
  platform: HostPlatform;
  /** 应用版本号 */
  appVersion: string;
  /** 自定义深度链接协议头 */
  urlScheme: string;
}

const BROWSER_THEME_KEY = `${BRAND_CONFIG.storagePrefix}:theme`;
const BROWSER_LOCALE_KEY = `${BRAND_CONFIG.storagePrefix}:locale`;

function readBrowserPreference<T extends string>(
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw && (allowed as readonly string[]).includes(raw)) {
      return raw as T;
    }
  } catch {
    // 忽略受限存储环境
  }
  return fallback;
}

function writeBrowserPreference(key: string, value: string): void {
  try {
    if (value === 'system') {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, value);
    }
  } catch {
    // 忽略受限存储环境
  }
}

/**
 * 读取当前桌面壳全局状态真源快照。
 */
export async function getShellSnapshot(): Promise<ShellSnapshot> {
  if (!isTauriRuntime()) {
    return {
      themeMode: readBrowserPreference(BROWSER_THEME_KEY, ['system', 'light', 'dark'], 'system'),
      localeMode: readBrowserPreference(
        BROWSER_LOCALE_KEY,
        ['system', 'zh-CN', 'en-US'],
        'system',
      ),
      platform: detectFallbackPlatform(),
      appVersion: '0.1.0',
      urlScheme: BRAND_CONFIG.urlScheme,
    };
  }
  return invoke<ShellSnapshot>('shell_get_snapshot');
}

/**
 * 更新主题偏好并由 Rust 广播至全部存活窗口。
 */
export async function setThemePreference(themeMode: ThemeMode): Promise<ShellSnapshot> {
  writeBrowserPreference(BROWSER_THEME_KEY, themeMode);
  if (!isTauriRuntime()) {
    const snapshot = await getShellSnapshot();
    return { ...snapshot, themeMode };
  }
  return invoke<ShellSnapshot>('shell_set_theme', { themeMode });
}

/**
 * 更新语言偏好并由 Rust 广播至全部存活窗口。
 */
export async function setLocalePreference(localeMode: LocaleMode): Promise<ShellSnapshot> {
  writeBrowserPreference(BROWSER_LOCALE_KEY, localeMode);
  if (!isTauriRuntime()) {
    const snapshot = await getShellSnapshot();
    return { ...snapshot, localeMode };
  }
  return invoke<ShellSnapshot>('shell_set_locale', { localeMode });
}

/**
 * 首帧渲染完成后安全显现主窗口（配合 `visible: false` 与 `window-state` 防白闪）。
 */
export async function showMainWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke('shell_show_main_window');
}

/**
 * 最小化当前窗口。
 */
export async function minimizeCurrentWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await getCurrentWindow().minimize();
}

/**
 * 切换当前窗口最大化/还原状态，返回切换后的最大化布尔态。
 */
export async function toggleMaximizeCurrentWindow(): Promise<boolean> {
  if (!isTauriRuntime()) {
    return false;
  }
  const win = getCurrentWindow();
  await win.toggleMaximize();
  return win.isMaximized();
}

/**
 * 查询当前窗口是否处于最大化状态。
 */
export async function isCurrentWindowMaximized(): Promise<boolean> {
  if (!isTauriRuntime()) {
    return false;
  }
  return getCurrentWindow().isMaximized();
}

/**
 * 关闭当前主窗口（由 Rust 侧关闭策略决定隐藏或退出）。
 */
export async function closeCurrentWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await getCurrentWindow().close();
}

/**
 * 安全调用系统默认浏览器打开 http(s) 外部地址（如配套 Web 管理后台）。
 * 严禁放行 javascript:/file:/data: 等危险协议，且绝不拼接认证令牌。
 */
export async function openSafeExternalUrl(rawUrl: string): Promise<void> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`禁止打开非安全协议链接：${parsed.protocol}`);
  }
  if (!isTauriRuntime()) {
    window.open(parsed.toString(), '_blank', 'noopener,noreferrer');
    return;
  }
  await openUrl(parsed.toString());
}
