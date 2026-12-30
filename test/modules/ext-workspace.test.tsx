import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REGISTERED_EXTENSION_SLICES,
  resolveActiveExtensions,
} from '@/app/extension-wiring';
import {
  DEFAULT_WEB_BOOKMARKS,
  resetBrowserWorkspaceMirror,
  saveWorkspaceNote,
  syncWorkspaceNow,
  type AdminProfileVO,
  type ProfileRegistryData,
  type ShellSnapshot,
  type WorkspaceNoteRecord,
  type WorkspaceSnippetRecord,
  type WorkspaceSyncOutcome,
  type WorkspaceTodoRecord,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { MainWindowShell } from '@/core/shell/MainWindowShell';
import { useShellStore } from '@/core/state/shell-store';
import { CoreHomeView } from '@/core/views/CoreHomeView';
import { SpotlightView } from '@/core/views/SpotlightView';
import { useExtWorkspaceStore } from '@/modules/ext-workspace/ext-workspace-store';
import { markdownToTiptapDoc, tiptapDocToMarkdown } from '@/modules/ext-workspace/markdown-codec';

/**
 * 工单 #433 `ext-workspace` 切片最高 IPC 接缝离线测试：
 * 1. Markdown ⇄ Tiptap 规范双向序列化保真与安全链接清洗；
 * 2. Local-First 便签编辑、离线标脏、FTS5/LIKE 检索、手动 `push ➔ pull` 同步产生「`原标题（冲突副本 YYYY-MM-DD HH:mm）`」
 *    顶部提示条并可一键直达切换至冲突副本；
 * 3. 待办三列看板新建、跨列流转重排与常用片段一键复制累计使用次数；
 * 4. 脱敏同事通讯录按部门树与关键词查询并复制脱敏摘要（离线受控态友好提示）；
 * 5. `Spotlight` 在线 6 源防抖聚合（含 `degradedCategories` 温和提示与 `dispatchBizUrl` 分发）、
 *    离线受控态无缝回退本机隔离库检索，以及停用 `workspace` 扩展时干净收敛回纯内核态；
 * 6. 纯浏览器 `28003` 预览态经在线 `sync/push` + `sync/pull` 内存镜像完整收敛冲突副本与远端拉取。
 *
 * @author Ateng
 * @since 2026-12-30
 */

function makeUser(enabledExtensions: string[] = ['workspace', 'workflow', 'notice']): AdminProfileVO {
  return {
    userId: '8004001',
    tenantId: '88001',
    tenantName: '华东研发中心',
    username: 'linxi',
    nickname: '林溪',
    roles: ['employee'],
    permissions: ['ext:workflow:approve'],
    enabledExtensions,
    tenantEnabled: true,
    passwordNeedsChange: false,
  };
}

function makeRegistry(user: AdminProfileVO): ProfileRegistryData {
  return {
    activeProfileId: 'prod',
    profiles: [
      {
        id: 'prod',
        name: '生产环境',
        apiBaseUrl: 'https://api.example.com',
        webAdminUrl: 'https://admin.example.com',
        allowInsecureHttp: false,
        lastLoginSummary: user,
      },
    ],
  };
}

function makeShellSnapshot(
  user: AdminProfileVO,
  authStatus: ShellSnapshot['authStatus'] = 'authenticated',
): ShellSnapshot {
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
    authStatus,
    currentUser: user,
    pinEnabled: false,
    pinLocked: false,
    idleLockMinutes: 15,
    clipboardPaused: false,
    isDebugBuild: false,
  };
}

function resetAllStores(
  user: AdminProfileVO,
  authStatus: ShellSnapshot['authStatus'] = 'authenticated',
): void {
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
    profiles: makeRegistry(user).profiles,
    activeProfileId: 'prod',
    authStatus,
    currentUser: user,
    enabledExtensions: user.enabledExtensions,
    userPermissions: user.permissions,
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

  useExtWorkspaceStore.getState().reset();
  resetBrowserWorkspaceMirror();
}

