import { invoke } from '@tauri-apps/api/core';
import { BRAND_CONFIG } from '@/core/config/brand';
import { isTauriRuntime, NativeCapabilityUnavailableError } from './runtime';
import {
  normalizeDesktopApiError,
  type ExtensionHubSnapshot,
  type ExtensionTrayFeedItem,
  type SaveWebBookmarkInput,
  type ShortcutAction,
  type ShortcutBindingVO,
  type WebBookmark,
} from './types';

/**
 * 系统托盘弹层、预热 `Spotlight` 浮窗、3 组全局热键改绑、Web 后台快捷书签
 * 以及单实例安全深度链接路由的唯一桥接封装。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const BROWSER_BOOKMARKS_KEY = `${BRAND_CONFIG.storagePrefix}:web-bookmarks`;

const browserExtensionHubState: ExtensionHubSnapshot = {
  badges: {},
  trayFeeds: {},
  updatedAt: 0,
};

export const DEFAULT_WEB_BOOKMARKS: readonly WebBookmark[] = [
  {
    id: 'builtin-system-user',
    title: '用户与权限',
    path: '/system/user',
    description: '前往 Web 管理后台维护组织架构、员工账号与角色权限',
    builtin: true,
  },
  {
    id: 'builtin-system-online',
    title: '在线会话治理',
    path: '/system/online',
    description: '在 Web 管理后台按端型与设备指纹排查在线终端会话',
    builtin: true,
  },
  {
    id: 'builtin-profile',
    title: '个人中心',
    path: '/profile',
    description: '在 Web 管理后台编辑个人头像、基础资料与安全绑定',
    builtin: true,
  },
];

const BROWSER_FALLBACK_SHORTCUTS: readonly ShortcutBindingVO[] = [
  {
    action: 'spotlight',
    label: '呼出 Spotlight 全局命令面板',
    accelerator: 'Alt+Space',
    defaultAccelerator: 'Alt+Space',
    status: 'unsupported',
    statusMessage: '纯浏览器预览态不支持操作系统全局热键，请在 Tauri 桌面客户端中配置。',
  },
  {
    action: 'capture',
    label: '全局截屏与选区标注',
    accelerator: 'Alt+Shift+A',
    defaultAccelerator: 'Alt+Shift+A',
    status: 'unsupported',
    statusMessage: '纯浏览器预览态不支持操作系统全局热键，请在 Tauri 桌面客户端中配置。',
  },
  {
    action: 'clipboard',
    label: '唤起主窗并聚焦本地剪贴板历史',
    accelerator: 'Alt+Shift+V',
    defaultAccelerator: 'Alt+Shift+V',
    status: 'unsupported',
    statusMessage: '纯浏览器预览态不支持操作系统全局热键，请在 Tauri 桌面客户端中配置。',
  },
];

/** 唤起并前置聚焦主工作台窗口，可选同步跳转站内路由 */
export async function focusMainWindow(route?: string): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>('window_focus_main', { route: route ?? null });
}

/** 在当前鼠标所在屏居中唤出或隐藏预热 `Spotlight` 全局命令面板 */
export async function toggleSpotlightWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('全局 Spotlight 命令面板浮窗');
  }
  await invoke<void>('window_toggle_spotlight');
}

/** 隐藏预热 `Spotlight` 浮窗 */
export async function hideSpotlightWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>('window_hide_spotlight');
}

/** 隐藏预热系统托盘弹层 */
export async function hideTrayPopoverWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>('window_hide_tray_popover');
}

/** 唤起主窗并滑出右侧统一「传输与任务抽屉」，可选定位至指定扩展页签或条目 */
export async function openMainDrawer(
  tabId?: string | null,
  focusId?: string | null,
): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>('window_open_drawer', {
    tabId: tabId ?? null,
    focusId: focusId ?? null,
  });
}

