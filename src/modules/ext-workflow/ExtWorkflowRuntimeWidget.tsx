import { useEffect } from 'react';
import { useShellStore } from '@/core/state/shell-store';
import { useExtWorkflowStore } from './ext-workflow-store';

/**
 * `ext-workflow` 顶栏生命周期同步挂件（受 `enabledExtensions` 与 RBAC `approve`/`start` 门控）。
 *
 * 在线登录态自动同步一次审批工作台计数与待办托盘摘要至 `ExtensionRuntimeHub`，
 * 驱动导航轨角标、首页聚焦卡与 `tray-popover` 实时一致；不在顶栏增加额外视觉元素。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export function ExtWorkflowRuntimeWidget() {
  const authStatus = useShellStore((s) => s.authStatus);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const syncHub = useExtWorkflowStore((s) => s.syncHub);

  useEffect(() => {
    if (authStatus !== 'authenticated') {
      return;
    }
    void syncHub().catch(() => {
      // 网络波动或离线降级时不阻断主壳启动
    });
  }, [authStatus, activeProfileId, syncHub]);

  return null;
}
