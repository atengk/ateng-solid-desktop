import type { ComponentType } from 'react';

/**
 * 桌面端 7 项官方扩展单点声明式装配中心（`extension-wiring.ts`）。
 *
 * 架构不变量：
 * 1. 全部 7 项桌面扩展（desktop / workspace / notice / workflow / file / document / task-center）
 *    之间零横向依赖，仅在本文件通过 `// === EXT:<ID>:START/END ===` 围栏单点装配；
 * 2. 每个槽位均受「编译期围栏注册」与「运行态 `enabledExtensions`」双重门控；
 * 3. 纯内核运行态零假占位页，未启用或已裁剪扩展不会渲染任何空路由或死入口。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export const DESKTOP_EXTENSION_IDS = [
  'desktop',
  'workspace',
  'notice',
  'workflow',
  'file',
  'document',
  'task-center',
] as const;

export type DesktopExtensionId = (typeof DESKTOP_EXTENSION_IDS)[number];

/** 槽位 1：左侧 64px 主导航轨扩展入口 */
export interface ExtensionNavSlot {
  id: string;
  extensionId: DesktopExtensionId;
  path: string;
  label: string;
  shortcutDigit?: number;
  order: number;
  iconName: string;
  component: ComponentType;
  badgeCount?: () => number;
}

/** 槽位 2：今日聚焦首页聚合卡片 */
export interface ExtensionFocusCardSlot {
  id: string;
  extensionId: DesktopExtensionId;
  order: number;
  component: ComponentType;
}

/** 槽位 3：Spotlight 全局命令面板检索分组提供者 */
export interface ExtensionSpotlightItem {
  id: string;
  group: string;
  title: string;
  subtitle?: string;
  badge?: string;
  onSelect: () => void | Promise<void>;
}

export interface ExtensionSpotlightProviderSlot {
  id: string;
  extensionId: DesktopExtensionId;
  order: number;
  search: (keyword: string) => Promise<ExtensionSpotlightItem[]> | ExtensionSpotlightItem[];
}

/** 槽位 4：系统托盘未读计数与最近动态 */
export interface ExtensionTrayFeedSlot {
  id: string;
  extensionId: DesktopExtensionId;
  order: number;
  getBadgeCount: () => number;
  component?: ComponentType;
}

/** 槽位 5：顶栏微标（如更新胶囊、免打扰状态）与右侧滑出抽屉（如传输与任务中心） */
export interface ExtensionTopBarWidgetSlot {
  id: string;
  extensionId: DesktopExtensionId;
  order: number;
  placement: 'topbar' | 'drawer';
  component: ComponentType;
}

/** 槽位 6：全局截屏标注覆盖窗底部扩展动作（如 ext-file 一键快传并复制外链） */
export interface CaptureActionPayload {
  pngBytes: Uint8Array;
  width: number;
  height: number;
}

export interface ExtensionCaptureActionSlot {
  id: string;
  extensionId: DesktopExtensionId;
  label: string;
  order: number;
  execute: (payload: CaptureActionPayload) => Promise<void>;
}

/** 槽位 7：设置页扩展分组面板 */
export interface ExtensionSettingsSectionSlot {
  id: string;
  extensionId: DesktopExtensionId;
  title: string;
  order: number;
  component: ComponentType;
}

/** 槽位 8：登录、登出、切环境或远程擦除时的扩展生命周期清理钩子 */
export interface ExtensionLifecycleHookSlot {
  id: string;
  extensionId: DesktopExtensionId;
  onAuthenticated?: () => Promise<void> | void;
  onSessionCleared?: () => Promise<void> | void;
}

/** 单个桌面扩展切片的完整声明式清单（全部 8 类槽位均可选） */
export interface DesktopExtensionSlice {
  readonly id: DesktopExtensionId;
  readonly navItems?: readonly ExtensionNavSlot[];
  readonly focusCards?: readonly ExtensionFocusCardSlot[];
  readonly spotlightProviders?: readonly ExtensionSpotlightProviderSlot[];
  readonly trayFeeds?: readonly ExtensionTrayFeedSlot[];
  readonly topBarWidgets?: readonly ExtensionTopBarWidgetSlot[];
  readonly captureActions?: readonly ExtensionCaptureActionSlot[];
  readonly settingsSections?: readonly ExtensionSettingsSectionSlot[];
  readonly lifecycleHooks?: readonly ExtensionLifecycleHookSlot[];
}

