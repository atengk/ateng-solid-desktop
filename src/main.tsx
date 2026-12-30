import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '@/app/App';
import { BRAND_CONFIG } from '@/core/config/brand';
import './styles/index.css';

/**
 * React 19 桌面端渲染入口。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error(`未找到 #root 挂载节点，无法启动 ${BRAND_CONFIG.appTitle}。`);
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
