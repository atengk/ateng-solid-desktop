import type { ComponentType } from 'react';
// === EXT:DESKTOP:START ===
import { EXT_DESKTOP_SLICE } from '@/modules/ext-desktop';
// === EXT:DESKTOP:END ===
// === EXT:WORKSPACE:START ===
import { EXT_WORKSPACE_SLICE } from '@/modules/ext-workspace';
// === EXT:WORKSPACE:END ===
// === EXT:NOTICE:START ===
import { EXT_NOTICE_SLICE } from '@/modules/ext-notice';
// === EXT:NOTICE:END ===
// === EXT:WORKFLOW:START ===
import { EXT_WORKFLOW_SLICE } from '@/modules/ext-workflow';
// === EXT:WORKFLOW:END ===
// === EXT:FILE:START ===
import { EXT_FILE_SLICE } from '@/modules/ext-file';
// === EXT:FILE:END ===
// === EXT:DOCUMENT:START ===
import { EXT_DOCUMENT_SLICE } from '@/modules/ext-document';
// === EXT:DOCUMENT:END ===
// === EXT:TASK_CENTER:START ===
import { EXT_TASK_CENTER_SLICE } from '@/modules/ext-task-center';
// === EXT:TASK_CENTER:END ===

/**
 * 桌面端 7 项官方扩展单点声明式装配中心（`extension-wiring.ts`）。
 *
 * 架构不变量：
 * 1. 全部 7 项桌面扩展（desktop / workspace / notice / workflow / file / document / task-center）
 *    之间零横向依赖，仅在本文件通过 `// === EXT:<ID>:START/END ===` 围栏单点装配；
 * 2. 每个槽位均受「编译期围栏注册 × 运行态 `enabledExtensions` × 可选 `requiredPermissions`（支持 `*:*:*`）」
 *    三重门控，普通员工无权访问 `ext-workflow` / `ext-document` 等受限能力时自动隐藏不爆 `403`；
 * 3. `drawerTabs` 面向 Core 统一右侧「传输与任务抽屉」宿主槽，双开切 Tab、单开直出、双裁隐藏；
 * 4. 纯内核运行态零假占位页，未启用或已裁剪扩展不会渲染任何空路由或死入口。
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

/** RBAC 权限校验模式：默认 `any`（命中任一即放行），可选 `all`（须全命中） */
export type ExtensionPermissionMode = 'any' | 'all';

/** 槽位可选权限门控声明 */
export interface ExtensionPermissionGate {
  requiredPermissions?: readonly string[];
  permissionMode?: ExtensionPermissionMode;
}

/** 槽位 1：左侧 64px 主导航轨扩展入口 */
export interface ExtensionNavSlot extends ExtensionPermissionGate {
  id: string;
  extensionId: DesktopExtensionId;
  path: string;
  label: string;
  shortcutDigit?: number;
  order: number;
  iconName: string;
  component: ComponentType;
  /** 绑定 Rust `ExtensionRuntimeHub` 跨窗口角标键（默认回退 `extensionId`） */
  badgeKey?: string;
  badgeCount?: () => number;
}

