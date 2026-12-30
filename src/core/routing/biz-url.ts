import type { DesktopExtensionId } from '@/app/extension-wiring';
import {
  buildSafeWebAdminBookmarkUrl,
  focusMainWindow,
  openMainDrawer,
  openSafeExternalUrl,
} from '@/bridge';

/**
 * Core 层统一「桌面站内路由分发（Desktop BizUrl Dispatch）」路由器。
 *
 * 架构不变量：
 * 1. 与后端 `ExtNoticeContextSupport#validateAndNormalizeBizUrl` 保持 1:1 校验基线：
 *    仅允许单斜杠开头的安全站内路径及可选简单查询串 `?k=v`（键/值仅 `[a-zA-Z0-9._-]+`，总长 `<= 255`），
 *    严禁外链协议头、`//`、`..`、`\`、`:`、`#`、空白控制字符或认证令牌字段；
 * 2. 命中桌面端已激活且有权的扩展视图时，优先唤醒聚焦主窗直达桌面目标页或右侧统一抽屉；
 * 3. 未启用对应桌面扩展或属于 Web 后台专属治理页（如 `/system/**`）时，安全外跳配套 Web 后台（严禁拼 `satoken-admin`）。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const MAX_BIZ_URL_LENGTH = 255;
const SAFE_QUERY_TOKEN_REGEX = /^[a-zA-Z0-9._-]+$/;
const SAFE_PATH_REGEX = /^\/[a-zA-Z0-9/_-]*$/;

export interface BizUrlValidationResult {
  valid: boolean;
  normalized: string | null;
  pathname: string | null;
  search: string;
  params: URLSearchParams;
  reason?: string;
}

export type ResolvedBizUrlTarget =
  | {
      kind: 'desktop-route';
      extensionId: DesktopExtensionId;
      route: string;
    }
  | {
      kind: 'desktop-drawer';
      extensionId: DesktopExtensionId;
      tabId: string;
      focusId: string | null;
    }
  | {
      kind: 'web-admin';
      path: string;
    };

export interface DispatchBizUrlOptions {
  activeExtensionIds: readonly string[];
  webAdminUrl?: string | null;
  /** 在主窗内调用时直接传入 React Router `navigate`，在浮窗（Spotlight / TrayPopover）调用时可省略由 Rust 聚焦主窗跳转 */
  navigateMain?: (route: string) => void | Promise<void>;
  /** 在主窗内调用时直接打开本地抽屉状态，在浮窗调用时可省略由 Rust 广播 `solid://drawer-open` */
  openDrawerInMain?: (tabId: string, focusId?: string | null) => void;
}

function hasControlOrWhitespace(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || /\s/.test(text[i]!)) {
      return true;
    }
  }
  return false;
}

/**
 * 校验并解析后端产出的 `bizUrl`（通知、审批、全局检索共用唯一安全入口）。
 */
export function validateAndNormalizeBizUrl(rawBizUrl?: string | null): BizUrlValidationResult {
  const emptyParams = new URLSearchParams();
  const trimmed = typeof rawBizUrl === 'string' ? rawBizUrl.trim() : '';
  if (!trimmed) {
    return { valid: false, normalized: null, pathname: null, search: '', params: emptyParams, reason: '跳转路径不能为空' };
  }
  if (trimmed.length > MAX_BIZ_URL_LENGTH) {
    return {
      valid: false,
      normalized: null,
      pathname: null,
      search: '',
      params: emptyParams,
      reason: `跳转路径长度不能超过 ${MAX_BIZ_URL_LENGTH} 字符`,
    };
  }
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    trimmed.includes(':') ||
    trimmed.includes('#') ||
    hasControlOrWhitespace(trimmed)
  ) {
    return {
      valid: false,
      normalized: null,
      pathname: null,
      search: '',
      params: emptyParams,
      reason: '仅允许单斜杠开头的安全站内路径，已拦截非法协议或穿越字符',
    };
  }

  const lower = trimmed.toLowerCase();
  if (lower.includes('satoken-admin') || lower.includes('token=')) {
    return {
      valid: false,
      normalized: null,
      pathname: null,
      search: '',
      params: emptyParams,
      reason: '严禁在跳转路径中携带认证令牌参数',
    };
  }

  const qIndex = trimmed.indexOf('?');
  const rawPath = qIndex === -1 ? trimmed : trimmed.slice(0, qIndex);
  const rawQuery = qIndex === -1 ? '' : trimmed.slice(qIndex + 1);

  if (!SAFE_PATH_REGEX.test(rawPath)) {
    return {
      valid: false,
      normalized: null,
      pathname: null,
      search: '',
      params: emptyParams,
      reason: '站内路径包含非法字符',
    };
  }

  const params = new URLSearchParams();
  if (qIndex !== -1) {
    if (!rawQuery || rawQuery.includes('?')) {
      return {
        valid: false,
        normalized: null,
        pathname: null,
        search: '',
        params: emptyParams,
        reason: '查询参数格式非法',
      };
    }
    const pairs = rawQuery.split('&');
    for (const pair of pairs) {
      const eqIndex = pair.indexOf('=');
      if (eqIndex <= 0 || eqIndex === pair.length - 1) {
        return {
          valid: false,
          normalized: null,
          pathname: null,
          search: '',
          params: emptyParams,
          reason: '查询参数必须为完整的 key=value 键值对',
        };
      }
      const key = pair.slice(0, eqIndex);
      const val = pair.slice(eqIndex + 1);
      if (!SAFE_QUERY_TOKEN_REGEX.test(key) || !SAFE_QUERY_TOKEN_REGEX.test(val)) {
        return {
          valid: false,
          normalized: null,
          pathname: null,
          search: '',
          params: emptyParams,
          reason: '查询参数键值仅允许字母、数字及 . _ - 字符',
        };
      }
      params.append(key, val);
    }
  }

  const search = params.toString();
  const normalized = search ? `${rawPath}?${search}` : rawPath;
  return { valid: true, normalized, pathname: rawPath, search, params };
}

