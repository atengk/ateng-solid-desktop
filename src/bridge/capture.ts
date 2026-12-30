import { invoke } from '@tauri-apps/api/core';
import { save as saveDialog } from '@tauri-apps/plugin-dialog';
import { isTauriRuntime, NativeCapabilityUnavailableError } from './runtime';
import type { CaptureErrorPayload, CaptureSessionMeta } from './types';

/**
 * 全局截屏与选区标注覆盖窗唯一 Tauri IPC 桥接层。
 * 冻结帧经 Tauri v2 `tauri::ipc::Response` 原始二进制 `ArrayBuffer` / `Uint8Array` 直传 Canvas，
 * 全程零临时文件落盘、零 Base64 JSON 序列化开销。
 *
 * @author Ateng
 * @since 2026-12-30
 */

/** 结构化截屏异常（区分 macOS 录屏未授权、Wayland 采集受限与常规错误） */
export class CaptureOperationError extends Error {
  readonly kind: CaptureErrorPayload['kind'];
  readonly code: string;
  readonly canOpenSystemSettings: boolean;

  constructor(payload: CaptureErrorPayload) {
    super(payload.message);
    this.name = 'CaptureOperationError';
    this.kind = payload.kind;
    this.code = payload.code;
    this.canOpenSystemSettings = payload.canOpenSystemSettings;
  }
}

export function normalizeCaptureError(error: unknown): CaptureOperationError {
  if (error instanceof CaptureOperationError) {
    return error;
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    'kind' in error &&
    'message' in error &&
    'code' in error
  ) {
    const candidate = error as CaptureErrorPayload;
    return new CaptureOperationError(candidate);
  }
  if (typeof error === 'string') {
    return new CaptureOperationError({
      kind: 'capture_failed',
      code: 'CAPTURE_FAILED',
      message: error,
      canOpenSystemSettings: false,
    });
  }
  if (error instanceof Error) {
    return new CaptureOperationError({
      kind: 'capture_failed',
      code: 'CAPTURE_FAILED',
      message: error.message,
      canOpenSystemSettings: false,
    });
  }
  return new CaptureOperationError({
    kind: 'capture_failed',
    code: 'CAPTURE_FAILED',
    message: '截屏操作失败，请稍后重试',
    canOpenSystemSettings: false,
  });
}

/** 触发当前鼠标所在显示器单屏冻结抓帧并打开 `capture-overlay` 标注覆盖窗 */
export async function startScreenCapture(): Promise<CaptureSessionMeta> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('全局截屏与选区标注');
  }
  try {
    return await invoke<CaptureSessionMeta>('capture_start');
  } catch (err) {
    throw normalizeCaptureError(err);
  }
}

/** 读取当前存活截屏会话的显示器与 DPI 元数据 */
export async function getActiveCaptureSession(): Promise<CaptureSessionMeta | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  try {
    return await invoke<CaptureSessionMeta | null>('capture_get_session');
  } catch (err) {
    throw normalizeCaptureError(err);
  }
}

/** 拉取冻结帧原始 PNG 二进制字节流（对接 Rust `tauri::ipc::Response`） */
export async function fetchCaptureFrameBytes(captureId: string): Promise<Uint8Array> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('全局截屏冻结帧读取');
  }
  try {
    const raw = await invoke<ArrayBuffer | Uint8Array | number[]>('capture_get_frame_bytes', {
      captureId,
    });
    if (raw instanceof Uint8Array) {
      return raw;
    }
    if (raw instanceof ArrayBuffer) {
      return new Uint8Array(raw);
    }
    if (Array.isArray(raw)) {
      return new Uint8Array(raw);
    }
    throw new Error('返回的冻结帧字节流格式不受支持');
  } catch (err) {
    throw normalizeCaptureError(err);
  }
}

/** 将裁剪标注后的 PNG 字节写入系统剪贴板、销毁覆盖窗并释放内存帧 */
export async function copyCapturedPngToClipboard(
  pngBytes: Uint8Array,
  captureId?: string | null,
): Promise<void> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('截屏复制进剪贴板');
  }
  try {
    await invoke<void>('capture_copy_png', {
      pngBytes: Array.from(pngBytes),
      captureId: captureId ?? null,
    });
  } catch (err) {
    throw normalizeCaptureError(err);
  }
}

function buildCaptureFilename(): string {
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
  return `solid-capture-${stamp}.png`;
}

/** 弹出系统原生保存对话框并将裁剪标注 PNG 安全落盘后销毁覆盖窗 */
export async function saveCapturedPngWithDialog(
  pngBytes: Uint8Array,
  captureId?: string | null,
): Promise<string | null> {
  if (!isTauriRuntime()) {
    throw new NativeCapabilityUnavailableError('截屏另存为 PNG');
  }
  const filePath = await saveDialog({
    title: '另存为 PNG 截图',
    defaultPath: buildCaptureFilename(),
    filters: [{ name: 'PNG 图像', extensions: ['png'] }],
  });
  if (!filePath) {
    return null;
  }
  try {
    await invoke<number>('capture_save_png', {
      filePath,
      pngBytes: Array.from(pngBytes),
      captureId: captureId ?? null,
    });
    return filePath;
  } catch (err) {
    throw normalizeCaptureError(err);
  }
}

/** 取消截屏、释放 Rust 冻结帧内存并关闭 `capture-overlay` 窗口 */
export async function cancelScreenCapture(captureId?: string | null): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>('capture_cancel', { captureId: captureId ?? null });
}

/** macOS 一键申请录屏权限并打开系统「隐私与安全性 ➔ 录屏与系统录音」设置 */
export async function openMacScreenRecordingSettings(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>('capture_open_screen_recording_settings');
}
