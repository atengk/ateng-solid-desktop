import { invoke } from '@tauri-apps/api/core';
import { BRAND_CONFIG } from '@/core/config/brand';
import { gatewayRequest } from './gateway';
import { detectFallbackPlatform, isTauriRuntime } from './runtime';
import { normalizeDesktopApiError } from './types';

/**
 * `ext-desktop` 桌面终端信任治理、远程擦除闭环与双轨签名更新桥接层。
 *
 * 严格约束：
 * - Tauri 原生壳所有心跳密钥截留、三维 Keyring 写入、隔离库物理粉碎、HMAC-SHA256 签名与
 *   `tauri-plugin-updater` 验签安装均在 Rust 侧完成，前端零接触明文 `deviceSecret` 或令牌；
 * - 纯浏览器 28003 预览态直连 Vite 同源 `/admin` 与 `/public` 代理，使更新策略、个人历史桌面设备列表
 *   与自助擦除动作均可真实走查，且安装更新自动优雅降级为安全下载链接。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export type DesktopUpdateChannel = 'stable' | 'beta';

export type DesktopUpdatePolicyType = 'UP_TO_DATE' | 'OPTIONAL' | 'FORCE';

export type AutoUpdateCapabilityMode = 'native_signed_updater' | 'browser_download_fallback';

export interface UpdaterCapabilityInfo {
  mode: AutoUpdateCapabilityMode;
  hasValidPubkey: boolean;
  bundleKind: string;
  fallbackReason?: string | null;
}

export interface DesktopUpdatePolicySnapshot {
  channel: DesktopUpdateChannel;
  currentVersion: string;
  target: string;
  arch: string;
  updateType: DesktopUpdatePolicyType;
  forceUpdate: boolean;
  latestVersion?: string | null;
  minSupportedVersion?: string | null;
  releaseNotes?: string | null;
  downloadUrl?: string | null;
  publishTime?: string | null;
  capability: UpdaterCapabilityInfo;
  checkedAt: number;
}

export interface UpdateProgressPayload {
  stage: 'checking' | 'downloading' | 'verifying' | 'installed' | string;
  downloadedBytes: number;
  totalBytes?: number | null;
  version?: string | null;
  message?: string | null;
}

export type DeviceSecurityNoticeKind = 'revoked' | 'wiped' | 'already_wiped';

export interface DeviceSecurityNotice {
  kind: DeviceSecurityNoticeKind;
  code: number;
  profileId: string;
  message: string;
  reason?: string | null;
  vaultShredded: boolean;
  wipeAckSent: boolean;
  occurredAt: number;
}

export interface HeartbeatCommandOutcome {
  status: 'ACTIVE' | 'REVOKED' | 'WIPED' | 'ALREADY_WIPED' | string;
  deviceRecordId?: number | null;
  secretRotated: boolean;
  securityNotice?: DeviceSecurityNotice | null;
  updatePolicy?: DesktopUpdatePolicySnapshot | null;
}

export interface UpdateInstallOutcome {
  mode: AutoUpdateCapabilityMode;
  installed: boolean;
  restartRequired: boolean;
  installedVersion?: string | null;
  fallbackDownloadUrl?: string | null;
  message: string;
}

export interface ExtDesktopRuntimeSnapshot {
  channel: DesktopUpdateChannel;
  capability: UpdaterCapabilityInfo;
  updatePolicy?: DesktopUpdatePolicySnapshot | null;
  lastSecurityNotice?: DeviceSecurityNotice | null;
  pendingWipeAckCount: number;
}

/** 对应后端 `DesktopDeviceVO`（`GET /admin/ext/desktop/devices/my`） */
export interface DesktopDeviceVO {
  id: string;
  userId?: string | null;
  username?: string | null;
  deviceId: string;
  deviceName?: string | null;
  osType: 'WINDOWS' | 'MACOS' | 'LINUX' | string;
  osVersion?: string | null;
  arch?: string | null;
  appVersion?: string | null;
  channel?: string | null;
  trustStatus: 'ACTIVE' | 'REVOKED' | 'WIPE_PENDING' | 'WIPED' | string;
  lastIp?: string | null;
  lastHeartbeatTime?: string | null;
  revokeReason?: string | null;
  revokedBy?: string | null;
  revokedTime?: string | null;
  wipeRequestedBy?: string | null;
  wipeRequestedTime?: string | null;
  wipedAt?: string | null;
  currentDevice: boolean;
  createTime?: string | null;
  updateTime?: string | null;
}

const BROWSER_CHANNEL_KEY = `${BRAND_CONFIG.storagePrefix}:ext-desktop-channel`;

