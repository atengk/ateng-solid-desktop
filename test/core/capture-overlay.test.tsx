import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resolveActiveExtensions,
  type CaptureActionPayload,
  type DesktopExtensionSlice,
} from '@/app/extension-wiring';
import type { CaptureSessionMeta, ShellSnapshot } from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { CaptureOverlayView } from '@/core/views/CaptureOverlayView';
import { useShellStore } from '@/core/state/shell-store';

/**
 * 工单 #426 最高接缝离线测试：
 * 覆盖 `capture-overlay` 二进制帧字节流拉取、拖拽框选与高 DPI 像素尺寸气泡、
 * 4 项标注工具（矩形框/箭头/马赛克/文字标注）、颜色/线宽切换、撤销/重做栈、
 * Enter / 复制进剪贴板、原生对话框另存 PNG、Esc 取消释放内存帧，
 * 以及 `extension-wiring` `captureActions` 空槽零假占位与注入测试动作触发 PNG 字节回调。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const SAMPLE_PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

const SAMPLE_SESSION: CaptureSessionMeta = {
  captureId: 'cap-session-001',
  monitor: {
    monitorId: 2,
    monitorName: 'Dell U2723QE',
    x: 0,
    y: 0,
    logicalWidth: 1920,
    logicalHeight: 1080,
    physicalWidth: 3840,
    physicalHeight: 2160,
    scaleFactor: 2,
  },
  byteSize: SAMPLE_PNG_HEADER.byteLength,
  createdAt: 1_798_615_000,
};

const BASE_SNAPSHOT: ShellSnapshot = {
  themeMode: 'light',
  localeMode: 'zh-CN',
  closeBehavior: 'minimize_to_tray',
  platform: 'windows',
  arch: 'x86_64',
  appVersion: '0.1.0',
  urlScheme: BRAND_CONFIG.urlScheme,
  deviceId: 'dt-win-0123456789abcdef0123456789abcdef',
  keyringMode: 'os_native',
  activeProfileId: null,
  authStatus: 'unauthenticated',
  currentUser: null,
  pinEnabled: false,
  pinLocked: false,
  idleLockMinutes: 15,
  clipboardPaused: false,
  isDebugBuild: false,
};

function resetShellStore(): void {
  useShellStore.setState({
    initialized: false,
    runtimeMode: 'browser',
    platform: 'windows',
    arch: 'x86_64',
    appVersion: '0.1.0',
    urlScheme: BRAND_CONFIG.urlScheme,
    deviceId: 'dt-win-0123456789abcdef0123456789abcdef',
    keyringMode: 'os_native',
    keyringDegradedReason: null,
    isDebugBuild: false,
    themeMode: 'light',
    effectiveTheme: 'light',
    systemPrefersDark: false,
    localeMode: 'zh-CN',
    effectiveLocale: 'zh-CN',
    closeBehavior: 'minimize_to_tray',
    isMaximized: false,
    profiles: [],
    activeProfileId: null,
    authStatus: 'unauthenticated',
    currentUser: null,
    enabledExtensions: [],
    pinEnabled: false,
    pinLocked: false,
    idleLockMinutes: 15,
    clipboardPaused: false,
    pendingRecoveryCodes: null,
    profileModalOpen: false,
  });
}

function renderCaptureOverlay(
  extraSlices: readonly DesktopExtensionSlice[] = [],
  enabledExtensions: readonly string[] = [],
) {
  const wiring = resolveActiveExtensions(enabledExtensions, extraSlices);
  return render(
    <MemoryRouter initialEntries={['/capture-overlay?id=cap-session-001']}>
      <Routes>
        <Route
          path="/capture-overlay"
          element={<CaptureOverlayView captureActions={wiring.captureActions} />}
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe('工单 #426：capture-overlay 选区标注 Canvas、原生输出与扩展动作槽', () => {
  beforeEach(() => {
    resetShellStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('拉取二进制帧后支持拖拽框选、4 项标注工具、颜色/线宽、撤销/重做、Enter 复制与空扩展槽零假占位', async () => {
    mockWindows('capture-overlay');
    const frameSpy = vi.fn();
    const copySpy = vi.fn();

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return BASE_SNAPSHOT;
      if (cmd === 'profile_list') return { activeProfileId: null, profiles: [] };
      if (cmd === 'capture_get_session') return SAMPLE_SESSION;
      if (cmd === 'capture_get_frame_bytes') {
        frameSpy(args);
        return Array.from(SAMPLE_PNG_HEADER);
      }
      if (cmd === 'capture_copy_png') {
        copySpy(args);
        return null;
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderCaptureOverlay();

    await waitFor(() => {
      expect(frameSpy).toHaveBeenCalledWith({ captureId: 'cap-session-001' });
    });

    const canvas = screen.getByTestId('capture-canvas');
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1920,
      bottom: 1080,
      width: 1920,
      height: 1080,
      toJSON: () => ({}),
    });

    // 拖拽框选 200x100 逻辑像素（200% DPI 下显示 400 × 200 px）
    fireEvent.mouseDown(canvas, { button: 0, clientX: 100, clientY: 120 });
    fireEvent.mouseMove(canvas, { clientX: 300, clientY: 220 });
    fireEvent.mouseUp(canvas);

    await waitFor(() => {
      expect(screen.getByTestId('capture-size-badge')).toHaveTextContent('400 × 200 px (200%)');
      expect(screen.getByTestId('capture-toolbar')).toBeInTheDocument();
    });

    // 空扩展槽位下严禁出现伪上传/快传占位按钮
    expect(screen.queryByRole('group', { name: '扩展动作' })).not.toBeInTheDocument();

    // 切换颜色与线宽，依次绘制矩形框、箭头、马赛克、文字标注
    fireEvent.click(screen.getByTestId('capture-color-cobalt'));
    fireEvent.click(screen.getByTestId('capture-stroke-thick'));

    fireEvent.click(screen.getByTestId('capture-tool-rect'));
    fireEvent.mouseDown(canvas, { button: 0, clientX: 120, clientY: 140 });
    fireEvent.mouseMove(canvas, { clientX: 200, clientY: 190 });
    fireEvent.mouseUp(canvas);

    fireEvent.click(screen.getByTestId('capture-tool-arrow'));
    fireEvent.mouseDown(canvas, { button: 0, clientX: 130, clientY: 150 });
    fireEvent.mouseMove(canvas, { clientX: 240, clientY: 200 });
    fireEvent.mouseUp(canvas);

    fireEvent.click(screen.getByTestId('capture-tool-mosaic'));
    fireEvent.mouseDown(canvas, { button: 0, clientX: 160, clientY: 160 });
    fireEvent.mouseMove(canvas, { clientX: 180, clientY: 170 });
    fireEvent.mouseUp(canvas);

    fireEvent.click(screen.getByTestId('capture-tool-text'));
    fireEvent.mouseDown(canvas, { button: 0, clientX: 150, clientY: 165 });
    const textInput = screen.getByTestId('capture-text-input');
    fireEvent.change(textInput, { target: { value: '重点审批项' } });
    fireEvent.keyDown(textInput, { key: 'Enter' });

    // 验证撤销与重做按钮状态联动
    const undoBtn = screen.getByTestId('capture-undo-btn');
    const redoBtn = screen.getByTestId('capture-redo-btn');
    expect(undoBtn).toHaveAttribute('aria-disabled', 'false');
    expect(redoBtn).toHaveAttribute('aria-disabled', 'true');

    fireEvent.click(undoBtn);
    expect(redoBtn).toHaveAttribute('aria-disabled', 'false');
    fireEvent.click(redoBtn);
    expect(redoBtn).toHaveAttribute('aria-disabled', 'true');

    // 回车直接合成 PNG 字节并调用 capture_copy_png
    fireEvent.keyDown(window, { key: 'Enter' });
    await waitFor(() => {
      expect(copySpy).toHaveBeenCalledTimes(1);
    });
    const copyPayload = copySpy.mock.calls[0]?.[0] as {
      pngBytes: number[];
      captureId: string | null;
    };
    expect(copyPayload.captureId).toBe('cap-session-001');
    expect(copyPayload.pngBytes.slice(0, 4)).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it('支持原生另存 PNG、Esc 取消释放内存帧，并正确消费注入的 captureActions 扩展动作槽', async () => {
    mockWindows('capture-overlay');
    const saveSpy = vi.fn();
    const cancelSpy = vi.fn();
    const extExecuteSpy = vi.fn<(payload: CaptureActionPayload) => Promise<void>>(async () => {});

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return BASE_SNAPSHOT;
      if (cmd === 'profile_list') return { activeProfileId: null, profiles: [] };
      if (cmd === 'capture_get_session') return SAMPLE_SESSION;
      if (cmd === 'capture_get_frame_bytes') return Array.from(SAMPLE_PNG_HEADER);
      if (cmd === 'plugin:dialog|save') return '/tmp/solid-capture-20261230.png';
      if (cmd === 'capture_save_png') {
        saveSpy(args);
        return SAMPLE_PNG_HEADER.byteLength;
      }
      if (cmd === 'capture_cancel') {
        cancelSpy(args);
        return null;
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    const extSlices: DesktopExtensionSlice[] = [
      {
        id: 'file',
        captureActions: [
          {
            id: 'quick-upload',
            extensionId: 'file',
            label: '快传并复制外链',
            order: 10,
            execute: extExecuteSpy,
          },
        ],
      },
    ];

    renderCaptureOverlay(extSlices, ['file']);

    const canvas = await screen.findByTestId('capture-canvas');
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1920,
      bottom: 1080,
      width: 1920,
      height: 1080,
      toJSON: () => ({}),
    });

    fireEvent.mouseDown(canvas, { button: 0, clientX: 50, clientY: 60 });
    fireEvent.mouseMove(canvas, { clientX: 250, clientY: 210 });
    fireEvent.mouseUp(canvas);

    await waitFor(() => {
      expect(screen.getByTestId('capture-ext-action-quick-upload')).toBeInTheDocument();
    });

    // 1. 触发注入的扩展动作，准确收到合成后的 PNG 字节与物理像素尺寸并销毁覆盖窗
    fireEvent.click(screen.getByTestId('capture-ext-action-quick-upload'));
    await waitFor(() => {
      expect(extExecuteSpy).toHaveBeenCalledTimes(1);
      expect(cancelSpy).toHaveBeenCalledWith({ captureId: 'cap-session-001' });
    });
    const extArg = extExecuteSpy.mock.calls[0]?.[0];
    expect(extArg?.pngBytes instanceof Uint8Array).toBe(true);
    expect(extArg?.width).toBe(400);
    expect(extArg?.height).toBe(300);

    // 2. 点击「另存 PNG」经原生 dialog 选路径并透传 capture_save_png
    fireEvent.click(screen.getByTestId('capture-save-btn'));
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledTimes(1);
    });
    expect((saveSpy.mock.calls[0]?.[0] as { filePath: string }).filePath).toBe(
      '/tmp/solid-capture-20261230.png',
    );

    // 3. 按下 Esc 立即触发 capture_cancel 释放内存帧
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(cancelSpy).toHaveBeenCalledTimes(2);
    });
  });
});