interface DesktopRouteMapping {
  prefix: string;
  extensionId: DesktopExtensionId;
  desktopRoute: string;
  extraQuery?: Record<string, string>;
}

const DESKTOP_ROUTE_MAPPINGS: readonly DesktopRouteMapping[] = [
  { prefix: '/ext/notice', extensionId: 'notice', desktopRoute: '/main/inbox' },
  { prefix: '/ext/workflow', extensionId: 'workflow', desktopRoute: '/main/workflow' },
  {
    prefix: '/ext/workspace/directory',
    extensionId: 'workspace',
    desktopRoute: '/main/workspace',
    extraQuery: { tab: 'directory' },
  },
  { prefix: '/ext/workspace', extensionId: 'workspace', desktopRoute: '/main/workspace' },
  { prefix: '/ext/file', extensionId: 'file', desktopRoute: '/main/file' },
  { prefix: '/ext/document', extensionId: 'document', desktopRoute: '/main/document' },
];

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * 将合法 `bizUrl` 按当前已激活且有权的桌面扩展集合解析为最终落点。
 */
export function resolveBizUrlTarget(
  rawBizUrl: string,
  activeExtensionIds: readonly string[],
): ResolvedBizUrlTarget {
  const checked = validateAndNormalizeBizUrl(rawBizUrl);
  if (!checked.valid || !checked.normalized || !checked.pathname) {
    throw new Error(checked.reason || '非法的站内跳转路径');
  }

  const activeSet = new Set(activeExtensionIds);

  // 1. 异步任务中心在桌面端落入右侧统一「传输与任务抽屉」
  if (matchesPrefix(checked.pathname, '/ext/task-center') && activeSet.has('task-center')) {
    return {
      kind: 'desktop-drawer',
      extensionId: 'task-center',
      tabId: 'task-center',
      focusId: checked.params.get('taskId'),
    };
  }

  // 2. 命中桌面端已激活且有权的扩展主视图
  for (const mapping of DESKTOP_ROUTE_MAPPINGS) {
    if (matchesPrefix(checked.pathname, mapping.prefix) && activeSet.has(mapping.extensionId)) {
      const mergedParams = new URLSearchParams(checked.params);
      if (mapping.extraQuery) {
        for (const [k, v] of Object.entries(mapping.extraQuery)) {
          if (!mergedParams.has(k)) {
            mergedParams.set(k, v);
          }
        }
      }
      const queryStr = mergedParams.toString();
      return {
        kind: 'desktop-route',
        extensionId: mapping.extensionId,
        route: queryStr ? `${mapping.desktopRoute}?${queryStr}` : mapping.desktopRoute,
      };
    }
  }

  // 3. 未启用对应桌面扩展或 Web 后台专属路由：降级外跳配套 Web 后台
  return {
    kind: 'web-admin',
    path: checked.normalized,
  };
}

/**
 * 执行统一的桌面站内路由分发：已启扩展直达桌面对应视图/抽屉，未启用或管理页安全外跳 Web 后台。
 */
export async function dispatchBizUrl(
  rawBizUrl: string,
  options: DispatchBizUrlOptions,
): Promise<ResolvedBizUrlTarget> {
  const target = resolveBizUrlTarget(rawBizUrl, options.activeExtensionIds);

  if (target.kind === 'desktop-route') {
    if (options.navigateMain) {
      await options.navigateMain(target.route);
    } else {
      await focusMainWindow(target.route);
    }
    return target;
  }

  if (target.kind === 'desktop-drawer') {
    if (options.openDrawerInMain) {
      options.openDrawerInMain(target.tabId, target.focusId);
    } else {
      await openMainDrawer(target.tabId, target.focusId);
    }
    return target;
  }

  const base = (options.webAdminUrl || '').trim();
  if (!base) {
    throw new Error('未配置配套 Web 后台地址，无法在浏览器中打开该路由');
  }
  const safeExternalUrl = buildSafeWebAdminBookmarkUrl(base, target.path);
  await openSafeExternalUrl(safeExternalUrl);
  return target;
}