let browserLastPolicy: DesktopUpdatePolicySnapshot | null = null;
let browserLastSecurityNotice: DeviceSecurityNotice | null = null;

function readBrowserChannel(): DesktopUpdateChannel {
  try {
    const raw = localStorage.getItem(BROWSER_CHANNEL_KEY);
    return raw === 'beta' ? 'beta' : 'stable';
  } catch {
    return 'stable';
  }
}

function writeBrowserChannel(channel: DesktopUpdateChannel): void {
  try {
    localStorage.setItem(BROWSER_CHANNEL_KEY, channel);
  } catch {
    // ignore storage errors
  }
}

function browserFallbackCapability(): UpdaterCapabilityInfo {
  return {
    mode: 'browser_download_fallback',
    hasValidPubkey: false,
    bundleKind: 'browser-preview',
    fallbackReason: '纯浏览器开发预览态不支持原生签名热更新，已自动切换为安全下载链接模式。',
  };
}

function resolveBrowserTarget(): string {
  const plat = detectFallbackPlatform();
  if (plat === 'macos') return 'darwin';
  if (plat === 'linux') return 'linux';
  return 'windows';
}

/** 读取 `ext-desktop` 运行时完整快照（通道、更新能力裁决、最新策略、安全拦截通知） */
export async function getExtDesktopSnapshot(): Promise<ExtDesktopRuntimeSnapshot> {
  if (!isTauriRuntime()) {
    return {
      channel: readBrowserChannel(),
      capability: browserFallbackCapability(),
      updatePolicy: browserLastPolicy,
      lastSecurityNotice: browserLastSecurityNotice,
      pendingWipeAckCount: 0,
    };
  }
  try {
    return await invoke<ExtDesktopRuntimeSnapshot>('ext_desktop_get_snapshot');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 清除已确认阅读的最近一次安全拦截通知 */
export async function clearExtDesktopSecurityNotice(): Promise<void> {
  browserLastSecurityNotice = null;
  if (!isTauriRuntime()) {
    return;
  }
  try {
    await invoke<void>('ext_desktop_clear_security_notice');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 切换桌面端订阅更新通道（`stable` / `beta`）并复核策略 */
export async function setExtDesktopUpdateChannel(
  channel: DesktopUpdateChannel,
): Promise<ExtDesktopRuntimeSnapshot> {
  if (!isTauriRuntime()) {
    writeBrowserChannel(channel);
    await checkExtDesktopUpdatePolicy(channel).catch(() => null);
    return getExtDesktopSnapshot();
  }
  try {
    return await invoke<ExtDesktopRuntimeSnapshot>('ext_desktop_set_channel', { channel });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 匿名校验当前环境的三态更新策略（支持冷启动未登录态、切环境与切通道） */
export async function checkExtDesktopUpdatePolicy(
  channel?: DesktopUpdateChannel,
): Promise<DesktopUpdatePolicySnapshot> {
  if (!isTauriRuntime()) {
    const activeChannel = channel ?? readBrowserChannel();
    const target = resolveBrowserTarget();
    const arch = 'x86_64';
    const currentVersion = '0.1.0';
    const raw = await gatewayRequest<{
      updateType?: string;
      forceUpdate?: boolean;
      latestVersion?: string | null;
      minSupportedVersion?: string | null;
      releaseNotes?: string | null;
      downloadUrl?: string | null;
      publishTime?: string | null;
    }>(
      'GET',
      `/public/ext/desktop/updates/${activeChannel}/${target}/${arch}/${currentVersion}/policy`,
      { anonymous: true },
    );
    const normalizedType: DesktopUpdatePolicyType =
      raw?.updateType === 'FORCE'
        ? 'FORCE'
        : raw?.updateType === 'OPTIONAL'
          ? 'OPTIONAL'
          : 'UP_TO_DATE';
    const snap: DesktopUpdatePolicySnapshot = {
      channel: activeChannel,
      currentVersion,
      target,
      arch,
      updateType: normalizedType,
      forceUpdate: Boolean(raw?.forceUpdate) || normalizedType === 'FORCE',
      latestVersion: raw?.latestVersion ?? null,
      minSupportedVersion: raw?.minSupportedVersion ?? null,
      releaseNotes: raw?.releaseNotes ?? null,
      downloadUrl: raw?.downloadUrl ?? null,
      publishTime: raw?.publishTime ?? null,
      capability: browserFallbackCapability(),
      checkedAt: Math.floor(Date.now() / 1000),
    };
    browserLastPolicy = snap;
    return snap;
  }
  try {
    return await invoke<DesktopUpdatePolicySnapshot>('ext_desktop_check_update_policy', {
      channel: channel ?? null,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 触发一次认证心跳（Rust 侧截留一次性防伪密钥并驱动 `129009`/`129010`/`129011` 状态机） */
export async function triggerExtDesktopHeartbeat(): Promise<HeartbeatCommandOutcome> {
  if (!isTauriRuntime()) {
    const channel = readBrowserChannel();
    const res = await gatewayRequest<{
      deviceRecordId?: string | number;
      updateType?: string;
      forceUpdate?: boolean;
      latestVersion?: string | null;
      minSupportedVersion?: string | null;
    }>('POST', '/admin/ext/desktop/devices/heartbeat', {
      body: {
        deviceName: 'Browser Preview',
        osType: 'WINDOWS',
        osVersion: 'Browser',
        arch: 'x86_64',
        appVersion: '0.1.0',
        channel,
      },
    });
    const normalizedType: DesktopUpdatePolicyType =
      res?.updateType === 'FORCE'
        ? 'FORCE'
        : res?.updateType === 'OPTIONAL'
          ? 'OPTIONAL'
          : 'UP_TO_DATE';
    return {
      status: 'ACTIVE',
      deviceRecordId: res?.deviceRecordId ? Number(res.deviceRecordId) : null,
      secretRotated: false,
      securityNotice: null,
      updatePolicy: {
        channel,
        currentVersion: '0.1.0',
        target: resolveBrowserTarget(),
        arch: 'x86_64',
        updateType: normalizedType,
        forceUpdate: Boolean(res?.forceUpdate) || normalizedType === 'FORCE',
        latestVersion: res?.latestVersion ?? null,
        minSupportedVersion: res?.minSupportedVersion ?? null,
        releaseNotes: browserLastPolicy?.releaseNotes ?? null,
        downloadUrl: browserLastPolicy?.downloadUrl ?? null,
        publishTime: browserLastPolicy?.publishTime ?? null,
        capability: browserFallbackCapability(),
        checkedAt: Math.floor(Date.now() / 1000),
      },
    };
  }
  try {
    return await invoke<HeartbeatCommandOutcome>('ext_desktop_heartbeat');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 主动补发离线待回执 `wipe-ack` 队列 */
export async function flushExtDesktopPendingWipeAcks(): Promise<number> {
  if (!isTauriRuntime()) {
    return 0;
  }
  try {
    return await invoke<number>('ext_desktop_flush_pending_wipe_acks');
  } catch {
    return 0;
  }
}

/** 执行安装轨更新（自动按公钥与分发形态分流：原生 Ed25519 验签安装 / 安全浏览器下载降级） */
export async function installExtDesktopUpdate(): Promise<UpdateInstallOutcome> {
  if (!isTauriRuntime()) {
    const policy = browserLastPolicy ?? (await checkExtDesktopUpdatePolicy());
    return {
      mode: 'browser_download_fallback',
      installed: false,
      restartRequired: false,
      installedVersion: policy.latestVersion ?? null,
      fallbackDownloadUrl: policy.downloadUrl ?? null,
      message: '纯浏览器开发预览态不支持静默热更新，请通过浏览器安全下载安装包。',
    };
  }
  try {
    return await invoke<UpdateInstallOutcome>('ext_desktop_install_update');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 安装更新完成后立即重启应用 */
export async function relaunchExtDesktopApp(): Promise<void> {
  if (!isTauriRuntime()) {
    window.location.reload();
    return;
  }
  await invoke<void>('ext_desktop_relaunch_app');
}

/** 查询当前员工在真实归属租户下的全部历史登记桌面终端列表（`GET /admin/ext/desktop/devices/my`） */
export async function listMyDesktopDevices(): Promise<DesktopDeviceVO[]> {
  const rows = await gatewayRequest<DesktopDeviceVO[]>('GET', '/admin/ext/desktop/devices/my');
  return Array.isArray(rows) ? rows : [];
}

/** 员工对本人名下其他遗失桌面终端发起自助远程安全擦除（`POST /admin/ext/desktop/devices/my/{id}/wipe`） */
export async function wipeMyDesktopDevice(
  deviceRecordId: string,
  reason?: string,
): Promise<DesktopDeviceVO> {
  return gatewayRequest<DesktopDeviceVO>(
    'POST',
    `/admin/ext/desktop/devices/my/${encodeURIComponent(deviceRecordId)}/wipe`,
    {
      body: reason?.trim() ? { reason: reason.trim() } : {},
    },
  );
}
