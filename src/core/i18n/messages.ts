/**
 * 桌面工作台轻量静态双语词典（zh-CN / en-US）。
 * 覆盖纯内核最小主窗壳、三态外观与双语切换、纯内核常驻视图与浏览器降级提示文案。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export type LocaleMode = 'system' | 'zh-CN' | 'en-US';
export type EffectiveLocale = 'zh-CN' | 'en-US';

export const ZH_CN_MESSAGES = {
  'app.name': 'Ateng Solid Desktop',
  'app.tagline': '企业员工跨平台桌面效率工作台',
  'nav.home': '聚焦',
  'nav.clipboard': '剪贴板',
  'nav.settings': '设置',
  'nav.webAdmin': 'Web后台',
  'titlebar.browserPreview': '浏览器预览态 (28003)',
  'titlebar.tauriNative': 'Tauri 原生壳',
  'titlebar.pureKernelBadge': '纯内核常驻态',
  'titlebar.extensionsCount': '已挂载扩展',
  'titlebar.minimize': '最小化',
  'titlebar.maximize': '最大化',
  'titlebar.restore': '还原窗口',
  'titlebar.close': '关闭窗口',
  'home.title': '今日聚焦',
  'home.subtitle': '纯内核常驻态已就绪：零扩展依赖可独立运行，支持按需零耦合装配 7 项企业扩展。',
  'home.runtimeCardTitle': '运行宿主与环境基线',
  'home.runtimeModeLabel': '运行形态',
  'home.platformLabel': '操作系统',
  'home.schemeLabel': '深度链接协议',
  'home.extensionsLabel': '已点亮扩展切片',
  'home.pureKernelHint':
    '当前未启用任何可选业务扩展，主导航轨已自动收敛为 3 项纯内核常驻入口（聚焦 / 剪贴板 / 设置），无假占位页。',
  'home.browserFallbackNotice':
    '当前运行在纯浏览器 28003 预览态（通过 Vite /admin 代理联调），托盘、全局热键、截屏与本地密钥环等原生能力需在 Tauri 桌面窗口内启用。',
  'home.openWebAdmin': '在系统浏览器中打开 Web 后台',
  'home.openWebAdminNoUrl': '尚未配置配套 Web 后台地址，请在连接配置或环境变量中补充。',
  'clipboard.title': '本地剪贴板历史',
  'clipboard.subtitle': '纯本地零上云剪贴板历史归属当前离线隔离库，严禁自动同步至云端。',
  'clipboard.emptyHint': '当前处于最小原生壳阶段，后台低功耗监控与中文 FTS5 检索将在剪贴板切片接入后启用。',
  'settings.title': '系统设置',
  'settings.subtitle': '外观与语言变更由 Rust 状态真源统一广播至所有存活窗口。',
  'settings.themeSection': '外观主题 (--solid-desktop-*)',
  'settings.themeSystem': '跟随系统',
  'settings.themeSystemLight': '跟随系统（当前浅色）',
  'settings.themeSystemDark': '跟随系统（当前深色）',
  'settings.themeLight': '浅色模式',
  'settings.themeDark': '深色模式',
  'settings.localeSection': '界面语言',
  'settings.localeSystem': '跟随系统',
  'settings.localeZh': '简体中文 (zh-CN)',
  'settings.localeEn': 'English (en-US)',
  'settings.versionSection': '版本与工程标识',
  'window.spotlightPlaceholder': '全局命令面板浮窗（预热路由就绪）',
  'window.trayPlaceholder': '系统托盘贴靠弹层（预热路由就绪）',
  'window.capturePlaceholder': '截屏选区标注覆盖窗（按需路由就绪）',
} as const;

export type MessageKey = keyof typeof ZH_CN_MESSAGES;

export const EN_US_MESSAGES: Record<MessageKey, string> = {
  'app.name': 'Ateng Solid Desktop',
  'app.tagline': 'Enterprise Employee Desktop Efficiency Companion',
  'nav.home': 'Focus',
  'nav.clipboard': 'Clipboard',
  'nav.settings': 'Settings',
  'nav.webAdmin': 'Web Admin',
  'titlebar.browserPreview': 'Browser Preview (28003)',
  'titlebar.tauriNative': 'Tauri Native',
  'titlebar.pureKernelBadge': 'Pure-Kernel Mode',
  'titlebar.extensionsCount': 'Active Extensions',
  'titlebar.minimize': 'Minimize',
  'titlebar.maximize': 'Maximize',
  'titlebar.restore': 'Restore',
  'titlebar.close': 'Close',
  'home.title': 'Today Focus',
  'home.subtitle':
    'Pure-Kernel Mode is active: runs standalone with zero optional extensions and supports decoupled mounting of 7 enterprise slices.',
  'home.runtimeCardTitle': 'Host Runtime & Baseline',
  'home.runtimeModeLabel': 'Runtime Mode',
  'home.platformLabel': 'Platform',
  'home.schemeLabel': 'URL Scheme',
  'home.extensionsLabel': 'Active Extension Slices',
  'home.pureKernelHint':
    'No optional extensions are enabled; navigation cleanly converges to 3 permanent core entries (Focus / Clipboard / Settings) with zero fake placeholders.',
  'home.browserFallbackNotice':
    'Running in browser preview mode (port 28003 via Vite /admin proxy). Native capabilities such as tray, global shortcuts, capture, and keychain require the Tauri desktop shell.',
  'home.openWebAdmin': 'Open Web Admin in Default Browser',
  'home.openWebAdminNoUrl':
    'Web Admin URL is not configured yet. Provide it in Connection Profile or environment settings.',
  'clipboard.title': 'Local Clipboard History',
  'clipboard.subtitle':
    'Local-only clipboard history scoped to the current local vault. Never synced to the cloud.',
  'clipboard.emptyHint':
    'Minimal shell baseline ready. Low-power background watcher and FTS5 search will attach in the clipboard slice.',
  'settings.title': 'Settings',
  'settings.subtitle':
    'Theme and locale preferences are broadcast from the Rust single source of truth to all live windows.',
  'settings.themeSection': 'Appearance (--solid-desktop-*)',
  'settings.themeSystem': 'System',
  'settings.themeSystemLight': 'System (Currently Light)',
  'settings.themeSystemDark': 'System (Currently Dark)',
  'settings.themeLight': 'Light',
  'settings.themeDark': 'Dark',
  'settings.localeSection': 'Language',
  'settings.localeSystem': 'System',
  'settings.localeZh': '简体中文 (zh-CN)',
  'settings.localeEn': 'English (en-US)',
  'settings.versionSection': 'Version & Identifiers',
  'window.spotlightPlaceholder': 'Spotlight Command Palette (pre-warmed route ready)',
  'window.trayPlaceholder': 'System Tray Popover (pre-warmed route ready)',
  'window.capturePlaceholder': 'Capture Overlay Window (on-demand route ready)',
};

export const MESSAGE_CATALOG: Record<EffectiveLocale, Record<MessageKey, string>> = {
  'zh-CN': ZH_CN_MESSAGES,
  'en-US': EN_US_MESSAGES,
};
