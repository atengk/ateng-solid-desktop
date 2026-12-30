import type { DesktopExtensionSlice } from '@/app/extension-wiring';
import { ExtDesktopGlobalGuard } from './ExtDesktopGlobalGuard';
import { ExtDesktopMyDevicesPanel } from './ExtDesktopMyDevicesPanel';
import { ExtDesktopUpdatePill } from './ExtDesktopUpdatePill';
import { ExtDesktopUpdateSettingsSection } from './ExtDesktopUpdateSettingsSection';

/**
 * `ext-desktop` 官方桌面扩展声明式切片清单。
 *
 * 挂载槽位：
 * - `globalOverlays`：冷启动未登录态即生效的策略感知、强更阻断覆层与 `129009/129010/129011` 告知守护；
 * - `topBarWidgets`：存在可选新版本（`OPTIONAL`）时的低调顶栏更新微标；
 * - `settingsSections`：
 *   1) 内嵌「账号与设备」页的员工历史桌面终端台账与遗失设备自助擦除面板（`placement: 'account-inline'`）；
 *   2) 独立设置分栏「桌面更新与通道」面板（`stable`/`beta` 切换、检查更新与降级模式展示）。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export const EXT_DESKTOP_SLICE: DesktopExtensionSlice = {
  id: 'desktop',
  globalOverlays: [
    {
      id: 'ext-desktop-global-guard',
      extensionId: 'desktop',
      order: 10,
      component: ExtDesktopGlobalGuard,
    },
  ],
  topBarWidgets: [
    {
      id: 'ext-desktop-update-pill',
      extensionId: 'desktop',
      order: 10,
      placement: 'topbar',
      component: ExtDesktopUpdatePill,
    },
  ],
  settingsSections: [
    {
      id: 'desktop-my-devices',
      extensionId: 'desktop',
      title: '历史桌面终端与遗失自擦',
      order: 10,
      placement: 'account-inline',
      component: ExtDesktopMyDevicesPanel,
    },
    {
      id: 'desktop-updates',
      extensionId: 'desktop',
      title: '桌面更新与通道',
      order: 20,
      placement: 'tab',
      component: ExtDesktopUpdateSettingsSection,
    },
  ],
};