/** 经过双重门控解析后的运行期生效扩展视图 */
export interface ResolvedExtensionWiring {
  readonly activeExtensionIds: readonly DesktopExtensionId[];
  readonly navItems: readonly ExtensionNavSlot[];
  readonly focusCards: readonly ExtensionFocusCardSlot[];
  readonly spotlightProviders: readonly ExtensionSpotlightProviderSlot[];
  readonly trayFeeds: readonly ExtensionTrayFeedSlot[];
  readonly topBarWidgets: readonly ExtensionTopBarWidgetSlot[];
  readonly drawerWidgets: readonly ExtensionTopBarWidgetSlot[];
  readonly captureActions: readonly ExtensionCaptureActionSlot[];
  readonly settingsSections: readonly ExtensionSettingsSectionSlot[];
  readonly lifecycleHooks: readonly ExtensionLifecycleHookSlot[];
}

/**
 * 编译期静态注册的桌面扩展切片列表。
 * Spec 13C 纯内核底盘期为空数组；Spec 13D 装配各扩展切片时严密落入对应 `EXT:<ID>` 围栏内。
 */
export const REGISTERED_EXTENSION_SLICES: readonly DesktopExtensionSlice[] = [
  // === EXT:DESKTOP:START ===
  // === EXT:DESKTOP:END ===
  // === EXT:WORKSPACE:START ===
  // === EXT:WORKSPACE:END ===
  // === EXT:NOTICE:START ===
  // === EXT:NOTICE:END ===
  // === EXT:WORKFLOW:START ===
  // === EXT:WORKFLOW:END ===
  // === EXT:FILE:START ===
  // === EXT:FILE:END ===
  // === EXT:DOCUMENT:START ===
  // === EXT:DOCUMENT:END ===
  // === EXT:TASK_CENTER:START ===
  // === EXT:TASK_CENTER:END ===
];

function byOrder<T extends { order: number }>(a: T, b: T): number {
  return a.order - b.order;
}

/**
 * 将「编译期注册切片」与「后端运行态 `enabledExtensions`」取交集并按序归并 8 类槽位。
 * 纯函数设计，便于单元测试注入模拟切片验真 `0 ⇄ 7` 扩展任意组合动态收敛。
 */
export function resolveActiveExtensions(
  enabledExtensions: readonly string[],
  slices: readonly DesktopExtensionSlice[] = REGISTERED_EXTENSION_SLICES,
): ResolvedExtensionWiring {
  const enabledSet = new Set(enabledExtensions);
  const activeSlices = slices.filter((slice) => enabledSet.has(slice.id));

  const navItems = activeSlices.flatMap((s) => s.navItems ?? []).sort(byOrder);
  const focusCards = activeSlices.flatMap((s) => s.focusCards ?? []).sort(byOrder);
  const spotlightProviders = activeSlices
    .flatMap((s) => s.spotlightProviders ?? [])
    .sort(byOrder);
  const trayFeeds = activeSlices.flatMap((s) => s.trayFeeds ?? []).sort(byOrder);
  const allTopWidgets = activeSlices.flatMap((s) => s.topBarWidgets ?? []).sort(byOrder);
  const topBarWidgets = allTopWidgets.filter((w) => w.placement === 'topbar');
  const drawerWidgets = allTopWidgets.filter((w) => w.placement === 'drawer');
  const captureActions = activeSlices.flatMap((s) => s.captureActions ?? []).sort(byOrder);
  const settingsSections = activeSlices
    .flatMap((s) => s.settingsSections ?? [])
    .sort(byOrder);
  const lifecycleHooks = activeSlices.flatMap((s) => s.lifecycleHooks ?? []);

  return {
    activeExtensionIds: activeSlices.map((s) => s.id),
    navItems,
    focusCards,
    spotlightProviders,
    trayFeeds,
    topBarWidgets,
    drawerWidgets,
    captureActions,
    settingsSections,
    lifecycleHooks,
  };
}