/** 读取 Rust `ExtensionRuntimeHub` 跨窗口扩展角标与托盘摘要快照 */
export async function getExtensionHubSnapshot(): Promise<ExtensionHubSnapshot> {
  if (!isTauriRuntime()) {
    return {
      badges: { ...browserExtensionHubState.badges },
      trayFeeds: { ...browserExtensionHubState.trayFeeds },
      updatedAt: browserExtensionHubState.updatedAt,
    };
  }
  try {
    return await invoke<ExtensionHubSnapshot>('ext_hub_get_snapshot');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 更新指定扩展（或子键）跨窗口角标计数并广播至全部存活窗口与托盘提示 */
export async function setExtensionBadge(
  extensionId: string,
  count: number,
): Promise<ExtensionHubSnapshot> {
  const safeCount = Math.max(0, Math.trunc(count));
  if (!isTauriRuntime()) {
    if (safeCount === 0) {
      delete browserExtensionHubState.badges[extensionId];
    } else {
      browserExtensionHubState.badges[extensionId] = safeCount;
    }
    browserExtensionHubState.updatedAt = Math.floor(Date.now() / 1000);
    return getExtensionHubSnapshot();
  }
  try {
    return await invoke<ExtensionHubSnapshot>('ext_hub_set_badge', {
      extensionId,
      count: safeCount,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 更新指定扩展的系统托盘轻量动态摘要列表并广播全窗口 */
export async function setExtensionTrayFeed(
  extensionId: string,
  items: readonly ExtensionTrayFeedItem[],
): Promise<ExtensionHubSnapshot> {
  const trimmed = items.slice(0, 8).map((item) => ({ ...item }));
  if (!isTauriRuntime()) {
    if (trimmed.length === 0) {
      delete browserExtensionHubState.trayFeeds[extensionId];
    } else {
      browserExtensionHubState.trayFeeds[extensionId] = trimmed;
    }
    browserExtensionHubState.updatedAt = Math.floor(Date.now() / 1000);
    return getExtensionHubSnapshot();
  }
  try {
    return await invoke<ExtensionHubSnapshot>('ext_hub_set_tray_feed', {
      extensionId,
      items: trimmed,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 优雅退出桌面应用进程 */
export async function quitDesktopApp(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>('app_quit');
}

/** 查询 3 组全局快捷键当前绑定与系统注册态 */
export async function listGlobalShortcuts(): Promise<ShortcutBindingVO[]> {
  if (!isTauriRuntime()) {
    return BROWSER_FALLBACK_SHORTCUTS.map((item) => ({ ...item }));
  }
  try {
    return await invoke<ShortcutBindingVO[]>('shortcuts_list');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 改绑指定全局快捷键并持久化 */
export async function rebindGlobalShortcut(
  action: ShortcutAction,
  accelerator: string,
): Promise<ShortcutBindingVO[]> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('全局快捷键改绑');
  }
  try {
    return await invoke<ShortcutBindingVO[]>('shortcuts_rebind', { action, accelerator });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 一键恢复全部 3 组全局快捷键为默认组合 */
export async function resetGlobalShortcuts(): Promise<ShortcutBindingVO[]> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('全局快捷键恢复默认');
  }
  try {
    return await invoke<ShortcutBindingVO[]>('shortcuts_reset_defaults');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

function readBrowserCustomBookmarks(): WebBookmark[] {
  try {
    const raw = localStorage.getItem(BROWSER_BOOKMARKS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as WebBookmark[]) : [];
  } catch {
    return [];
  }
}

function writeBrowserCustomBookmarks(items: WebBookmark[]): void {
  try {
    localStorage.setItem(BROWSER_BOOKMARKS_KEY, JSON.stringify(items));
  } catch {
    // ignore storage errors
  }
}

/** 列出全部 Web 后台快捷书签（内置 3 项 + 本地自定义书签） */
export async function listWebBookmarks(): Promise<WebBookmark[]> {
  if (!isTauriRuntime()) {
    return [...DEFAULT_WEB_BOOKMARKS, ...readBrowserCustomBookmarks()];
  }
  try {
    const rows = await invoke<WebBookmark[]>('bookmarks_list');
    return Array.isArray(rows) ? rows : [...DEFAULT_WEB_BOOKMARKS];
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 新增或编辑自定义 Web 后台快捷书签 */
export async function saveWebBookmark(input: SaveWebBookmarkInput): Promise<WebBookmark[]> {
  const safePath = sanitizeWebBookmarkPath(input.path);
  const title = input.title.trim();
  if (!title) {
    throw normalizeDesktopApiError('书签名称不能为空');
  }

  if (!isTauriRuntime()) {
    const current = readBrowserCustomBookmarks();
    const id = input.id?.trim() || `bm-${Date.now()}`;
    const nextItem: WebBookmark = {
      id,
      title,
      path: safePath,
      description: input.description?.trim() || '自定义 Web 管理后台快捷入口',
      builtin: false,
    };
    const exists = current.some((b) => b.id === id);
    const updated = exists
      ? current.map((b) => (b.id === id ? nextItem : b))
      : [...current, nextItem];
    writeBrowserCustomBookmarks(updated);
    return [...DEFAULT_WEB_BOOKMARKS, ...updated];
  }

  try {
    return await invoke<WebBookmark[]>('bookmarks_save', {
      input: {
        id: input.id ?? null,
        title,
        path: safePath,
        description: input.description ?? null,
      },
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 删除指定自定义 Web 后台书签 */
export async function deleteWebBookmark(id: string): Promise<WebBookmark[]> {
  if (!isTauriRuntime()) {
    const updated = readBrowserCustomBookmarks().filter((item) => item.id !== id);
    writeBrowserCustomBookmarks(updated);
    return [...DEFAULT_WEB_BOOKMARKS, ...updated];
  }
  try {
    return await invoke<WebBookmark[]>('bookmarks_delete', { id });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 校验书签相对路径，严格禁止携带 `satoken-admin` 或危险脚本协议 */
export function sanitizeWebBookmarkPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//')) {
    throw normalizeDesktopApiError('书签路径必须是以 `/` 开头的站内相对路径（如 `/system/user`）');
  }
  if (trimmed.includes('..') || /[\r\n]/.test(trimmed)) {
    throw normalizeDesktopApiError('书签路径包含非法跳转字符');
  }
  const lower = trimmed.toLowerCase();
  if (
    lower.includes('satoken-admin') ||
    lower.includes('token=') ||
    lower.includes('javascript:')
  ) {
    throw normalizeDesktopApiError('严禁在 Web 后台书签 URL 中拼接认证令牌或脚本参数');
  }
  return trimmed;
}

/** 安全拼接配套 Web 后台书签完整外链，严格保障零 `satoken-admin` 泄露 */
export function buildSafeWebAdminBookmarkUrl(webAdminUrl: string, relativePath: string): string {
  const safePath = sanitizeWebBookmarkPath(relativePath);
  const base = webAdminUrl.trim().replace(/\/+$/, '');
  const parsedBase = new URL(base);
  if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
    throw normalizeDesktopApiError('仅允许使用 http/https 协议打开 Web 后台');
  }
  const finalUrl = new URL(`${base}${safePath}`);
  if (finalUrl.search.toLowerCase().includes('satoken-admin')) {
    throw normalizeDesktopApiError('严禁在外部浏览器 URL 中携带 satoken-admin 令牌');
  }
  return finalUrl.toString();
}

export type ParsedDeepLink =
  | { kind: 'navigate'; route: string }
  | { kind: 'spotlight' }
  | { kind: 'capture' }
  | { kind: 'auth_reserved'; path: string };

/** 解析单实例深度链接 `solid-desktop://open?view=...` 及预留 `solid-desktop://auth/...` */
export function parseDeepLinkUri(rawUri: string): ParsedDeepLink | null {
  try {
    const parsed = new URL(rawUri.trim());
    const expectedScheme = `${BRAND_CONFIG.urlScheme.toLowerCase()}:`;
    if (parsed.protocol.toLowerCase() !== expectedScheme) {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (host === 'open') {
      const view = (parsed.searchParams.get('view') || 'home').trim().toLowerCase();
      const tab = (parsed.searchParams.get('tab') || '').trim().toLowerCase();
      if (view === 'home') return { kind: 'navigate', route: '/main/home' };
      if (view === 'clipboard') return { kind: 'navigate', route: '/main/clipboard' };
      if (view === 'settings') {
        const validTabs = new Set(['general', 'account', 'security', 'shortcuts', 'diagnostics']);
        const route = validTabs.has(tab) ? `/main/settings?tab=${tab}` : '/main/settings';
        return { kind: 'navigate', route };
      }
      if (view === 'spotlight') return { kind: 'spotlight' };
      if (view === 'capture') return { kind: 'capture' };
      return null;
    }
    if (host === 'auth') {
      return { kind: 'auth_reserved', path: parsed.pathname || '/' };
    }
    return null;
  } catch {
    return null;
  }
}