function renderWorkspaceShell(initialPath: string, user: AdminProfileVO) {
  const wiring = resolveActiveExtensions(
    user.enabledExtensions,
    REGISTERED_EXTENSION_SLICES,
    user.permissions,
  );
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
            const Comp = item.component;
            const nested = item.path.replace(/^\/main\//, '');
            return <Route key={item.id} path={nested} element={<Comp />} />;
          })}
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('工单 #433：ext-workspace Local-First 效率空间、通讯录与 Spotlight 6 源聚合', () => {
  beforeEach(() => {
    clearMocks();
  });

  afterEach(() => {
    clearMocks();
    vi.restoreAllMocks();
  });

  it('Markdown ⇄ Tiptap 双向序列化保持标题、任务列表、代码块与安全链接保真并剥离危险协议', () => {
    const raw = [
      '## 季度技术复盘',
      '',
      '包含 **加粗**、`inline_code` 与 [文档站](https://docs.example.com) 及 [危险脚本](javascript:alert(1))。',
      '',
      '- [x] 完成离线隔离库迁移',
      '- [ ] 验证冲突副本提示条',
      '',
      '```sql',
      'SELECT id FROM ext_ws_note;',
      '```',
    ].join('\n');

    const doc = markdownToTiptapDoc(raw);
    const serialized = tiptapDocToMarkdown(doc);

    expect(serialized).toContain('## 季度技术复盘');
    expect(serialized).toContain('**加粗**');
    expect(serialized).toContain('`inline_code`');
    expect(serialized).toContain('[文档站](https://docs.example.com)');
    expect(serialized).not.toContain('javascript:');
    expect(serialized).toContain('- [x] 完成离线隔离库迁移');
    expect(serialized).toContain('- [ ] 验证冲突副本提示条');
    expect(serialized).toContain('```sql\nSELECT id FROM ext_ws_note;\n```');
  });

  it('完整走查便签冲突副本直达跳转、待办看板跨列流转、常用片段复制计数与脱敏通讯录查询', async () => {
    const user = makeUser(['workspace']);
    resetAllStores(user, 'authenticated');
    mockWindows('main');

    const notesDb: WorkspaceNoteRecord[] = [
      {
        clientUid: 'note-origin',
        serverId: '1001',
        title: '季度复盘草稿',
        content: '本机离线修改的原始长文本',
        pinned: true,
        tags: ['复盘'],
        version: 1,
        syncSeq: 10,
        clientUpdatedAt: 1_798_620_000_000,
        dirty: true,
      },
    ];
    const todosDb: WorkspaceTodoRecord[] = [
      {
        clientUid: 'todo-1',
        serverId: '2001',
        title: '核对预算报表',
        description: '财务复核前准备',
        status: 'TODO',
        priority: 'HIGH',
        dueTime: null,
        sortOrder: 0,
        completedTime: null,
        version: 0,
        syncSeq: 11,
        clientUpdatedAt: 1_798_620_000_000,
        dirty: false,
      },
    ];
    const snippetsDb: WorkspaceSnippetRecord[] = [
      {
        clientUid: 'snip-1',
        serverId: '3001',
        title: '审批同意话术',
        shortcut: '/ok',
        category: '审批',
        content: '核实无误，同意按流程执行。',
        useCount: 2,
        version: 0,
        syncSeq: 12,
        clientUpdatedAt: 1_798_620_000_000,
        dirty: false,
      },
    ];

    const reorderSpy = vi.fn();
    const useSnippetSpy = vi.fn();
    let syncCount = 0;

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeShellSnapshot(user, 'authenticated');
      if (cmd === 'profile_list') return makeRegistry(user);
      if (cmd === 'ext_hub_get_snapshot') return { badges: {}, trayFeeds: {}, updatedAt: 1 };
      if (cmd === 'bookmarks_list') return [...DEFAULT_WEB_BOOKMARKS];
      if (cmd === 'clipboard_list') return { items: [], totalCount: 0, paused: false };
      if (cmd === 'ext_workspace_set_tz_offset') return null;

      if (cmd === 'ext_workspace_get_state') {
        return {
          cursor: syncCount > 0 ? 25 : 12,
          dirtyCount: notesDb.filter((n) => n.dirty).length,
          lastSyncAt: 1_798_620_000_000,
          syncing: false,
          lastError: null,
          noteCount: notesDb.length,
          todoOpenCount: todosDb.filter((t) => t.status !== 'DONE').length,
          snippetCount: snippetsDb.length,
        };
      }
      if (cmd === 'ext_workspace_list_notes') {
        const req = (args ?? {}) as { keyword?: string | null };
        const kw = (req.keyword ?? '').trim();
        return kw
          ? notesDb.filter((n) => n.title.includes(kw) || n.content.includes(kw))
          : [...notesDb];
      }
      if (cmd === 'ext_workspace_save_note') {
        const req = (args as { input: { clientUid?: string | null; title: string; content: string; pinned?: boolean; tags?: string[] } }).input;
        const idx = notesDb.findIndex((n) => n.clientUid === req.clientUid);
        const rec: WorkspaceNoteRecord = {
          clientUid: req.clientUid || `n-${notesDb.length + 1}`,
          serverId: idx >= 0 ? notesDb[idx]!.serverId : null,
          title: req.title,
          content: req.content,
          pinned: Boolean(req.pinned),
          tags: req.tags ?? [],
          version: idx >= 0 ? notesDb[idx]!.version : 0,
          syncSeq: idx >= 0 ? notesDb[idx]!.syncSeq : 0,
          clientUpdatedAt: Date.now(),
          dirty: true,
        };
        if (idx >= 0) notesDb[idx] = rec;
        else notesDb.unshift(rec);
        return rec;
      }
      if (cmd === 'ext_workspace_list_todos') return [...todosDb];
      if (cmd === 'ext_workspace_reorder_todos') {
        const req = args as { updates: Array<{ clientUid: string; status: 'TODO' | 'DOING' | 'DONE'; sortOrder: number }> };
        reorderSpy(req.updates);
        for (const u of req.updates) {
          const hit = todosDb.find((t) => t.clientUid === u.clientUid);
          if (hit) {
            hit.status = u.status;
            hit.sortOrder = u.sortOrder;
            hit.dirty = true;
          }
        }
        return req.updates.length;
      }
      if (cmd === 'ext_workspace_list_snippets') return [...snippetsDb];
      if (cmd === 'ext_workspace_use_snippet') {
        const req = args as { clientUid: string };
        useSnippetSpy(req.clientUid);
        const hit = snippetsDb.find((s) => s.clientUid === req.clientUid)!;
        hit.useCount += 1;
        hit.dirty = true;
        return { ...hit };
      }
      if (cmd === 'ext_workspace_sync_now') {
        syncCount += 1;
        // 首次手动同步模拟服务端便签 CONFLICT 并生成标题规范的冲突副本
        const copyUid = 'note-conflict-copy-1';
        const copyTitle = '季度复盘草稿（冲突副本 2026-12-30 17:35）';
        if (!notesDb.some((n) => n.clientUid === copyUid)) {
          notesDb[0] = {
            ...notesDb[0]!,
            title: '季度复盘草稿（云端版）',
            content: '云端最新正文',
            version: 2,
            syncSeq: 25,
            dirty: false,
          };
          notesDb.unshift({
            clientUid: copyUid,
            serverId: null,
            title: copyTitle,
            content: '本机离线修改的原始长文本',
            pinned: true,
            tags: ['复盘'],
            version: 0,
            syncSeq: 0,
            clientUpdatedAt: 1_798_620_050_000,
            dirty: true,
          });
        }
        const outcome: WorkspaceSyncOutcome = {
          state: {
            cursor: 25,
            dirtyCount: 1,
            lastSyncAt: 1_798_620_050_000,
            syncing: false,
            lastError: null,
            noteCount: notesDb.length,
            todoOpenCount: 1,
            snippetCount: 1,
          },
          pushedApplied: 0,
          pushedStale: 0,
          pulledChanges: 0,
          conflictCopies:
            syncCount === 1
              ? [
                  {
                    originalClientUid: 'note-origin',
                    copyClientUid: copyUid,
                    originalTitle: '季度复盘草稿',
                    copyTitle,
                    reason: '远端便签版本已变更，请生成冲突副本',
                  },
                ]
              : [],
          rejectedItems: [],
        };
        return outcome;
      }
      if (cmd === 'gateway_request') {
        const req = args as { method: string; path: string };
        if (req.path === '/admin/ext/workspace/directory/depts') {
          return [
            {
              id: '100',
              parentId: '0',
              deptName: '研发中心',
              sort: 1,
              children: [
                { id: '101', parentId: '100', deptName: '基础架构组', sort: 1, children: [] },
              ],
            },
          ];
        }
        if (req.path.startsWith('/admin/ext/workspace/directory/colleagues/page')) {
          return {
            records: [
              {
                userId: '9001',
                username: 'chenmo',
                nickname: '陈默',
                deptId: '101',
                deptName: '基础架构组',
                postNames: ['首席架构师'],
                phone: '138****8001',
                email: 'c****@example.com',
              },
            ],
            total: 1,
            size: 18,
            current: 1,
            pages: 1,
          };
        }
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderWorkspaceShell('/main/workspace?tab=notes', user);

    // 1. 首轮自动同步命中 CONFLICT：顶部弹出冲突副本提示条并可一键跳转定位至冲突副本
    await waitFor(() => {
      expect(screen.getByTestId('workspace-conflict-banner')).toBeInTheDocument();
      expect(
        screen.getByTestId('workspace-conflict-jump-note-conflict-copy-1'),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('workspace-conflict-jump-note-conflict-copy-1'));
    await waitFor(() => {
      expect(screen.getByTestId('workspace-note-title-input')).toHaveValue(
        '季度复盘草稿（冲突副本 2026-12-30 17:35）',
      );
    });

    // 2. 切换待办看板并跨列流转至 DOING
    fireEvent.click(screen.getByTestId('workspace-tab-todos'));
    await waitFor(() => {
      expect(screen.getByTestId('workspace-todo-card-todo-1')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('workspace-todo-move-todo-1-DOING'));
    await waitFor(() => {
      expect(reorderSpy).toHaveBeenCalledWith([
        { clientUid: 'todo-1', status: 'DOING', sortOrder: 0 },
      ]);
    });

    // 3. 切换常用片段并一键复制累加使用次数
    fireEvent.click(screen.getByTestId('workspace-tab-snippets'));
    await waitFor(() => {
      expect(screen.getByTestId('workspace-snippet-count-snip-1')).toHaveTextContent('使用 2 次');
    });
    fireEvent.click(screen.getByTestId('workspace-snippet-copy-snip-1'));
    await waitFor(() => {
      expect(useSnippetSpy).toHaveBeenCalledWith('snip-1');
      expect(screen.getByTestId('workspace-snippet-count-snip-1')).toHaveTextContent('使用 3 次');
    });

    // 4. 切换同事通讯录：验证部门树、脱敏联系方式展示，严禁明文 PII
    fireEvent.click(screen.getByTestId('workspace-tab-directory'));
    await waitFor(() => {
      expect(screen.getByTestId('workspace-dept-101')).toHaveTextContent('基础架构组');
      expect(screen.getByTestId('workspace-colleague-card-9001')).toHaveTextContent('138****8001');
      expect(screen.getByTestId('workspace-colleague-card-9001')).toHaveTextContent(
        'c****@example.com',
      );
    });
  });

  it('Spotlight 在线 6 源防抖聚合含降级提示与路由分发、离线回退本机隔离库，停用扩展干净退回纯内核态', async () => {
    const user = makeUser(['workspace', 'workflow']);
    resetAllStores(user, 'authenticated');
    mockWindows('spotlight');

    const focusMainSpy = vi.fn();
    const searchPaths: string[] = [];

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeShellSnapshot(user, 'authenticated');
      if (cmd === 'profile_list') return makeRegistry(user);
      if (cmd === 'bookmarks_list') return [...DEFAULT_WEB_BOOKMARKS];
      if (cmd === 'clipboard_list') return { items: [], totalCount: 0, paused: false };
      if (cmd === 'ext_workspace_list_snippets') return [];
      if (cmd === 'window_focus_main') {
        focusMainSpy(args);
        return null;
      }
      if (cmd === 'window_hide_spotlight') return null;
      if (cmd === 'gateway_request') {
        const req = args as { path: string };
        if (req.path.startsWith('/admin/ext/workspace/search')) {
          searchPaths.push(req.path);
          return {
            keyword: '预算',
            totalHits: 2,
            groups: [
              {
                category: 'COLLEAGUE',
                order: 5,
                hits: [
                  {
                    category: 'COLLEAGUE',
                    id: '9001',
                    title: '陈默',
                    subtitle: '财务预算部 · 负责人',
                    badge: '同事',
                    bizUrl: '/ext/workspace/directory?userId=9001',
                  },
                ],
              },
              {
                category: 'WORKFLOW',
                order: 20,
                hits: [
                  {
                    category: 'WORKFLOW',
                    id: '5101',
                    title: '年度预算审批单',
                    subtitle: '部门审批',
                    badge: '审批',
                    bizUrl: '/ext/workflow?tab=todo&taskId=5101',
                  },
                ],
              },
            ],
            degradedCategories: ['DOCUMENT'],
          };
        }
      }
      if (cmd === 'ext_workspace_search_local') {
        return [
          {
            entityType: 'NOTE',
            clientUid: 'offline-n1',
            title: '本地离线预算备忘录',
            subtitle: '本地离线便签',
            badge: '便签',
            bizUrl: '/ext/workspace?tab=notes&id=offline-n1',
          },
        ];
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    // 1. 在线 6 源聚合检索 + degradedCategories 提示 + dispatchBizUrl 精准跳转主窗
    const activeWiring = resolveActiveExtensions(
      user.enabledExtensions,
      REGISTERED_EXTENSION_SLICES,
      user.permissions,
    );
    const { rerender } = render(
      <SpotlightView spotlightProviders={activeWiring.spotlightProviders} />,
    );

    const input = screen.getByTestId('spotlight-input');
    fireEvent.change(input, { target: { value: '预算' } });

    await waitFor(
      () => {
        expect(screen.getByTestId('spotlight-item-ext-ws-global-colleague-9001')).toBeInTheDocument();
        expect(screen.getByTestId('spotlight-item-ext-ws-global-workflow-5101')).toBeInTheDocument();
        expect(screen.getByTestId('spotlight-extension-notice')).toHaveTextContent(
          '部分检索源响应较慢已自动降级：文档与打印',
        );
      },
      { timeout: 1500 },
    );
    expect(searchPaths.some((p) => p.includes('/admin/ext/workspace/search'))).toBe(true);

    // 点击同事结果 -> dispatchBizUrl 映射为 /main/workspace?userId=9001&tab=directory
    fireEvent.click(screen.getByTestId('spotlight-item-ext-ws-global-colleague-9001'));
    await waitFor(() => {
      expect(focusMainSpy).toHaveBeenCalledWith({
        route: '/main/workspace?userId=9001&tab=directory',
      });
    });

    // 2. 切换离线受控工作态：自动回退本机隔离库检索
    useShellStore.setState({ authStatus: 'offline' });
    fireEvent.change(input, { target: { value: '离线预算' } });
    await waitFor(
      () => {
        expect(
          screen.getByTestId('spotlight-item-ext-ws-local-note-offline-n1'),
        ).toBeInTheDocument();
        expect(screen.getByTestId('spotlight-extension-notice')).toHaveTextContent('离线受控工作态');
      },
      { timeout: 1500 },
    );

    // 3. 停用 ext-workspace：Spotlight 干净退回纯内核态，无任何扩展检索结果或提示
    const pureWiring = resolveActiveExtensions([], REGISTERED_EXTENSION_SLICES, []);
    expect(pureWiring.spotlightProviders).toHaveLength(0);
    rerender(<SpotlightView spotlightProviders={pureWiring.spotlightProviders} />);
    expect(
      screen.queryByTestId('spotlight-item-ext-ws-local-note-offline-n1'),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId('spotlight-extension-notice')).not.toBeInTheDocument();
  });

  it('纯浏览器 28003 预览态经在线 sync/push 与 sync/pull 内存镜像完成冲突副本收敛', async () => {
    resetAllStores(makeUser(['workspace']), 'authenticated');

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/admin/ext/workspace/sync/push')) {
        return new Response(
          JSON.stringify({
            code: 200,
            msg: 'ok',
            data: {
              latestCursor: '15',
              results: [
                {
                  clientUid: 'browser-n1',
                  entityType: 'NOTE',
                  status: 'CONFLICT',
                  errorMessage: '远端便签版本已变更，请生成冲突副本',
                  id: '7001',
                  version: 2,
                  syncSeq: 15,
                  serverDeleted: false,
                  serverRecord: {
                    entityType: 'NOTE',
                    id: '7001',
                    clientUid: 'browser-n1',
                    version: 2,
                    syncSeq: 15,
                    deleted: false,
                    clientUpdatedAt: '2026-12-30 16:00:00',
                    note: {
                      title: '浏览器预览便签（云端）',
                      content: '云端合并版本',
                      pinned: false,
                      tags: ['预览'],
                    },
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/admin/ext/workspace/sync/pull')) {
        return new Response(
          JSON.stringify({
            code: 200,
            msg: 'ok',
            data: { nextCursor: '15', latestCursor: '15', hasMore: false, changes: [] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ code: 200, msg: 'ok', data: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    await saveWorkspaceNote({
      clientUid: 'browser-n1',
      title: '浏览器预览便签',
      content: '纯浏览器 28003 本地编辑正文',
      tags: ['预览'],
    });
    const outcome = await syncWorkspaceNow();
    expect(fetchMock).toHaveBeenCalled();
    expect(outcome.conflictCopies).toHaveLength(1);
    expect(outcome.conflictCopies[0]?.copyTitle).toMatch(
      /^浏览器预览便签（冲突副本 \d{4}-\d{2}-\d{2} \d{2}:\d{2}）$/,
    );
  });
});
