import type { DesktopExtensionSlice } from '@/app/extension-wiring';
import { ExtWorkspaceFocusCard } from './ExtWorkspaceFocusCard';
import { ExtWorkspaceRuntimeWidget } from './ExtWorkspaceRuntimeWidget';
import { ExtWorkspaceView } from './ExtWorkspaceView';
import { EXT_WORKSPACE_SPOTLIGHT_PROVIDER } from './ext-workspace-spotlight';
import { useExtWorkspaceStore } from './ext-workspace-store';

/**
 * `ext-workspace` 官方桌面扩展声明式切片清单。
 *
 * 权限与零耦合边界：
 * - 后端 `ext-workspace` 仅要求管理端员工登录态（`@SaCheckLogin`，零额外 RBAC 权限门槛），
 *   受编译期 `EXT:WORKSPACE` 围栏与运行期 `enabledExtensions` 双重门控；
 * - 挂载 5 类槽位：主导航轨「效率空间」（`/main/workspace`）、今日聚焦摘要卡、
 *   `Spotlight` 唯一 6 源防抖聚合检索提供者、顶栏同步守护与冲突微标、会话清理生命周期钩子。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export const EXT_WORKSPACE_SLICE: DesktopExtensionSlice = {
  id: 'workspace',
  navItems: [
    {
      id: 'ext-workspace-main',
      extensionId: 'workspace',
      path: '/main/workspace',
      label: '效率空间',
      shortcutDigit: 4,
      order: 40,
      iconName: 'notebook-pen',
      badgeKey: 'workspace',
      badgeCount: () => useExtWorkspaceStore.getState().conflictNotices.length,
      component: ExtWorkspaceView,
    },
  ],
  focusCards: [
    {
      id: 'ext-workspace-focus-card',
      extensionId: 'workspace',
      order: 40,
      component: ExtWorkspaceFocusCard,
    },
  ],
  spotlightProviders: [EXT_WORKSPACE_SPOTLIGHT_PROVIDER],
  topBarWidgets: [
    {
      id: 'ext-workspace-runtime-widget',
      extensionId: 'workspace',
      order: 40,
      placement: 'topbar',
      component: ExtWorkspaceRuntimeWidget,
    },
  ],
  lifecycleHooks: [
    {
      id: 'ext-workspace-lifecycle',
      extensionId: 'workspace',
      onSessionCleared: () => {
        useExtWorkspaceStore.getState().reset();
      },
    },
  ],
};
