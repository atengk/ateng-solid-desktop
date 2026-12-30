import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime, NativeCapabilityUnavailableError } from './runtime';
import { getShellSnapshot } from './shell';
import {
  normalizeDesktopApiError,
  type ClipboardItemVO,
  type ClipboardListResponse,
  type ClipboardQueryInput,
  type ShellSnapshot,
} from './types';

/**
 * 纯本地零上云剪贴板历史管理器的唯一 Tauri IPC 桥接封装。
 * 纯浏览器预览态优雅降级不抛未捕获异常，原生桌面态全部路由至当前 `ScopedLocalVault`。
 *
 * @author Ateng
 * @since 2026-12-30
 */

/** 查询当前隔离库剪贴板历史（支持中文 FTS5 trigram 与 1~2 字符短词混合检索） */
export async function listClipboardHistory(
  query?: ClipboardQueryInput,
): Promise<ClipboardListResponse> {
  if (!isTauriRuntime()) {
    return { items: [], totalCount: 0, paused: false };
  }
  try {
    return await invoke<ClipboardListResponse>('clipboard_list', { query: query ?? null });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 切换单条剪贴板历史置顶状态（置顶项豁免 500 条 FIFO 自动淘汰） */
export async function toggleClipboardPin(id: string, pinned: boolean): Promise<ClipboardItemVO> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('本地剪贴板历史');
  }
  try {
    return await invoke<ClipboardItemVO>('clipboard_toggle_pin', { id, pinned });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 删除单条剪贴板历史并物理清理孤儿图片缓存 */
export async function deleteClipboardItem(id: string): Promise<boolean> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('本地剪贴板历史');
  }
  try {
    return await invoke<boolean>('clipboard_delete_item', { id });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 清空当前隔离库全部剪贴板历史并同步清空 `clipboard_blobs/` */
export async function clearClipboardHistory(): Promise<number> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('本地剪贴板历史');
  }
  try {
    return await invoke<number>('clipboard_clear_all');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 一键切换剪贴板隐私暂停记录状态并广播至全部窗口 */
export async function setClipboardPaused(paused: boolean): Promise<ShellSnapshot> {
  if (!isTauriRuntime()) {
    const base = await getShellSnapshot();
    return { ...base, clipboardPaused: paused };
  }
  try {
    return await invoke<ShellSnapshot>('clipboard_set_paused', { paused });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 将指定剪贴板历史条目（文本/代码/图片）一键回写系统剪贴板并登记一次性防重入豁免 */
export async function writeClipboardItemToSystem(id: string): Promise<void> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('本地剪贴板回写');
  }
  try {
    await invoke<void>('clipboard_write_item', { id });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

/** 按需读取当前隔离库内图片条目的 Base64 PNG Data URL 预览 */
export async function readClipboardImageDataUrl(id: string): Promise<string> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('本地剪贴板图片预览');
  }
  try {
    return await invoke<string>('clipboard_read_image_data_url', { id });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}