/** 槽位 2：今日聚焦首页聚合卡片 */
export interface ExtensionFocusCardSlot extends ExtensionPermissionGate {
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

/** 扩展检索结构化返回值（可选附带底部温和降级提示，如服务端慢源超时） */
export interface ExtensionSpotlightSearchResult {
  items: ExtensionSpotlightItem[];
  notice?: string | null;
}

export interface ExtensionSpotlightProviderSlot extends ExtensionPermissionGate {
  id: string;
  extensionId: DesktopExtensionId;
  order: number;
  /** 可选防抖时长（毫秒），默认 0；服务端多源聚合提供者可声明 200ms */
  debounceMs?: number;
  search: (
    keyword: string,
  ) =>
    | Promise<ExtensionSpotlightItem[] | ExtensionSpotlightSearchResult>
    | ExtensionSpotlightItem[]
    | ExtensionSpotlightSearchResult;
}

/** 槽位 4：系统托盘未读计数与最近动态 */
export interface ExtensionTrayFeedSlot extends ExtensionPermissionGate {
  id: string;
  extensionId: DesktopExtensionId;
  order: number;
  /** 绑定 Rust `ExtensionRuntimeHub` 跨窗口角标键（默认回退 `extensionId`） */
  badgeKey?: string;
  getBadgeCount: () => number;
  component?: ComponentType;
}

/** 槽位 5A：顶栏微标（如更新胶囊、免打扰状态）与旧式独立抽屉挂件 */
export interface ExtensionTopBarWidgetSlot extends ExtensionPermissionGate {
  id: string;
  extensionId: DesktopExtensionId;
  order: number;
  placement: 'topbar' | 'drawer';
  component: ComponentType;
}

/** 槽位 5B：Core 统一右侧「传输与任务抽屉」结构化页签槽（实现 ext-file / ext-task-center 零横向导入） */
export interface ExtensionDrawerTabSlot extends ExtensionPermissionGate {
  id: string;
  extensionId: DesktopExtensionId;
  title: string;
  order: number;
  /** 绑定 Rust `ExtensionRuntimeHub` 跨窗口进行中计数键（默认回退 `extensionId`） */
  badgeKey?: string;
  component: ComponentType<{ focusId?: string | null }>;
}

/** 槽位 6：全局截屏标注覆盖窗底部扩展动作（如 ext-file 一键快传并复制外链） */
export interface CaptureActionPayload {
  pngBytes: Uint8Array;
  width: number;
  height: number;
}

export interface ExtensionCaptureActionSlot extends ExtensionPermissionGate {
  id: string;
  extensionId: DesktopExtensionId;
  label: string;
  order: number;
  execute: (payload: CaptureActionPayload) => Promise<void>;
}

/** 槽位 7：设置页扩展分组面板（支持独立分栏 `tab` 或内嵌至「账号与设备」`account-inline`） */
export interface ExtensionSettingsSectionSlot extends ExtensionPermissionGate {
  id: string;
  extensionId: DesktopExtensionId;
  title: string;
  order: number;
  /** 挂载位置：默认 `'tab'`（左侧设置独立分栏）；可选 `'account-inline'`（嵌入「账号与设备」页底部） */
  placement?: 'tab' | 'account-inline';
  component: ComponentType;
}

/** 槽位 8：登录、登出、切环境或远程擦除时的扩展生命周期清理钩子 */
export interface ExtensionLifecycleHookSlot {
  id: string;
  extensionId: DesktopExtensionId;
  onAuthenticated?: () => Promise<void> | void;
  onSessionCleared?: () => Promise<void> | void;
}

/** 槽位 9：全局无条件守护宿主槽（冷启动未登录态也需挂载，如 `ext-desktop` 强更阻断与擦除告知守卫） */
export interface ExtensionGlobalOverlaySlot {
  id: string;
  extensionId: DesktopExtensionId;
  order: number;
  component: ComponentType;
}

/** 单个桌面扩展切片的完整声明式清单（全部槽位均可选） */
export interface DesktopExtensionSlice extends ExtensionPermissionGate {
  readonly id: DesktopExtensionId;
  readonly navItems?: readonly ExtensionNavSlot[];
  readonly focusCards?: readonly ExtensionFocusCardSlot[];
  readonly spotlightProviders?: readonly ExtensionSpotlightProviderSlot[];
  readonly trayFeeds?: readonly ExtensionTrayFeedSlot[];
  readonly topBarWidgets?: readonly ExtensionTopBarWidgetSlot[];
  readonly drawerTabs?: readonly ExtensionDrawerTabSlot[];
  readonly captureActions?: readonly ExtensionCaptureActionSlot[];
  readonly settingsSections?: readonly ExtensionSettingsSectionSlot[];
  readonly lifecycleHooks?: readonly ExtensionLifecycleHookSlot[];
  readonly globalOverlays?: readonly ExtensionGlobalOverlaySlot[];
}

/** 经过三重门控解析后的运行期生效扩展视图 */
export interface ResolvedExtensionWiring {
  readonly activeExtensionIds: readonly DesktopExtensionId[];
  readonly navItems: readonly ExtensionNavSlot[];
  readonly focusCards: readonly ExtensionFocusCardSlot[];
  readonly spotlightProviders: readonly ExtensionSpotlightProviderSlot[];
  readonly trayFeeds: readonly ExtensionTrayFeedSlot[];
  readonly topBarWidgets: readonly ExtensionTopBarWidgetSlot[];
  readonly drawerWidgets: readonly ExtensionTopBarWidgetSlot[];
  readonly drawerTabs: readonly ExtensionDrawerTabSlot[];
  readonly captureActions: readonly ExtensionCaptureActionSlot[];
  readonly settingsSections: readonly ExtensionSettingsSectionSlot[];
  readonly accountSettingsSections: readonly ExtensionSettingsSectionSlot[];
  readonly lifecycleHooks: readonly ExtensionLifecycleHookSlot[];
  readonly globalOverlays: readonly ExtensionGlobalOverlaySlot[];
}

/**
 * 编译期静态注册的桌面扩展切片列表。
 * Spec 13D 各扩展切片装配时严密落入对应 `EXT:<ID>` 围栏内。
 */
export const REGISTERED_EXTENSION_SLICES: readonly DesktopExtensionSlice[] = [
  // === EXT:DESKTOP:START ===
  EXT_DESKTOP_SLICE,
  // === EXT:DESKTOP:END ===
  // === EXT:WORKSPACE:START ===
  EXT_WORKSPACE_SLICE,
  // === EXT:WORKSPACE:END ===
  // === EXT:NOTICE:START ===
  EXT_NOTICE_SLICE,
  // === EXT:NOTICE:END ===
  // === EXT:WORKFLOW:START ===
  EXT_WORKFLOW_SLICE,
  // === EXT:WORKFLOW:END ===
  // === EXT:FILE:START ===
  EXT_FILE_SLICE,
  // === EXT:FILE:END ===
  // === EXT:DOCUMENT:START ===
  EXT_DOCUMENT_SLICE,
  // === EXT:DOCUMENT:END ===
  // === EXT:TASK_CENTER:START ===
  EXT_TASK_CENTER_SLICE,
  // === EXT:TASK_CENTER:END ===
];

function byOrder<T extends { order: number }>(a: T, b: T): number {
  return a.order - b.order;
}

/**
 * 校验当前登录员工权限集合是否满足槽位声明的 `requiredPermissions`（支持 `*:*:*` 超管通配符）。
 */
export function hasRequiredPermissions(
  userPermissions: readonly string[],
  requiredPermissions?: readonly string[],
  mode: ExtensionPermissionMode = 'any',
): boolean {
  if (!requiredPermissions || requiredPermissions.length === 0) {
    return true;
  }
  if (userPermissions.includes('*:*:*')) {
    return true;
  }
  const owned = new Set(userPermissions);
  if (mode === 'all') {
    return requiredPermissions.every((perm) => owned.has(perm));
  }
  return requiredPermissions.some((perm) => owned.has(perm));
}

function allowSlot(
  gate: ExtensionPermissionGate,
  userPermissions: readonly string[],
): boolean {
  return hasRequiredPermissions(userPermissions, gate.requiredPermissions, gate.permissionMode);
}

/**
 * 将「编译期注册切片 × 后端运行态 `enabledExtensions` × 员工 RBAC `permissions`」三重取交集并按序归并全部槽位。
 * 纯函数设计，便于单元测试注入模拟切片验真 `0 ⇄ 7` 扩展与细粒度权限任意组合动态收敛。
 */
export function resolveActiveExtensions(
  enabledExtensions: readonly string[],
  slices: readonly DesktopExtensionSlice[] = REGISTERED_EXTENSION_SLICES,
  userPermissions: readonly string[] = [],
): ResolvedExtensionWiring {
  const enabledSet = new Set(enabledExtensions);
  const activeSlices = slices.filter(
    (slice) => enabledSet.has(slice.id) && allowSlot(slice, userPermissions),
  );

  const navItems = activeSlices
    .flatMap((s) => s.navItems ?? [])
    .filter((slot) => allowSlot(slot, userPermissions))
    .sort(byOrder);
  const focusCards = activeSlices
    .flatMap((s) => s.focusCards ?? [])
    .filter((slot) => allowSlot(slot, userPermissions))
    .sort(byOrder);
  const spotlightProviders = activeSlices
    .flatMap((s) => s.spotlightProviders ?? [])
    .filter((slot) => allowSlot(slot, userPermissions))
    .sort(byOrder);
  const trayFeeds = activeSlices
    .flatMap((s) => s.trayFeeds ?? [])
    .filter((slot) => allowSlot(slot, userPermissions))
    .sort(byOrder);
  const allTopWidgets = activeSlices
    .flatMap((s) => s.topBarWidgets ?? [])
    .filter((slot) => allowSlot(slot, userPermissions))
    .sort(byOrder);
  const topBarWidgets = allTopWidgets.filter((w) => w.placement === 'topbar');
  const drawerWidgets = allTopWidgets.filter((w) => w.placement === 'drawer');
  const drawerTabs = activeSlices
    .flatMap((s) => s.drawerTabs ?? [])
    .filter((slot) => allowSlot(slot, userPermissions))
    .sort(byOrder);
  const captureActions = activeSlices
    .flatMap((s) => s.captureActions ?? [])
    .filter((slot) => allowSlot(slot, userPermissions))
    .sort(byOrder);
  const allSettingsSections = activeSlices
    .flatMap((s) => s.settingsSections ?? [])
    .filter((slot) => allowSlot(slot, userPermissions))
    .sort(byOrder);
  const settingsSections = allSettingsSections.filter((s) => s.placement !== 'account-inline');
  const accountSettingsSections = allSettingsSections.filter(
    (s) => s.placement === 'account-inline',
  );
  const lifecycleHooks = activeSlices.flatMap((s) => s.lifecycleHooks ?? []);
  // 全局守护槽（如 ext-desktop 冷启动未登录态强更门禁与 129009/129010/129011 告知）只要该扩展被编译进包即挂载，
  // 自身内部在已登录态才受 enabledExtensions 约束发起认证心跳，避免登录前漏掉强更阻断或擦除弹窗。
  const globalOverlays = slices.flatMap((s) => s.globalOverlays ?? []).sort(byOrder);

  return {
    activeExtensionIds: activeSlices.map((s) => s.id),
    navItems,
    focusCards,
    spotlightProviders,
    trayFeeds,
    topBarWidgets,
    drawerWidgets,
    drawerTabs,
    captureActions,
    settingsSections,
    accountSettingsSections,
    lifecycleHooks,
    globalOverlays,
  };
}
