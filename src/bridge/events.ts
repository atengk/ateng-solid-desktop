import { listen, type EventCallback, type UnlistenFn } from '@tauri-apps/api/event';
import { useEffect, useRef } from 'react';
import { isTauriRuntime } from './runtime';

/**
 * Tauri 跨窗口与原生事件监听封装层。
 * 内置 `cancelled` 异步清理守卫，彻底消除 React 19 `StrictMode` 开发态双挂载导致的重复监听与句柄泄漏。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export const SOLID_EVENTS = {
  /** Rust 单一状态真源变更广播（主题、双语、连接配置与认证态同步全窗口） */
  STATE_CHANGED: 'solid://state-changed',
  /** 单实例或系统深度链接回调广播 */
  DEEP_LINK: 'solid://deep-link',
  /** 401 单飞会话失效全局广播 */
  SESSION_EXPIRED: 'solid://session-expired',
  /** 本地剪贴板历史新增或变更广播（纯本机分发） */
  CLIPBOARD_CHANGED: 'solid://clipboard-changed',
  /** 托盘菜单、全局热键或单实例深链触发的主窗站内导航指令 */
  NAVIGATE: 'solid://navigate',
  /** Rust 扩展状态中心跨窗口角标计数与托盘轻量摘要广播 */
  EXT_BADGES_CHANGED: 'solid://ext-badges-changed',
  /** 跨窗口或站内路由分发触发滑出主窗右侧统一「传输与任务抽屉」事件 */
  DRAWER_OPEN: 'solid://drawer-open',
  /** `ext-desktop` 终端安全拦截（129009 吊销 / 129010 已擦除 / 129011 指纹限制）广播 */
  EXT_DESKTOP_SECURITY_NOTICE: 'solid://ext-desktop-security-notice',
  /** `ext-desktop` 三态更新策略快照更新广播 */
  EXT_DESKTOP_UPDATE_POLICY: 'solid://ext-desktop-update-policy',
  /** `ext-desktop` 签名热更新下载与安装进度广播 */
  EXT_DESKTOP_UPDATE_PROGRESS: 'solid://ext-desktop-update-progress',
  /** `ext-notice` 通知收件箱新推送、游标同步或系统通知点击事件广播 */
  EXT_NOTICE_UPDATED: 'solid://ext-notice-updated',
  /** `ext-notice` 单点 SSE 通道态、未读计数与免打扰偏好运行时快照广播 */
  EXT_NOTICE_STREAM_STATE: 'solid://ext-notice-stream-state',
  /** `ext-workspace` 本地隔离库双向同步完成或冲突状态变更广播 */
  EXT_WORKSPACE_SYNCED: 'solid://ext-workspace-synced',
  /** `ext-workspace` Rust 60s 待办到期提醒广播（含锁屏脱敏与无 OS 通知插件兜底） */
  EXT_WORKSPACE_DUE_REMINDER: 'solid://ext-workspace-due-reminder',
  /** `ext-file` 本地断点快传任务状态、分片进度与终态变更广播 */
  EXT_FILE_UPLOAD_UPDATED: 'solid://ext-file-upload-updated',
  /** `ext-file` 截屏标注一键快传并复制 7 天受控外链完成广播 */
  EXT_FILE_CAPTURE_SHARED: 'solid://ext-file-capture-shared',
} as const;

export type SolidEventName = (typeof SOLID_EVENTS)[keyof typeof SOLID_EVENTS];

/**
 * 订阅指定 Tauri 事件（纯浏览器预览态自动静默返回空卸载函数）。
 */
export async function listenTauriEvent<T>(
  eventName: string,
  handler: EventCallback<T>,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<T>(eventName, handler);
}

function safeUnlisten(dispose: UnlistenFn | null): void {
  if (!dispose) {
    return;
  }
  try {
    const result = dispose() as unknown;
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => {
        // 窗口销毁或测试环境清理阶段可能已卸载事件插件，忽略收尾异常
      });
    }
  } catch {
    // 忽略窗口关闭/卸载阶段的瞬态清理错误
  }
}

/**
 * React.StrictMode 安全的 Tauri 事件订阅 Hook。
 * 若组件在异步 `listen()` 解析完成前已被卸载，回调落地后立即执行 `unlisten()` 回收句柄。
 */
export function useTauriEvent<T>(
  eventName: string,
  onPayload: (payload: T) => void,
  enabled = true,
): void {
  const callbackRef = useRef(onPayload);

  useEffect(() => {
    callbackRef.current = onPayload;
  }, [onPayload]);

  useEffect(() => {
    if (!enabled || !isTauriRuntime()) {
      return;
    }

    let cancelled = false;
    let unlisten: UnlistenFn | null = null;

    void listen<T>(eventName, (event) => {
      if (!cancelled) {
        callbackRef.current(event.payload);
      }
    })
      .then((dispose) => {
        if (cancelled) {
          safeUnlisten(dispose);
        } else {
          unlisten = dispose;
        }
      })
      .catch(() => {
        // 宿主不可用或卸载中断时静默忽略
      });

    return () => {
      cancelled = true;
      if (unlisten) {
        safeUnlisten(unlisten);
        unlisten = null;
      }
    };
  }, [eventName, enabled]);
}
