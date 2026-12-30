import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveActiveExtensions } from '@/app/extension-wiring';
import type {
  AdminProfileVO,
  ClipboardItemVO,
  ClipboardQueryInput,
  ProfileRegistryData,
  ShellSnapshot,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { MainWindowShell } from '@/core/shell/MainWindowShell';
import { useShellStore } from '@/core/state/shell-store';
import { CoreClipboardView } from '@/core/views/CoreClipboardView';

/**
 * 工单 #425 最高接缝离线测试：
 * 覆盖纯浏览器 28003 优雅降级提示、虚拟列表承载文本/代码/图片条目与 PNG 缩略图回读、
 * 实时搜索与类型筛选、置顶、单条删除、`J`/`K`/`Enter` 键盘操作与 IME 防误触、
 * 一键隐私暂停开关以及清空全部历史二次确认弹窗全流程。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const SAMPLE_USER: AdminProfileVO = {
  userId: '5001001',
  tenantId: '0',
  tenantName: '默认租户',
  username: 'alice',
  nickname: '林微',
  roles: ['employee'],
  permissions: [],
  enabledExtensions: [],
  tenantEnabled: false,
  passwordNeedsChange: false,
};

const SAMPLE_REGISTRY: ProfileRegistryData = {
  activeProfileId: 'prod',
  profiles: [
    {
      id: 'prod',
      name: '生产环境',
      apiBaseUrl: 'https://api.example.com',
      allowInsecureHttp: false,
      lastLoginSummary: SAMPLE_USER,
    },
  ],
};

function makeSnapshot(overrides: Partial<ShellSnapshot> = {}): ShellSnapshot {
  return {
    themeMode: 'light',
    localeMode: 'zh-CN',
    closeBehavior: 'minimize_to_tray',
    platform: 'windows',
    arch: 'x86_64',
    appVersion: '0.1.0',
    urlScheme: BRAND_CONFIG.urlScheme,
    deviceId: 'dt-win-0123456789abcdef0123456789abcdef',
    keyringMode: 'os_native',
    keyringDegradedReason: null,
    activeProfileId: 'prod',
    authStatus: 'authenticated',
    currentUser: SAMPLE_USER,
    pinEnabled: false,
    pinLocked: false,
    idleLockMinutes: 15,
    clipboardPaused: false,
    isDebugBuild: false,
    ...overrides,
  };
}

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

function renderClipboardShell() {
  const wiring = resolveActiveExtensions([]);
  return render(
    <MemoryRouter initialEntries={['/main/clipboard']}>
      <Routes>
        <Route path="/main" element={<MainWindowShell wiring={wiring} />}>
          <Route path="clipboard" element={<CoreClipboardView />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('工单 #425：纯本地零上云剪贴板历史视图与交互', () => {
  beforeEach(() => {
    resetShellStore();
    if (typeof HTMLDialogElement !== 'undefined' && !HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '');
      };
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open');
      };
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('纯浏览器 28003 预览态优雅展示原生依赖提示，不崩溃不报异常', () => {
    clearMocks();
    useShellStore.setState({ runtimeMode: 'browser' });

    render(
      <MemoryRouter initialEntries={['/main/clipboard']}>
        <CoreClipboardView />
      </MemoryRouter>,
    );

    expect(screen.getByTestId('clipboard-browser-fallback')).toBeInTheDocument();
    expect(screen.getByText(/仅存本机 · 零上云/)).toBeInTheDocument();
  });

  it('原生桌面态支持虚拟列表展示文本/代码/图片、搜索筛选、置顶、J/K/Enter 回写、隐私暂停与清空确认', async () => {
    mockWindows('main');

    const writeItemSpy = vi.fn();
    const deleteItemSpy = vi.fn();
    const clearAllSpy = vi.fn();
    const pauseSpy = vi.fn();

    let snapshot = makeSnapshot();
    let records: ClipboardItemVO[] = [
      {
        id: 'item-text-1',
        kind: 'text',
        contentHash: 'hash-text-1',
        title: '企业差旅报销审批单说明',
        textContent: '企业差旅报销审批单说明：请附发票原件',
        byteSize: 58,
        pinned: false,
        createdAt: 1_798_614_001_000,
        updatedAt: 1_798_614_003_000,
      },
      {
        id: 'item-code-2',
        kind: 'code',
        contentHash: 'hash-code-2',
        title: 'pub fn verify_hash()',
        textContent: 'pub fn verify_hash(input: &str) -> bool { !input.is_empty() }',
        byteSize: 64,
        pinned: false,
        createdAt: 1_798_614_000_500,
        updatedAt: 1_798_614_002_000,
      },
      {
        id: 'item-img-3',
        kind: 'image',
        contentHash: 'hash-img-3',
        title: '图片 320×180',
        blobPath: 'hash-img-3.png',
        imageWidth: 320,
        imageHeight: 180,
        byteSize: 2048,
        pinned: false,
        createdAt: 1_798_614_000_100,
        updatedAt: 1_798_614_001_000,
      },
    ];

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return snapshot;
      if (cmd === 'profile_list') return SAMPLE_REGISTRY;
      if (cmd === 'clipboard_list') {
        const req = (args as { query?: ClipboardQueryInput | null })?.query ?? {};
        const filtered = records.filter((item) => {
          if (req.kind && item.kind !== req.kind) return false;
          if (req.pinnedOnly && !item.pinned) return false;
          if (req.keyword) {
            const hay = `${item.title} ${item.textContent ?? ''}`;
            if (!hay.includes(req.keyword)) return false;
          }
          return true;
        });
        filtered.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
        return {
          items: filtered,
          totalCount: records.length,
          paused: snapshot.clipboardPaused ?? false,
        };
      }
      if (cmd === 'clipboard_read_image_data_url') {
        return 'data:image/png;base64,iVBORw0KGgo=';
      }
      if (cmd === 'clipboard_toggle_pin') {
        const req = args as { id: string; pinned: boolean };
        records = records.map((item) =>
          item.id === req.id ? { ...item, pinned: req.pinned } : item,
        );
        return records.find((i) => i.id === req.id) ?? null;
      }
      if (cmd === 'clipboard_write_item') {
        const req = args as { id: string };
        writeItemSpy(req.id);
        return null;
      }
      if (cmd === 'clipboard_delete_item') {
        const req = args as { id: string };
        deleteItemSpy(req.id);
        records = records.filter((item) => item.id !== req.id);
        return true;
      }
      if (cmd === 'clipboard_set_paused') {
        const req = args as { paused: boolean };
        pauseSpy(req.paused);
        snapshot = makeSnapshot({ clipboardPaused: req.paused });
        return snapshot;
      }
      if (cmd === 'clipboard_clear_all') {
        const count = records.length;
        clearAllSpy();
        records = [];
        return count;
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderClipboardShell();

    await waitFor(() => {
      expect(screen.getByTestId('clipboard-local-only-badge')).toBeInTheDocument();
      expect(screen.getByTestId('clipboard-item-item-text-1')).toBeInTheDocument();
      expect(screen.getByTestId('clipboard-item-item-code-2')).toBeInTheDocument();
      expect(screen.getByTestId('clipboard-item-item-img-3')).toBeInTheDocument();
    });

    // 校验图片条目缩略图经 IPC 安全读取渲染
    await waitFor(() => {
      expect(screen.getByTestId('clipboard-img-item-img-3')).toHaveAttribute(
        'src',
        'data:image/png;base64,iVBORw0KGgo=',
      );
    });

    // J 键下移选中第 2 项（代码片段），Enter 键一键回写系统剪贴板
    fireEvent.keyDown(window, { key: 'j' });
    fireEvent.keyDown(window, { key: 'Enter' });
    await waitFor(() => {
      expect(writeItemSpy).toHaveBeenCalledWith('item-code-2');
    });

    // IME 组合输入中的 Enter 绝不误触回写
    const searchInput = screen.getByLabelText('检索本地剪贴板历史');
    fireEvent.keyDown(searchInput, { key: 'Enter', keyCode: 229 });
    expect(writeItemSpy).toHaveBeenCalledTimes(1);

    // 实时搜索「报销审批」精准过滤
    fireEvent.change(searchInput, { target: { value: '报销审批' } });
    await waitFor(() => {
      expect(screen.getByTestId('clipboard-item-item-text-1')).toBeInTheDocument();
      expect(screen.queryByTestId('clipboard-item-item-code-2')).not.toBeInTheDocument();
    });
    fireEvent.change(searchInput, { target: { value: '' } });

    // 类型筛选「代码」
    fireEvent.click(screen.getByRole('button', { name: '代码' }));
    await waitFor(() => {
      expect(screen.getByTestId('clipboard-item-item-code-2')).toBeInTheDocument();
      expect(screen.queryByTestId('clipboard-item-item-text-1')).not.toBeInTheDocument();
    });

    // 置顶代码条目并校验已置顶徽标
    fireEvent.click(screen.getByRole('button', { name: '置顶' }));
    await waitFor(() => {
      expect(screen.getByTestId('clipboard-pinned-badge-item-code-2')).toBeInTheDocument();
    });

    // 恢复全部视图并单条删除文本条目
    fireEvent.click(screen.getByRole('button', { name: '全部' }));
    await waitFor(() => {
      expect(screen.getByTestId('clipboard-item-item-text-1')).toBeInTheDocument();
    });
    const deleteButtons = screen.getAllByRole('button', { name: '删除此条记录' });
    fireEvent.click(deleteButtons[1]!);
    await waitFor(() => {
      expect(deleteItemSpy).toHaveBeenCalledWith('item-text-1');
    });

    // 一键隐私暂停开关
    fireEvent.click(screen.getByTestId('clipboard-pause-btn'));
    await waitFor(() => {
      expect(pauseSpy).toHaveBeenCalledWith(true);
      expect(screen.getByTestId('clipboard-paused-banner')).toBeInTheDocument();
    });

    // 清空全部历史二次确认弹窗
    fireEvent.click(screen.getByTestId('clipboard-clear-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('clipboard-clear-confirm-btn')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('clipboard-clear-confirm-btn'));
    await waitFor(() => {
      expect(clearAllSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('clipboard-empty-state')).toBeInTheDocument();
    });
  });
});
