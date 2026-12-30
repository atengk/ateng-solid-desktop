import { fileURLToPath, URL } from 'node:url';
import babel from '@rolldown/plugin-babel';
import tailwindcss from '@tailwindcss/vite';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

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
