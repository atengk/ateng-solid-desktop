import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import babel from '@rolldown/plugin-babel';
import tailwindcss from '@tailwindcss/vite';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';

/**
 * 从单源 `src/core/config/brand.ts` 提取静态品牌字段，在构建与开发预览阶段
 * 自动同步注入 `index.html` 的 `<title>`、首帧防闪烁主题存储键与内联 SVG Favicon。
 */
function extractBrandHtmlDefaults(): {
  shortName: string;
  appTitle: string;
  storagePrefix: string;
  primaryColorLight: string;
  markMode: string;
} {
  const brandFile = fileURLToPath(new URL('./src/core/config/brand.ts', import.meta.url));
  const raw = readFileSync(brandFile, 'utf8');
  const readString = (key: string, fallback: string): string => {
    const match = raw.match(new RegExp(`\\b${key}\\s*:\\s*(?:import\\.meta\\.env\\.[A-Z0-9_]+\\s*\\|\\|\\s*)?'([^']*)'`));
    return match?.[1]?.trim() || fallback;
  };
  return {
    shortName: readString('shortName', 'Ateng Solid'),
    appTitle: readString('appTitle', 'Ateng Solid Desktop'),
    storagePrefix: readString('storagePrefix', 'solid-desktop'),
    primaryColorLight: readString('primaryColorLight', '#1D4ED8'),
    markMode: readString('markMode', 'default'),
  };
}

function resolveBrandMonogram(shortName: string): string {
  const trimmed = shortName.trim();
  if (!trimmed) return 'S';
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length >= 2) {
    return `${tokens[0]?.[0] ?? ''}${tokens[1]?.[0] ?? ''}`.toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function buildInlineFaviconDataUri(brand: {
  shortName: string;
  primaryColorLight: string;
  markMode: string;
}): string {
  const color = /^#[0-9a-fA-F]{6}$/.test(brand.primaryColorLight)
    ? brand.primaryColorLight
    : '#1D4ED8';
  if (brand.markMode === 'default') {
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32' fill='none'><path d='M11 5H24L21 10H8L11 5Z' fill='${color}'/><path d='M9 13.5H26L23 18.5H6L9 13.5Z' fill='${color}' fill-opacity='0.8'/><path d='M7 22H28L25 27H4L7 22Z' fill='${color}' fill-opacity='0.62'/></svg>`;
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }
  const monogram = escapeHtml(resolveBrandMonogram(brand.shortName));
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32' fill='none'><rect width='32' height='32' rx='7' fill='${color}'/><text x='16' y='21' text-anchor='middle' fill='#FFFFFF' font-family='sans-serif' font-size='14' font-weight='700'>${monogram}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function createBrandHtmlSyncPlugin(envAppTitle?: string): Plugin {
  return {
    name: 'solid-desktop-brand-html-sync',
    transformIndexHtml(html) {
      const brand = extractBrandHtmlDefaults();
      const effectiveTitle = envAppTitle?.trim() || brand.appTitle;
      const themeStorageKey = `${brand.storagePrefix}:theme`;
      const faviconHref = buildInlineFaviconDataUri(brand);
      return html
        .replaceAll('__SOLID_DESKTOP_THEME_STORAGE_KEY__', themeStorageKey)
        .replaceAll('__SOLID_DESKTOP_FAVICON_HREF__', faviconHref)
        .replaceAll('__SOLID_DESKTOP_APP_TITLE__', escapeHtml(effectiveTitle));
    },
  };
}

/**
 * Vite 8 构建与开发服务器配置：
 * 锁定 ADR-0009 端口 28003（strictPort: true 对齐 Tauri devUrl），
 * 开发态经同源 /admin 与 /public 代理指向本地后端，零松动服务端 CORS。
 *
 * @author Ateng
 * @since 2026-12-30
 */
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const proxyTarget = env.VITE_PROXY_TARGET || 'http://127.0.0.1:28100';

  return {
    clearScreen: false,
    plugins: [
      createBrandHtmlSyncPlugin(env.VITE_APP_TITLE),
      react(),
      babel({
        presets: [reactCompilerPreset()],
      }),
      tailwindcss(),
    ],
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    server: {
      port: 28003,
      strictPort: true,
      host: '127.0.0.1',
      proxy: {
        '/admin': {
          target: proxyTarget,
          changeOrigin: true,
        },
        '/public': {
          target: proxyTarget,
          changeOrigin: true,
        },
      },
    },
    preview: {
      port: 28003,
      strictPort: true,
      host: '127.0.0.1',
    },
    envPrefix: ['VITE_', 'TAURI_ENV_'],
  };
});
