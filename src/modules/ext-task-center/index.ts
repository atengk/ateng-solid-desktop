import type { DesktopExtensionSlice } from '@/app/extension-wiring';
import { ExtTaskCenterDrawerTab } from './ExtTaskCenterDrawerTab';
import { ExtTaskCenterRuntimeWidget } from './ExtTaskCenterRuntimeWidget';
import { useExtTaskCenterStore } from './ext-task-center-store';

/**
 * `ext-task-center` 官方桌面扩展声明式切片清单。
 *
 * 架构与零耦合边界：
 * - 后端 `/admin/ext/task-center/my/**` 仅要求员工登录态（`@SaCheckLogin`，零额外 RBAC 门槛）；
 * - 与 `ext-file`、`ext-notice` 等扩展零横向导入，不独占左侧主导航项，仅向 Core 声明：
 *   1. 右侧统一「传输与任务抽屉」的「异步任务」页签（`drawerTabs`，`id: 'task-center'`）；
 *   2. 顶栏无感进行中任务计数与按需轻量轮询守护挂件（`topBarWidgets`）；
 *   3. 登出/切环境状态清理生命周期钩子。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export const EXT_TASK_CENTER_SLICE: DesktopExtensionSlice = {
  id: 'task-center',
  drawerTabs: [
    {
      id: 'task-center',
      extensionId: 'task-center',
      title: '异步任务',
      order: 20,
      badgeKey: 'task-center',
      component: ExtTaskCenterDrawerTab,
    },
  ],
  topBarWidgets: [
    {
      id: 'ext-task-center-runtime-widget',
      extensionId: 'task-center',
      order: 60,
      placement: 'topbar',
      component: ExtTaskCenterRuntimeWidget,
    },
  ],
  lifecycleHooks: [
    {
      id: 'ext-task-center-lifecycle',
      extensionId: 'task-center',
      onSessionCleared: () => {
        useExtTaskCenterStore.getState().reset();
      },
    },
  ],
};
