/**
 * 桌面运行宿主探针与纯浏览器 28003 预览降级适配层。
 * 区分 Tauri 原生壳运行态与无 Rust 宿主时的 Vite 浏览器预览态，
 * 并在触及原生独占能力时抛出结构化异常而非未捕获崩溃。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export type RuntimeMode = 'tauri' | 'browser';

export type HostPlatform = 'macos' | 'windows' | 'linux' | 'unknown';

/**
 * 原生能力在纯浏览器预览态或受限系统环境中不可用时抛出的结构化异常。
 */
export class NativeCapabilityUnavailableError extends Error {
  readonly capability: string;

  constructor(capability: string, message?: string) {
    super(message ?? `原生桌面能力「${capability}」需在 Tauri 桌面应用中运行。`);
    this.name = 'NativeCapabilityUnavailableError';
    this.capability = capability;
  }
}

/**
 * 检测当前是否运行在 Tauri v2 原生 WebView 宿主环境内。
 */
export function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  const win = window as unknown as Record<string, unknown>;
  const internals = win.__TAURI_INTERNALS__ as { invoke?: unknown } | undefined;
  return typeof internals?.invoke === 'function' || Boolean(win.__TAURI__);
}

/**
 * 获取当前前端运行模式（Tauri 原生壳或纯浏览器预览态）。
 */
export function getRuntimeMode(): RuntimeMode {
  return isTauriRuntime() ? 'tauri' : 'browser';
}

/**
 * 基于浏览器 UA 推断宿主操作系统类型（作为 Tauri 尚未水合或浏览器预览时的兜底）。
 */
export function detectFallbackPlatform(): HostPlatform {
  if (typeof navigator === 'undefined') {
    return 'unknown';
  }
  const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase();
  if (ua.includes('mac')) {
    return 'macos';
  }
  if (ua.includes('win')) {
    return 'windows';
  }
  if (ua.includes('linux')) {
    return 'linux';
  }
  return 'unknown';
}

/**
 * 纯浏览器 28003 预览态下通过 Vite 同源代理发起相对路径请求。
 * 强制校验站内相对路径（以 `/` 开头、禁 `//` 与 `..`），与 Rust 托管网关防 SSRF 规则保持对称。
 */
export async function browserProxyFetch(
  relativePath: string,
  init?: RequestInit,
): Promise<Response> {
  if (
    !relativePath.startsWith('/') ||
    relativePath.startsWith('//') ||
    relativePath.includes('..')
  ) {
    throw new Error(`非法的站内相对请求路径：${relativePath}`);
  }
  return fetch(relativePath, init);
}
