import type { DesktopExtensionSlice } from '@/app/extension-wiring';
import { captureQuickSharePng } from '@/bridge';
import { ExtFileFocusCard } from './ExtFileFocusCard';
import { ExtFileRuntimeWidget } from './ExtFileRuntimeWidget';
import { ExtFileTransferDrawerTab } from './ExtFileTransferDrawerTab';
import { ExtFileWorkbenchView } from './ExtFileWorkbenchView';
import { isActiveUploadStatus, useExtFileStore } from './ext-file-store';

/**
 * `ext-file` 官方桌面扩展声明式切片清单。
 *
 * 架构与零耦合边界：
 * - 后端 `/admin/ext/file/my/**` 仅要求员工登录态（`@SaCheckLogin`，零额外 RBAC 门槛）；
 * - 与 `ext-task-center` 等其他扩展零横向导入，独立向 Core 声明：
 *   1. 主导航入口「快传与外链」（`/main/file`）；
 *   2. 今日聚焦摘要卡；
 *   3. 右侧统一「传输与任务抽屉」的「文件传输」页签（`drawerTabs`）；
 *   4. 全局截屏标注覆盖窗「快传并复制外链」动作槽位（`captureActions`）；
 *   5. 顶栏无感进度监听挂件与会话清理钩子。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export const EXT_FILE_SLICE: DesktopExtensionSlice = {
  id: 'file',
  navItems: [
    {
      id: 'ext-file-workbench',
      extensionId: 'file',
      path: '/main/file',
      label: '快传与外链',
      shortcutDigit: 5,
      order: 50,
      iconName: 'folder-up',
      badgeKey: 'file',
      badgeCount: () =>
        useExtFileStore.getState().uploadTasks.filter((t) => isActiveUploadStatus(t.status)).length,
      component: ExtFileWorkbenchView,
    },
  ],
  focusCards: [
    {
      id: 'ext-file-focus-card',
      extensionId: 'file',
      order: 50,
      component: ExtFileFocusCard,
    },
  ],
  drawerTabs: [
    {
      id: 'file',
      extensionId: 'file',
      title: '文件传输',
      order: 10,
      badgeKey: 'file',
      component: ExtFileTransferDrawerTab,
    },
  ],
  captureActions: [
    {
      id: 'ext-file-capture-quick-share',
      extensionId: 'file',
      label: '快传并复制外链',
      order: 10,
      execute: async (payload) => {
        await captureQuickSharePng(payload.pngBytes);
      },
    },
  ],
  topBarWidgets: [
    {
      id: 'ext-file-runtime-widget',
      extensionId: 'file',
      order: 50,
      placement: 'topbar',
      component: ExtFileRuntimeWidget,
    },
  ],
  lifecycleHooks: [
    {
      id: 'ext-file-lifecycle',
      extensionId: 'file',
      onSessionCleared: () => {
        useExtFileStore.getState().reset();
      },
    },
  ],
};
