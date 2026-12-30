/**
 * 前端品牌单源配置与运行期环境基线。
 * 统一承载展示名称、四域标识、品牌主标三态与默认服务端/Web 后台地址，
 * 供视觉组件、本地存储键前缀及未来脚手架脱壳引擎单点改写。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export type BrandMarkMode = 'default' | 'monogram' | 'custom';

export interface BrandConfig {
  /** 应用简短品牌名 */
  readonly shortName: string;
  /** 窗口与页面主标题 */
  readonly appTitle: string;
  /** Tauri 应用唯一 Reverse-DNS 标识 */
  readonly identifier: string;
  /** 本地非敏感偏好与浏览器存储键前缀 */
  readonly storagePrefix: string;
  /** 自定义深度链接协议头（不含 ://） */
  readonly urlScheme: string;
  /** 品牌主标展示形态（默认几何 / 首字母徽标 / 自定义图标） */
  readonly markMode: BrandMarkMode;
  /** 自定义图标地址（仅 markMode === 'custom' 时生效） */
  readonly customLogoSrc: string;
  /** 默认预置后端 API 基址（为空时生产态进入首次连接引导） */
  readonly defaultApiBaseUrl: string;
  /** 默认配套 Web 管理后台基址 */
  readonly defaultWebAdminUrl: string;
  /** Precision Slate & Cobalt 浅色品牌主色 */
  readonly primaryColorLight: string;
  /** Precision Slate & Cobalt 深色品牌主色 */
  readonly primaryColorDark: string;
}

export const BRAND_CONFIG: BrandConfig = {
  shortName: 'Ateng Solid',
  appTitle: import.meta.env.VITE_APP_TITLE || 'Ateng Solid Desktop',
  identifier: 'io.github.atengk.solid.desktop',
  storagePrefix: 'solid-desktop',
  urlScheme: 'solid-desktop',
  markMode: 'default',
  customLogoSrc: '',
  defaultApiBaseUrl: import.meta.env.VITE_DEFAULT_API_BASE_URL || '',
  defaultWebAdminUrl: import.meta.env.VITE_DEFAULT_WEB_ADMIN_URL || '',
  primaryColorLight: '#1D4ED8',
  primaryColorDark: '#3B82F6',
};
