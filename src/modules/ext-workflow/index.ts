import type { DesktopExtensionSlice } from '@/app/extension-wiring';
import { ExtWorkflowFocusCard } from './ExtWorkflowFocusCard';
import { ExtWorkflowRuntimeWidget } from './ExtWorkflowRuntimeWidget';
import { ExtWorkflowWorkbenchView } from './ExtWorkflowWorkbenchView';
import { useExtWorkflowStore } from './ext-workflow-store';

/**
 * `ext-workflow` 官方桌面扩展声明式切片清单。
 *
 * 权限门控不变量：
 * - 切片顶层声明 `requiredPermissions: ['ext:workflow:approve', 'ext:workflow:start']`（`permissionMode: 'any'`，兼容 `*:*:*`）；
 *   无权的普通员工自动隐藏导航入口、聚焦待办卡、托盘动态与初始化同步，零 `403` 报错；
 * - 主视图内部进一步按 `ext:workflow:approve`（待办/已办/抄送）与 `ext:workflow:start`（我发起的）精细隔离页签。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const WORKFLOW_ENTRY_PERMS = ['ext:workflow:approve', 'ext:workflow:start'] as const;

export const EXT_WORKFLOW_SLICE: DesktopExtensionSlice = {
  id: 'workflow',
  requiredPermissions: WORKFLOW_ENTRY_PERMS,
  permissionMode: 'any',
  navItems: [
    {
      id: 'ext-workflow-workbench',
      extensionId: 'workflow',
      path: '/main/workflow',
      label: '审批速办',
      shortcutDigit: 3,
      order: 30,
      iconName: 'check-square',
      badgeKey: 'workflow',
      requiredPermissions: WORKFLOW_ENTRY_PERMS,
      permissionMode: 'any',
      badgeCount: () => {
        const { todoCount, unreadCcCount } = useExtWorkflowStore.getState().counts;
        return todoCount + unreadCcCount;
      },
      component: ExtWorkflowWorkbenchView,
    },
  ],
  focusCards: [
    {
      id: 'ext-workflow-focus-card',
      extensionId: 'workflow',
      order: 30,
      requiredPermissions: WORKFLOW_ENTRY_PERMS,
      permissionMode: 'any',
      component: ExtWorkflowFocusCard,
    },
  ],
  trayFeeds: [
    {
      id: 'ext-workflow-tray-feed',
      extensionId: 'workflow',
      order: 30,
      badgeKey: 'workflow',
      requiredPermissions: WORKFLOW_ENTRY_PERMS,
      permissionMode: 'any',
      getBadgeCount: () => {
        const { todoCount, unreadCcCount } = useExtWorkflowStore.getState().counts;
        return todoCount + unreadCcCount;
      },
    },
  ],
  topBarWidgets: [
    {
      id: 'ext-workflow-runtime-widget',
      extensionId: 'workflow',
      order: 30,
      placement: 'topbar',
      requiredPermissions: WORKFLOW_ENTRY_PERMS,
      permissionMode: 'any',
      component: ExtWorkflowRuntimeWidget,
    },
  ],
  lifecycleHooks: [
    {
      id: 'ext-workflow-lifecycle',
      extensionId: 'workflow',
      onSessionCleared: () => {
        useExtWorkflowStore.getState().reset();
      },
    },
  ],
};
