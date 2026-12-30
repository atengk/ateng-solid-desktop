import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REGISTERED_EXTENSION_SLICES,
  resolveActiveExtensions,
} from '@/app/extension-wiring';
import {
  DEFAULT_NOTICE_PREFERENCES,
  getNoticePreferences,
  getNoticeUnreadCount,
  pageNoticeInbox,
  saveNoticePreferences,
  type AdminProfileVO,
  type ExtensionHubSnapshot,
  type NoticeInboxVO,
  type NoticeRuntimeSnapshot,
  type NoticeUserPrefVO,
  type ProfileRegistryData,
  type ShellSnapshot,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { MainWindowShell } from '@/core/shell/MainWindowShell';
import { useShellStore } from '@/core/state/shell-store';
import { CoreHomeView } from '@/core/views/CoreHomeView';
import { TrayPopoverView } from '@/core/views/TrayPopoverView';
import { useExtNoticeStore } from '@/modules/ext-notice/ext-notice-store';

/**
 * 工单 #431 `ext-notice` 切片最高 IPC 接缝离线测试：
 * 1. 登录在线态且启用 `notice` 时自动启动 Rust 单点 SSE 流，跨窗口同步 NavRail 未读角标、
 *    今日聚焦聚合卡与 `TrayPopoverView` 最近动态摘要；
 * 2. 收件箱主视图完成体裁/已读筛选、点选详情自动标已读并联动未读校准、`bizUrl` 安全路由分发、
 *    一键「全部已读」与单条逻辑隐藏；
 * 3. 跨端「专注免打扰」面板支持跨午夜时段（`22:00 ~ 08:00`）、静音体裁、紧急穿透与锁屏防窥说明，
 *    保存后同时落库后端并刷新 Rust 本地缓存，顶栏呈现低压「免打扰中」胶囊；
 * 4. `111009` / `403` 降级 `polling_fallback` 态静默展示低压状态徽标，且纯浏览器 `28003` 预览经 `/admin` 代理真实可用。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const SAMPLE_USER: AdminProfileVO = {
  userId: '8002001',
  tenantId: '88001',
  tenantName: '华东研发中心',
  username: 'linxi',
  nickname: '林溪',
  roles: ['employee'],
  permissions: [],
  enabledExtensions: ['notice'],
  tenantEnabled: true,
  passwordNeedsChange: false,
};

const SAMPLE_REGISTRY: ProfileRegistryData = {
  activeProfileId: 'prod',
  profiles: [
    {
      id: 'prod',
      name: '生产环境',
      apiBaseUrl: 'https://api.example.com',
      webAdminUrl: 'https://admin.example.com',
      allowInsecureHttp: false,
      lastLoginSummary: SAMPLE_USER,
    },
  ],
};

const SAMPLE_NOTICES: NoticeInboxVO[] = [
  {
    id: '9001',
    noticeType: 'ANNOUNCEMENT',
    level: 'URGENT',
    title: '核心网关今晚 23:00 灰度升级公告',
    content: '升级窗口 15 分钟，请提前保存未提交单据。',
    bizUrl: '/system/oper-log',
    publishTime: '2026-12-30 14:20:00',
    isRead: 0,
    isHidden: 0,
  },
  {
    id: '9002',
    noticeType: 'MESSAGE',
    level: 'NORMAL',
    title: '季度报销单已进入财务复核',
    content: '报销单号 BX-20261230-09 已通过部门审批。',
    bizUrl: '/ext/notice?noticeId=9002',
    publishTime: '2026-12-30 11:05:00',
    isRead: 0,
    isHidden: 0,
  },
];

function makeShellSnapshot(overrides: Partial<ShellSnapshot> = {}): ShellSnapshot {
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

function makeNoticeRuntimeSnapshot(
  overrides: Partial<NoticeRuntimeSnapshot> = {},
): NoticeRuntimeSnapshot {
  return {
    streamMode: 'connected',
    unreadCount: 3,
    preferences: { ...DEFAULT_NOTICE_PREFERENCES },
    lastSyncAt: 1_700_001_000,
    lastError: null,
    ...overrides,
  };
}

function resetStores(): void {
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
    profiles: SAMPLE_REGISTRY.profiles,
    activeProfileId: 'prod',
    authStatus: 'unauthenticated',
    currentUser: null,
    enabledExtensions: [],
    userPermissions: [],
    extensionBadges: {},
    extensionTrayFeeds: {},
    drawerOpen: false,
    activeDrawerTabId: null,
    drawerFocusId: null,
    pinEnabled: false,
    pinLocked: false,
    idleLockMinutes: 15,
    clipboardPaused: false,
    pendingRecoveryCodes: null,
    profileModalOpen: false,
    deviceFingerprintResetSuggested: false,
  });

  useExtNoticeStore.getState().reset();
}

function renderMainShell(initialPath = '/main/home', enabledExtensions: string[] = ['notice']) {
  const wiring = resolveActiveExtensions(enabledExtensions, REGISTERED_EXTENSION_SLICES, []);
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/main" element={<MainWindowShell wiring={wiring} />}>
          <Route
            path="home"
            element={
              <CoreHomeView
                focusCards={wiring.focusCards}
                activeExtensionIds={wiring.activeExtensionIds}
              />
            }
          />
          {wiring.navItems.map((item) => {
            const ExtComp = item.component;
            const nestedPath = item.path.replace(/^\/+main\//, '');
            return <Route key={item.id} path={nestedPath} element={<ExtComp />} />;
          })}
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('工单 #431：ext-notice 单点 SSE 收件箱、游标校准、专注免打扰与 111009 降级', () => {
  beforeEach(() => {
    resetStores();
  });

  afterEach(() => {
    clearMocks();
    vi.restoreAllMocks();
  });

  it('登录启用 notice 后启动单点 SSE 流，并在导航轨、今日聚焦卡与系统托盘弹层同步未读角标与动态摘要', async () => {
    mockWindows('main');
    const startStreamSpy = vi.fn();

    const hubSnapshot: ExtensionHubSnapshot = {
      badges: { notice: 3 },
      trayFeeds: {
        notice: [
          {
            id: '9001',
            extensionId: 'notice',
            title: '核心网关今晚 23:00 灰度升级公告',
            subtitle: '2026-12-30 14:20:00',
            badge: '紧急未读',
            bizUrl: '/system/oper-log',
          },
        ],
      },
      updatedAt: 1_700_001_100,
    };

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeShellSnapshot();
      if (cmd === 'profile_list') return SAMPLE_REGISTRY;
      if (cmd === 'ext_hub_get_snapshot') return hubSnapshot;
      if (cmd === 'bookmarks_list') return [];
      if (cmd === 'clipboard_list') return { items: [], totalCount: 0, paused: false };
      if (cmd === 'ext_notice_start_stream') {
        startStreamSpy(args);
        return makeNoticeRuntimeSnapshot({ streamMode: 'connected', unreadCount: 3 });
      }
      if (cmd === 'ext_notice_stop_stream') {
        return makeNoticeRuntimeSnapshot({ streamMode: 'disconnected', unreadCount: 0 });
      }
      if (cmd === 'gateway_request') {
        const req = args as { path: string };
        if (req.path.startsWith('/admin/ext/notice/inbox/recent')) return SAMPLE_NOTICES;
        if (req.path === '/admin/ext/notice/preferences') return DEFAULT_NOTICE_PREFERENCES;
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    const { unmount } = renderMainShell('/main/home', ['notice']);

    await waitFor(() => {
      expect(startStreamSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('nav-item-ext-notice')).toBeInTheDocument();
      expect(screen.getByTestId('nav-badge-ext-notice')).toHaveTextContent('3');
      expect(screen.getByTestId('ext-notice-focus-card')).toBeInTheDocument();
      expect(screen.getByTestId('ext-notice-focus-unread')).toHaveTextContent('3 未读');
      expect(screen.getByTestId('ext-notice-focus-mode')).toHaveTextContent('实时连接');
    });
    expect(screen.getByTestId('ext-notice-focus-item-9001')).toHaveTextContent('灰度升级公告');

    unmount();

    // 独立验证系统托盘弹层窗口渲染同一份 ExtensionRuntimeHub 未读数与最近动态
    const wiring = resolveActiveExtensions(['notice'], REGISTERED_EXTENSION_SLICES, []);
    render(<TrayPopoverView trayFeeds={wiring.trayFeeds} />);

    await waitFor(() => {
      expect(screen.getByTestId('tray-extension-feeds')).toBeInTheDocument();
      expect(screen.getByTestId('tray-extension-badge-total')).toHaveTextContent('3');
      expect(screen.getByTestId('tray-hub-feed-9001')).toHaveTextContent('灰度升级公告');
    });
  });

  it('收件箱支持体裁/未读筛选、点击详情自动标已读并同步角标、bizUrl 安全外跳与全部已读/隐藏操作', async () => {
    mockWindows('main');
    const pagePaths: string[] = [];
    const syncSpy = vi.fn();
    const readAllSpy = vi.fn();
    const hideSpy = vi.fn();
    const openUrlSpy = vi.fn();

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeShellSnapshot();
      if (cmd === 'profile_list') return SAMPLE_REGISTRY;
      if (cmd === 'ext_hub_get_snapshot') return { badges: { notice: 2 }, trayFeeds: {}, updatedAt: 1 };
      if (cmd === 'ext_notice_start_stream') {
        return makeNoticeRuntimeSnapshot({ streamMode: 'connected', unreadCount: 2 });
      }
      if (cmd === 'ext_notice_stop_stream') {
        return makeNoticeRuntimeSnapshot({ streamMode: 'disconnected', unreadCount: 0 });
      }
      if (cmd === 'ext_notice_sync_now') {
        syncSpy();
        return makeNoticeRuntimeSnapshot({ streamMode: 'connected', unreadCount: 1 });
      }
      if (cmd === 'gateway_request') {
        const req = args as { method: string; path: string };
        if (req.path.startsWith('/admin/ext/notice/inbox/page')) {
          pagePaths.push(req.path);
          return {
            records: SAMPLE_NOTICES,
            total: SAMPLE_NOTICES.length,
            size: 15,
            current: 1,
            pages: 1,
          };
        }
        if (req.path === '/admin/ext/notice/inbox/9001' && req.method === 'GET') {
          return { ...SAMPLE_NOTICES[0], isRead: 1, readTime: '2026-12-30 14:30:00' };
        }
        if (req.path === '/admin/ext/notice/inbox/read-all' && req.method === 'PUT') {
          readAllSpy();
          return null;
        }
        if (req.path === '/admin/ext/notice/inbox/9002/hide' && req.method === 'PUT') {
          hideSpy();
          return null;
        }
        if (req.path.startsWith('/admin/ext/notice/inbox/recent')) return SAMPLE_NOTICES;
        if (req.path === '/admin/ext/notice/preferences') return DEFAULT_NOTICE_PREFERENCES;
      }
      if (cmd === 'plugin:opener|open_url') {
        openUrlSpy(args);
        return null;
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderMainShell('/main/inbox', ['notice']);

    await waitFor(() => {
      expect(screen.getByTestId('ext-notice-item-9001')).toBeInTheDocument();
      expect(screen.getByTestId('ext-notice-item-9002')).toBeInTheDocument();
    });

    // 切换未读 + 公告筛选，校验查询参数
    fireEvent.click(screen.getByTestId('ext-notice-read-tab-unread'));
    fireEvent.click(screen.getByTestId('ext-notice-type-tab-ANNOUNCEMENT'));
    await waitFor(() => {
      expect(
        pagePaths.some((p) => p.includes('isRead=0') && p.includes('noticeType=ANNOUNCEMENT')),
      ).toBe(true);
    });

    // 点击未读条目：读取详情自动标已读并触发同步校准
    fireEvent.click(screen.getByText('核心网关今晚 23:00 灰度升级公告'));
    await waitFor(() => {
      expect(screen.getByTestId('ext-notice-detail-title')).toHaveTextContent(
        '核心网关今晚 23:00 灰度升级公告',
      );
      expect(screen.getByTestId('ext-notice-detail-content')).toHaveTextContent('升级窗口 15 分钟');
      expect(syncSpy).toHaveBeenCalledTimes(1);
    });

    // 点击关联业务（Web 后台路由 `/system/oper-log`）：经安全外跳且严禁含认证令牌
    fireEvent.click(screen.getByTestId('ext-notice-biz-url-btn'));
    await waitFor(() => {
      expect(openUrlSpy).toHaveBeenCalledTimes(1);
    });
    const openedPayload = JSON.stringify(openUrlSpy.mock.calls[0]?.[0] ?? {});
    expect(openedPayload).toContain('https://admin.example.com/system/oper-log');
    expect(openedPayload.toLowerCase()).not.toContain('satoken-admin');

    // 点击「全部已读」
    fireEvent.click(screen.getByTestId('ext-notice-read-all-btn'));
    await waitFor(() => {
      expect(readAllSpy).toHaveBeenCalledTimes(1);
    });

    // 点击单条隐藏
    fireEvent.click(screen.getByTestId('ext-notice-hide-9002'));
    await waitFor(() => {
      expect(hideSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('ext-notice-item-9002')).not.toBeInTheDocument();
    });
  });

  it('跨端专注免打扰面板支持跨午夜时段、静音体裁与锁屏防窥说明，保存后同步后端与 Rust 缓存并在顶栏亮起免打扰微标', async () => {
    mockWindows('main');
    const savedBodies: NoticeUserPrefVO[] = [];
    const rustCacheSyncSpy = vi.fn();

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeShellSnapshot();
      if (cmd === 'profile_list') return SAMPLE_REGISTRY;
      if (cmd === 'ext_hub_get_snapshot') return { badges: {}, trayFeeds: {}, updatedAt: 1 };
      if (cmd === 'ext_notice_start_stream') {
        return makeNoticeRuntimeSnapshot({ streamMode: 'connected', unreadCount: 0 });
      }
      if (cmd === 'ext_notice_stop_stream') {
        return makeNoticeRuntimeSnapshot({ streamMode: 'disconnected', unreadCount: 0 });
      }
      if (cmd === 'ext_notice_update_cached_preferences') {
        rustCacheSyncSpy(args);
        const payload = (args as { preferences: NoticeUserPrefVO }).preferences;
        return makeNoticeRuntimeSnapshot({ preferences: payload });
      }
      if (cmd === 'gateway_request') {
        const req = args as { method: string; path: string; body?: NoticeUserPrefVO };
        if (req.path === '/admin/ext/notice/preferences' && req.method === 'GET') {
          return DEFAULT_NOTICE_PREFERENCES;
        }
        if (req.path === '/admin/ext/notice/preferences' && req.method === 'PUT' && req.body) {
          savedBodies.push(req.body);
          return req.body;
        }
        if (req.path.startsWith('/admin/ext/notice/inbox/page')) {
          return { records: [], total: 0, size: 15, current: 1, pages: 1 };
        }
        if (req.path.startsWith('/admin/ext/notice/inbox/recent')) return [];
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderMainShell('/main/inbox?panel=dnd', ['notice']);

    await waitFor(() => {
      expect(screen.getByTestId('ext-notice-dnd-panel')).toBeInTheDocument();
    });
    expect(screen.getByTestId('ext-notice-dnd-panel')).toHaveTextContent(
      '收到 1 条紧急通知，请解锁工作台查看',
    );

    fireEvent.click(screen.getByTestId('ext-notice-dnd-enabled'));
    fireEvent.change(screen.getByTestId('ext-notice-dnd-start'), { target: { value: '22:00' } });
    fireEvent.change(screen.getByTestId('ext-notice-dnd-end'), { target: { value: '08:00' } });
    expect(screen.getByTestId('ext-notice-dnd-panel')).toHaveTextContent('已识别跨午夜免打扰时段');

    fireEvent.click(screen.getByTestId('ext-notice-mute-announcement'));
    fireEvent.click(screen.getByTestId('ext-notice-dnd-save-btn'));

    await waitFor(() => {
      expect(savedBodies).toHaveLength(1);
      expect(rustCacheSyncSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('ext-notice-dnd-pill')).toHaveTextContent('免打扰中');
    });

    expect(savedBodies[0]).toMatchObject({
      dndEnabled: true,
      dndStartTime: '22:00',
      dndEndTime: '08:00',
      mutedTypes: ['ANNOUNCEMENT'],
      allowUrgentBreakthrough: true,
    });
  });

  it('命中 111009 / 403 降级为 60s 轮询时低压呈现状态徽标，纯浏览器 28003 预览经 /admin 代理正常读写收件箱与偏好', async () => {
    mockWindows('main');

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeShellSnapshot();
      if (cmd === 'profile_list') return SAMPLE_REGISTRY;
      if (cmd === 'ext_hub_get_snapshot') return { badges: {}, trayFeeds: {}, updatedAt: 1 };
      if (cmd === 'ext_notice_start_stream') {
        return makeNoticeRuntimeSnapshot({
          streamMode: 'polling_fallback',
          unreadCount: 1,
          lastError: '通知实时通道未启用',
        });
      }
      if (cmd === 'ext_notice_stop_stream') {
        return makeNoticeRuntimeSnapshot({ streamMode: 'disconnected', unreadCount: 0 });
      }
      if (cmd === 'gateway_request') {
        const req = args as { path: string };
        if (req.path.startsWith('/admin/ext/notice/inbox/page')) {
          return { records: [], total: 0, size: 15, current: 1, pages: 1 };
        }
        if (req.path.startsWith('/admin/ext/notice/inbox/recent')) return [];
        if (req.path === '/admin/ext/notice/preferences') return DEFAULT_NOTICE_PREFERENCES;
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    const { unmount } = renderMainShell('/main/inbox', ['notice']);

    await waitFor(() => {
      expect(screen.getByTestId('ext-notice-stream-badge')).toHaveTextContent('60s 轮询降级');
      expect(screen.getByTestId('ext-notice-polling-pill')).toHaveTextContent('轮询同步');
    });
    unmount();

    // 切换至纯浏览器 28003 预览降级态验证 HTTP 代理
    clearMocks();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/admin/ext/notice/inbox/page')) {
        return new Response(
          JSON.stringify({
            code: 200,
            msg: 'ok',
            data: { records: SAMPLE_NOTICES, total: 2, size: 20, current: 1, pages: 1 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/admin/ext/notice/unread-count') {
        return new Response(JSON.stringify({ code: 200, msg: 'ok', data: 2 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/admin/ext/notice/preferences' && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({ code: 200, msg: 'ok', data: DEFAULT_NOTICE_PREFERENCES }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/admin/ext/notice/preferences' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body ?? '{}')) as NoticeUserPrefVO;
        return new Response(JSON.stringify({ code: 200, msg: 'ok', data: parsed }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ code: 404, msg: 'not found' }), { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const page = await pageNoticeInbox({ current: 1, size: 20 });
    expect(page.records).toHaveLength(2);
    expect(await getNoticeUnreadCount()).toBe(2);

    const pref = await getNoticePreferences();
    expect(pref.allowUrgentBreakthrough).toBe(true);

    const updated = await saveNoticePreferences({
      dndEnabled: true,
      dndStartTime: '23:00',
      dndEndTime: '07:30',
      mutedTypes: ['MESSAGE'],
      allowUrgentBreakthrough: true,
    });
    expect(updated.dndEnabled).toBe(true);
    expect(updated.mutedTypes).toEqual(['MESSAGE']);
  });
});
