import { invoke } from '@tauri-apps/api/core';
import {
  disable as disableAutostart,
  enable as enableAutostart,
  isEnabled as isAutostartEnabled,
} from '@tauri-apps/plugin-autostart';
import { save as saveDialog } from '@tauri-apps/plugin-dialog';
import { BRAND_CONFIG } from '@/core/config/brand';
import { gatewayRequest, logoutDesktopSession } from './gateway';
import { isTauriRuntime, NativeCapabilityUnavailableError } from './runtime';
import { getShellSnapshot } from './shell';
import {
  normalizeDesktopApiError,
  type CloseBehavior,
  type DiagnosticsExportResult,
  type IdleLockMinutes,
  type OnlineSessionVO,
  type PersonalProfileVO,
  type PinUnlockResponse,
  type ShellSnapshot,
} from './types';

/**
 * 桌面个人安全自服务（个人摘要/改密/在线终端自管）、常规偏好（开机自启/关闭行为）、
 * 本机 6 位离线 PIN 锁屏与一键脱敏诊断包导出的唯一桥接封装。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const BROWSER_CLOSE_BEHAVIOR_KEY = `${BRAND_CONFIG.storagePrefix}:close-behavior`;
const BROWSER_IDLE_LOCK_KEY = `${BRAND_CONFIG.storagePrefix}:idle-lock`;

/** 更新主窗口关闭按钮默认行为 */
export async function setCloseBehaviorPreference(
  closeBehavior: CloseBehavior,
): Promise<ShellSnapshot> {
  if (!isTauriRuntime()) {
    try {
      localStorage.setItem(BROWSER_CLOSE_BEHAVIOR_KEY, closeBehavior);
    } catch {
      // ignore
    }
    const base = await getShellSnapshot();
    return { ...base, closeBehavior };
  }
  try {
    return await invoke<ShellSnapshot>('shell_set_close_behavior', { closeBehavior });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 更新闲置自动锁屏阈值（0=关闭 / 5 / 15 / 30 分钟） */
export async function setIdleLockMinutesPreference(
  minutes: IdleLockMinutes,
): Promise<ShellSnapshot> {
  if (!isTauriRuntime()) {
    try {
      localStorage.setItem(BROWSER_IDLE_LOCK_KEY, String(minutes));
    } catch {
      // ignore
    }
    const base = await getShellSnapshot();
    return { ...base, idleLockMinutes: minutes };
  }
  try {
    return await invoke<ShellSnapshot>('shell_set_idle_lock_minutes', { minutes });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 查询系统开机自启状态（浏览器预览态返回 false） */
export async function queryAutostartEnabled(): Promise<boolean> {
  if (!isTauriRuntime()) {
    return false;
  }
  try {
    return await isAutostartEnabled();
  } catch {
    return false;
  }
}

/** 开启或关闭系统开机自启 */
export async function toggleAutostartEnabled(enabled: boolean): Promise<boolean> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('开机自启');
  }
  try {
    if (enabled) {
      await enableAutostart();
    } else {
      await disableAutostart();
    }
    return await isAutostartEnabled();
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 拉取当前登录员工个人中心完整资料摘要 `GET /admin/auth/profile` */
export async function fetchPersonalProfile(): Promise<PersonalProfileVO> {
  return gatewayRequest<PersonalProfileVO>('GET', '/admin/auth/profile');
}

/** 自助修改登录密码 `PUT /admin/auth/password`（成功后自动清理本地会话退回登录页） */
export async function updateAccountPassword(
  oldPassword: string,
  newPassword: string,
): Promise<ShellSnapshot> {
  if (!isTauriRuntime()) {
    await gatewayRequest<void>('PUT', '/admin/auth/password', {
      body: { oldPassword, newPassword },
    });
    return logoutDesktopSession();
  }
  try {
    return await invoke<ShellSnapshot>('auth_update_password', {
      oldPassword,
      newPassword,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 拉取当前员工名下全部活跃在线终端 `GET /admin/auth/profile/sessions` */
export async function listPersonalSessions(): Promise<OnlineSessionVO[]> {
  const rows = await gatewayRequest<OnlineSessionVO[]>('GET', '/admin/auth/profile/sessions');
  return Array.isArray(rows) ? rows : [];
}

/** 精准下线本人名下的指定其他在线设备 `DELETE /admin/auth/profile/sessions/{sessionId}` */
export async function kickoutPersonalSession(sessionId: string): Promise<void> {
  await gatewayRequest<void>(
    'DELETE',
    `/admin/auth/profile/sessions/${encodeURIComponent(sessionId)}`,
  );
}

/** 开启或修改 6 位本机离线快捷 PIN */
export async function configurePinLock(
  currentPin: string | null,
  newPin: string,
): Promise<ShellSnapshot> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('本机离线 PIN 锁屏');
  }
  try {
    return await invoke<ShellSnapshot>('pin_configure', {
      currentPin,
      newPin,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 核验当前 6 位 PIN 后关闭本机快捷 PIN 锁屏 */
export async function disablePinLock(currentPin: string): Promise<ShellSnapshot> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('本机离线 PIN 锁屏');
  }
  try {
    return await invoke<ShellSnapshot>('pin_disable', { currentPin });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 立即上锁（同步广播所有存活窗口进入遮蔽态） */
export async function lockScreenNow(): Promise<ShellSnapshot> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('本机离线 PIN 锁屏');
  }
  try {
    return await invoke<ShellSnapshot>('pin_lock_now');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 离线核验 6 位 PIN 解锁（连错 5 次清空令牌与 PIN 退回登录页并保留隔离库） */
export async function unlockWithPin(pin: string): Promise<PinUnlockResponse> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('本机离线 PIN 锁屏');
  }
  try {
    return await invoke<PinUnlockResponse>('pin_unlock', { pin });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 锁屏覆层「忘记 PIN？重新登录并重置」逃生口 */
export async function forgotPinReset(): Promise<ShellSnapshot> {
  if (!isTauriRuntime()) {
    return logoutDesktopSession();
  }
  try {
    return await invoke<ShellSnapshot>('pin_forgot_reset');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

function buildDiagnosticsFilename(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
  return `${BRAND_CONFIG.storagePrefix}-diag-${stamp}.zip`;
}

/** 一键弹出系统原生保存窗口并导出脱敏诊断排障包（`.zip`） */
export async function exportDiagnosticsZip(): Promise<DiagnosticsExportResult | null> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('一键导出脱敏诊断包');
  }
  const filePath = await saveDialog({
    title: '导出脱敏诊断排障包',
    defaultPath: buildDiagnosticsFilename(),
    filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }],
  });
  if (!filePath) {
    return null;
  }
  try {
    return await invoke<DiagnosticsExportResult>('diagnostics_export_zip', { filePath });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}
