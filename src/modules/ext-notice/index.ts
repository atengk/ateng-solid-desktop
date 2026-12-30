import type { DesktopExtensionSlice } from '@/app/extension-wiring';
import { ExtNoticeFocusCard } from './ExtNoticeFocusCard';
import { ExtNoticeInboxView } from './ExtNoticeInboxView';
import { ExtNoticeRuntimeWidget } from './ExtNoticeRuntimeWidget';
import { useExtNoticeStore } from './ext-notice-store';

/**
 * `ext-notice` 官方桌面扩展声明式切片清单。
 *
 * 挂载槽位：
 * - `navItems`：左侧 64px 主导航轨「收件箱」入口（`/main/inbox`，绑定 `ExtensionRuntimeHub` `notice` 未读角标）；
 * - `focusCards`：今日聚焦首页「站内通知收件箱」聚合摘要卡；
 * - `trayFeeds`：系统托盘贴靠弹层未读计数与最近动态摘要槽；
 * - `topBarWidgets`：单点 SSE 生命周期守护、通知点击 `bizUrl` 路由分发及低压免打扰/轮询降级微标；
 * - `lifecycleHooks`：会话失效/登出时中止 Rust SSE 长连接并清空内存镜像。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export const EXT_NOTICE_SLICE: DesktopExtensionSlice = {
  id: 'notice',
  navItems: [
    {
      id: 'ext-notice-inbox',
      extensionId: 'notice',
      path: '/main/inbox',
      label: '收件箱',
      shortcutDigit: 2,
      order: 20,
      iconName: 'bell',
      badgeKey: 'notice',
      badgeCount: () => useExtNoticeStore.getState().unreadCount,
      component: ExtNoticeInboxView,
    },
  ],
  focusCards: [
    {
      id: 'ext-notice-focus-card',
      extensionId: 'notice',
      order: 20,
      component: ExtNoticeFocusCard,
    },
  ],
  trayFeeds: [
    {
      id: 'ext-notice-tray-feed',
      extensionId: 'notice',
      order: 20,
      badgeKey: 'notice',
      getBadgeCount: () => useExtNoticeStore.getState().unreadCount,
    },
  ],
  topBarWidgets: [
    {
      id: 'ext-notice-runtime-widget',
      extensionId: 'notice',
      order: 20,
      placement: 'topbar',
      component: ExtNoticeRuntimeWidget,
    },
  ],
  lifecycleHooks: [
    {
      id: 'ext-notice-lifecycle',
      extensionId: 'notice',
      onSessionCleared: async () => {
        await useExtNoticeStore.getState().stopStream();
        useExtNoticeStore.getState().reset();
      },
    },
  ],
};
