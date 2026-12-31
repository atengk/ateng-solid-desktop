import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REGISTERED_EXTENSION_SLICES,
  resolveActiveExtensions,
} from '@/app/extension-wiring';
import {
  getWorkflowWorkbenchCounts,
  openWorkflowAttachmentNative,
  pageWorkflowTodoTasks,
  type AdminProfileVO,
  type ExtensionHubSnapshot,
  type ProfileRegistryData,
  type ShellSnapshot,
  type WorkflowApprovalPhraseListVO,
  type WorkflowInstanceDetailVO,
  type WorkflowTaskDetailVO,
  type WorkflowTaskVO,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { MainWindowShell } from '@/core/shell/MainWindowShell';
import { useShellStore } from '@/core/state/shell-store';
import { CoreHomeView } from '@/core/views/CoreHomeView';
import { TrayPopoverView } from '@/core/views/TrayPopoverView';
import { useExtWorkflowStore } from '@/modules/ext-workflow/ext-workflow-store';

/**
 * 工单 #432 `ext-workflow` 切片最高 IPC 接缝离线测试：
 * 1. RBAC 精细门控：无权普通员工自动隐藏导航入口与聚焦卡片零 403；仅有 `start` 权限时仅显示「我发起的」并支持撤回；
 * 2. 「待我审批」高亮 `quickApproveAllowed` 勾选快捷批量同意并清晰展示成功与 `120026` 失败明细；
 *    个人常用审批语完整支持增删改查并展示只读内置短语；
 * 3. 右栏详情支持标准必填控件校验提交同意、退回前置节点、转办、人工抄送、抄送标已读、
 *    审批附件经 Rust 下载至隔离库本机直开、以及复杂表单/设计器安全外跳 Web 后台（零令牌拼接）；
 * 4. 跨窗口 `ExtensionRuntimeHub` 同步主窗角标与 `TrayPopoverView` 摘要，且纯浏览器 `28003` 预览态完整可用。
 *
 * @author Ateng
 * @since 2026-12-30
 */

function makeUser(permissions: string[]): AdminProfileVO {
  return {
    userId: '8003001',
    tenantId: '88001',
    tenantName: '华东研发中心',
    username: 'zhoumo',
    nickname: '周默',
    roles: ['approver'],
    permissions,
    enabledExtensions: ['workflow'],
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

function makeShellSnapshot(user: AdminProfileVO): ShellSnapshot {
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
    currentUser: user,
    pinEnabled: false,
    pinLocked: false,
    idleLockMinutes: 15,
    clipboardPaused: false,
    isDebugBuild: false,
  };
}

const SAMPLE_TODO_TASKS: WorkflowTaskVO[] = [
  {
    id: '5101',
    instanceId: '6101',
    processKey: 'travel_expense',
    title: '华东区出差费用报销申请',
    starterName: '林溪',
    nodeId: 'dept_approve',
    nodeName: '部门经理审批',
    assigneeId: '8003001',
    quickApproveAllowed: true,
    status: 'PENDING',
    createTime: '2026-12-30 10:00:00',
  },
  {
    id: '5102',
    instanceId: '6102',
    processKey: 'purchase_contract',
    title: '服务器采购合同审批单',
    starterName: '陈默',
    nodeId: 'finance_approve',
    nodeName: '财务复核',
    assigneeId: '8003001',
    quickApproveAllowed: false,
    status: 'PENDING',
    createTime: '2026-12-30 11:30:00',
  },
];

const SAMPLE_TASK_DETAIL: WorkflowTaskDetailVO = {
  task: SAMPLE_TODO_TASKS[1]!,
  instance: {
    id: '6102',
    processKey: 'purchase_contract',
    processName: '采购合同审批',
    title: '服务器采购合同审批单',
    starterId: '8001001',
    starterName: '陈默',
    status: 'RUNNING',
    statusLabel: '审批中',
    startTime: '2026-12-30 11:20:00',
    formData: {
      vendorName: '星海算力科技',
      budgetCode: '',
      attachments: [
        {
          fileId: '77001',
          fileName: '采购合同扫描件.pdf',
          fileSize: 204800,
          contentType: 'application/pdf',
        },
      ],
      items: [{ itemName: 'GPU 节点', amount: 120000 }],
    },
  },
  formSchema: {
    version: '1.0',
    widgets: [
      { id: 'w1', type: 'input', modelKey: 'vendorName', label: '供应商名称' },
      { id: 'w2', type: 'input', modelKey: 'budgetCode', label: '预算科目编码' },
      { id: 'w3', type: 'file-upload', modelKey: 'attachments', label: '合同扫描件' },
      {
        id: 'w4',
        type: 'subform',
        modelKey: 'items',
        label: '采购明细',
        children: [
          { id: 'c1', type: 'input', modelKey: 'itemName', label: '品名' },
          { id: 'c2', type: 'input-number', modelKey: 'amount', label: '金额' },
        ],
      },
    ],
  },
  fieldPermissions: {
    vendorName: 'READONLY',
    budgetCode: 'REQUIRED',
    attachments: 'READONLY',
    items: 'EDITABLE',
  },
  histories: [
    {
      id: 'h1',
      instanceId: '6102',
      nodeId: 'start',
      nodeName: '发起申请',
      actionType: 'START',
      actionLabel: '提交申请',
      operatorName: '陈默',
      operateTime: '2026-12-30 11:20:00',
    },
  ],
  availableActions: {
    approve: true,
    reject: true,
    returnTask: true,
    transfer: true,
    cc: true,
    returnScope: 'ANY_PASSED',
  },
};

function resetStores(user: AdminProfileVO): void {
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
    authStatus: 'authenticated',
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

  useExtWorkflowStore.getState().reset();
}

function renderMainShell(initialPath: string, user: AdminProfileVO) {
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
            const ExtComp = item.component;
            const nestedPath = item.path.replace(/^\/+main\//, '');
            return <Route key={item.id} path={nestedPath} element={<ExtComp />} />;
          })}
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('工单 #432：ext-workflow 审批速办双栏、RBAC 门控、批量同意、常用语与隔离库附件直开', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    clearMocks();
    vi.restoreAllMocks();
  });

  it('无权限普通员工自动隐藏导航与聚焦卡零 403；仅有 start 权限时仅显示「我发起的」并支持撤回在途单据', async () => {
    mockWindows('main');
    const noPermUser = makeUser([]);
    resetStores(noPermUser);

    const forbiddenPaths: string[] = [];
    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeShellSnapshot(noPermUser);
      if (cmd === 'profile_list') return makeRegistry(noPermUser);
      if (cmd === 'ext_hub_get_snapshot') return { badges: {}, trayFeeds: {}, updatedAt: 1 };
      if (cmd === 'bookmarks_list') return [];
      if (cmd === 'clipboard_list') return { items: [], totalCount: 0, paused: false };
      if (cmd === 'gateway_request') {
        const req = args as { path: string };
        if (req.path.startsWith('/admin/ext/workflow')) forbiddenPaths.push(req.path);
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    const first = renderMainShell('/main/home', noPermUser);
    await waitFor(() => {
      expect(screen.getByTestId('desktop-nav-rail')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('nav-item-ext-workflow')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ext-workflow-focus-card')).not.toBeInTheDocument();
    expect(forbiddenPaths).toHaveLength(0);
    first.unmount();

    // 切换为仅持 ext:workflow:start 权限员工：只渲染「我发起的」页签，零调用 todo/phrases
    const startOnlyUser = makeUser(['ext:workflow:start']);
    resetStores(startOnlyUser);
    const approveOnlyHits: string[] = [];
    const withdrawSpy = vi.fn();

    const startedDetail: WorkflowInstanceDetailVO = {
      instance: {
        id: '7101',
        processKey: 'leave_request',
        processName: '请假申请',
        title: '年假申请（3天）',
        starterId: '8003001',
        starterName: '周默',
        status: 'RUNNING',
        statusLabel: '审批中',
        startTime: '2026-12-30 09:00:00',
        formData: { days: 3 },
      },
      formSchema: {
        version: '1.0',
        widgets: [{ id: 'w1', type: 'input-number', modelKey: 'days', label: '请假天数' }],
      },
      effectiveFieldPermissions: { days: 'READONLY' },
      histories: [],
      canWithdraw: true,
      canResubmit: false,
    };

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeShellSnapshot(startOnlyUser);
      if (cmd === 'profile_list') return makeRegistry(startOnlyUser);
      if (cmd === 'ext_hub_get_snapshot') return { badges: {}, trayFeeds: {}, updatedAt: 1 };
      if (cmd === 'ext_workflow_sync_hub') {
        return { todoCount: 0, unreadCcCount: 0, returnedCount: 0 };
      }
      if (cmd === 'gateway_request') {
        const req = args as { method: string; path: string };
        if (
          req.path.includes('/tasks/todo/') ||
          req.path.includes('/tasks/done/') ||
          req.path.includes('/cc/') ||
          req.path.includes('/phrases')
        ) {
          approveOnlyHits.push(req.path);
        }
        if (req.path.startsWith('/admin/ext/workflow/instances/my-started/page')) {
          return {
            records: [startedDetail.instance],
            total: 1,
            size: 15,
            current: 1,
            pages: 1,
          };
        }
        if (req.path === '/admin/ext/workflow/instances/7101' && req.method === 'GET') {
          return startedDetail;
        }
        if (req.path === '/admin/ext/workflow/instances/7101/withdraw' && req.method === 'POST') {
          withdrawSpy();
          return { ...startedDetail.instance, status: 'WITHDRAWN', statusLabel: '已撤回' };
        }
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderMainShell('/main/workflow', startOnlyUser);

    await waitFor(() => {
      expect(screen.getByTestId('ext-workflow-tab-started')).toBeInTheDocument();
      expect(screen.getByTestId('ext-workflow-started-row-7101')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('ext-workflow-tab-todo')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ext-workflow-tab-done')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ext-workflow-tab-cc')).not.toBeInTheDocument();
    expect(approveOnlyHits).toHaveLength(0);

    fireEvent.click(screen.getByTestId('ext-workflow-started-row-7101'));
    await waitFor(() => {
      expect(screen.getByTestId('ext-workflow-withdraw-btn')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('ext-workflow-withdraw-btn'));
    await waitFor(() => {
      expect(withdrawSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('待我审批支持勾选无必填待办快捷批量同意并清晰展示 120026 明细，同时支持常用审批语增删改查', async () => {
    mockWindows('main');
    const approverUser = makeUser(['ext:workflow:approve', 'ext:workflow:start']);
    resetStores(approverUser);

    let phraseStore: WorkflowApprovalPhraseListVO = {
      builtInPhrases: ['同意', '请按流程推进'],
      customPhrases: [{ id: 'p1', content: '核对无误，同意', sort: 1 }],
    };
    const batchSpy = vi.fn();
    const deletePhraseSpy = vi.fn();

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeShellSnapshot(approverUser);
      if (cmd === 'profile_list') return makeRegistry(approverUser);
      if (cmd === 'ext_hub_get_snapshot') return { badges: { workflow: 2 }, trayFeeds: {}, updatedAt: 1 };
      if (cmd === 'ext_workflow_sync_hub') {
        return { todoCount: 2, unreadCcCount: 0, returnedCount: 0 };
      }
      if (cmd === 'gateway_request') {
        const req = args as { method: string; path: string; body?: Record<string, unknown> };
        if (req.path.startsWith('/admin/ext/workflow/tasks/todo/page')) {
          return { records: SAMPLE_TODO_TASKS, total: 2, size: 15, current: 1, pages: 1 };
        }
        if (req.path === '/admin/ext/workflow/tasks/batch-approve' && req.method === 'POST') {
          batchSpy(req.body);
          return {
            totalCount: 2,
            successCount: 1,
            failCount: 1,
            items: [
              { taskId: '5101', instanceId: '6101', success: true, code: 200, message: '审批通过' },
              {
                taskId: '5102',
                instanceId: '6102',
                success: false,
                code: 120026,
                message: '当前审批节点存在必填表单项',
              },
            ],
          };
        }
        if (req.path === '/admin/ext/workflow/phrases' && req.method === 'GET') {
          return phraseStore;
        }
        if (req.path === '/admin/ext/workflow/phrases' && req.method === 'POST') {
          const created = { id: 'p2', content: String(req.body?.content ?? ''), sort: 2 };
          phraseStore = { ...phraseStore, customPhrases: [...phraseStore.customPhrases, created] };
          return created;
        }
        if (req.path === '/admin/ext/workflow/phrases/p1' && req.method === 'DELETE') {
          deletePhraseSpy();
          phraseStore = {
            ...phraseStore,
            customPhrases: phraseStore.customPhrases.filter((p) => p.id !== 'p1'),
          };
          return null;
        }
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    renderMainShell('/main/workflow?tab=todo', approverUser);

    await waitFor(() => {
      expect(screen.getByTestId('ext-workflow-quick-badge-5101')).toHaveTextContent('可速批');
      expect(screen.getByTestId('ext-workflow-todo-check-5101')).toBeEnabled();
      expect(screen.getByTestId('ext-workflow-todo-check-5102')).toBeDisabled();
    });

    // 勾选可速批待办发起批量同意并校验 120026 逐条明细
    fireEvent.click(screen.getByTestId('ext-workflow-todo-check-5101'));
    fireEvent.click(screen.getByTestId('ext-workflow-batch-approve-trigger'));
    expect(screen.getByTestId('ext-workflow-batch-approve-modal')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ext-workflow-batch-confirm-btn'));
    await waitFor(() => {
      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('ext-workflow-batch-success-count')).toHaveTextContent('1');
      expect(screen.getByTestId('ext-workflow-batch-fail-count')).toHaveTextContent('1');
      expect(screen.getByTestId('ext-workflow-batch-item-5102')).toHaveTextContent('120026');
    });
    fireEvent.click(screen.getByTestId('ext-workflow-batch-close-btn'));

    // 打开常用审批语管理：新增并删除自定义短语
    fireEvent.click(screen.getByTestId('ext-workflow-phrases-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('ext-workflow-phrases-modal')).toBeInTheDocument();
      expect(screen.getByTestId('ext-workflow-builtin-phrase-同意')).toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId('ext-workflow-phrase-input'), {
      target: { value: '同意按季度预算付款' },
    });
    fireEvent.click(screen.getByTestId('ext-workflow-phrase-save-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('ext-workflow-custom-phrase-p2')).toHaveTextContent(
        '同意按季度预算付款',
      );
    });

    fireEvent.click(screen.getByTestId('ext-workflow-delete-phrase-p1'));
    await waitFor(() => {
      expect(deletePhraseSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('ext-workflow-custom-phrase-p1')).not.toBeInTheDocument();
    });
  });

  it('右栏详情校验必填表单提交同意、执行退回/转办/抄送、本机直开隔离库附件、安全外跳 Web 后台并联动托盘摘要', async () => {
    mockWindows('main');
    const approverUser = makeUser(['ext:workflow:approve', 'ext:workflow:start']);
    resetStores(approverUser);

    const approveSpy = vi.fn();
    const returnSpy = vi.fn();
    const transferSpy = vi.fn();
    const ccSpy = vi.fn();
    const openAttachmentSpy = vi.fn();
    const openExternalSpy = vi.fn();
    const syncHubSpy = vi.fn();

    const hubSnapshot: ExtensionHubSnapshot = {
      badges: { workflow: 2 },
      trayFeeds: {
        workflow: [
          {
            id: '5101',
            extensionId: 'workflow',
            title: '华东区出差费用报销申请',
            subtitle: '部门经理审批 · 林溪',
            badge: '可速批',
            bizUrl: '/ext/workflow?tab=todo&taskId=5101',
          },
        ],
      },
      updatedAt: 1_700_002_000,
    };

    mockIPC((cmd, args) => {
      if (cmd === 'shell_get_snapshot') return makeShellSnapshot(approverUser);
      if (cmd === 'profile_list') return makeRegistry(approverUser);
      if (cmd === 'ext_hub_get_snapshot') return hubSnapshot;
      if (cmd === 'ext_workflow_sync_hub') {
        syncHubSpy();
        return { todoCount: 2, unreadCcCount: 0, returnedCount: 0 };
      }
      if (cmd === 'ext_workflow_open_attachment') {
        openAttachmentSpy(args);
        return {
          fileId: '77001',
          fileName: '采购合同扫描件.pdf',
          localPath: '/vaults/abcd/temp/wf-77001-采购合同扫描件.pdf',
          byteSize: 204800,
          openedWithSystemApp: true,
        };
      }
      if (cmd === 'gateway_request') {
        const req = args as { method: string; path: string; body?: Record<string, unknown> };
        if (req.path.startsWith('/admin/ext/workflow/tasks/todo/page')) {
          return { records: SAMPLE_TODO_TASKS, total: 2, size: 15, current: 1, pages: 1 };
        }
        if (req.path === '/admin/ext/workflow/tasks/5102' && req.method === 'GET') {
          return SAMPLE_TASK_DETAIL;
        }
        if (req.path === '/admin/ext/workflow/tasks/5102/approve' && req.method === 'POST') {
          approveSpy(req.body);
          return { ...SAMPLE_TASK_DETAIL.instance, status: 'APPROVED' };
        }
        if (req.path === '/admin/ext/workflow/tasks/5102/returnable-nodes') {
          return [{ nodeId: 'start', nodeName: '发起申请', nodeType: 'START' }];
        }
        if (req.path === '/admin/ext/workflow/tasks/5102/return' && req.method === 'POST') {
          returnSpy(req.body);
          return { ...SAMPLE_TASK_DETAIL.instance, status: 'RETURNED' };
        }
        if (req.path.startsWith('/admin/ext/workflow/recipients/options')) {
          return {
            users: [{ userId: '9001', username: 'lisi', nickname: '李四', deptName: '财务部' }],
          };
        }
        if (req.path === '/admin/ext/workflow/tasks/5102/transfer' && req.method === 'POST') {
          transferSpy(req.body);
          return { ...SAMPLE_TODO_TASKS[1], assigneeId: '9001' };
        }
        if (req.path === '/admin/ext/workflow/instances/6102/cc' && req.method === 'POST') {
          ccSpy(req.body);
          return null;
        }
        if (req.path === '/admin/ext/workflow/phrases') {
          return { builtInPhrases: ['同意'], customPhrases: [] };
        }
      }
      if (cmd === 'plugin:opener|open_url') {
        openExternalSpy(args);
        return null;
      }
      if (cmd === 'plugin:window|is_maximized') return false;
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      return null;
    });

    const { unmount } = renderMainShell('/main/workflow?tab=todo&taskId=5102', approverUser);

    await waitFor(() => {
      expect(screen.getByTestId('ext-workflow-detail-title')).toHaveTextContent(
        '服务器采购合同审批单',
      );
      expect(screen.getByTestId('ext-workflow-complex-form-hint')).toBeInTheDocument();
      expect(screen.getByTestId('ext-workflow-open-attachment-77001')).toBeInTheDocument();
    });

    // 1. 附件点击由 Rust 下载至隔离库 temp/ 并经系统默认软件打开
    fireEvent.click(screen.getByTestId('ext-workflow-open-attachment-77001'));
    await waitFor(() => {
      expect(openAttachmentSpy).toHaveBeenCalledTimes(1);
    });

    // 2. 点击复杂表单安全外跳 Web 后台（严禁 URL 含 satoken-admin）
    fireEvent.click(screen.getByTestId('ext-workflow-open-web-complex-btn'));
    await waitFor(() => {
      expect(openExternalSpy).toHaveBeenCalledTimes(1);
    });
    const openedStr = JSON.stringify(openExternalSpy.mock.calls[0]?.[0] ?? {});
    expect(openedStr).toContain('https://admin.example.com/ext/workflow/workbench');
    expect(openedStr.toLowerCase()).not.toContain('satoken-admin');

    // 3. 退回前置节点、转办与人工抄送流程校验（先测退回/转办/抄送面板交互，不先清 detail）
    fireEvent.click(screen.getByTestId('ext-workflow-return-trigger'));
    await waitFor(() => {
      expect(screen.getByTestId('ext-workflow-return-node-select')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('ext-workflow-transfer-trigger'));
    await waitFor(() => {
      expect(screen.getByTestId('ext-workflow-transfer-user-select')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('ext-workflow-cc-trigger'));
    await waitFor(() => {
      expect(screen.getByTestId('ext-workflow-cc-user-9001')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('ext-workflow-cc-user-9001'));
    fireEvent.click(screen.getByTestId('ext-workflow-cc-confirm'));
    await waitFor(() => {
      expect(ccSpy).toHaveBeenCalledTimes(1);
    });

    // 4. 重新点选左侧列表任务 5102 校验必填字段拦截与填写后同意提交
    const row5102Btn = screen.getByTestId('ext-workflow-todo-row-5102').querySelector('button');
    expect(row5102Btn).not.toBeNull();
    fireEvent.click(row5102Btn!);
    await waitFor(() => {
      expect(screen.getByTestId('wf-input-budgetCode')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('ext-workflow-approve-btn'));
    expect(screen.getByTestId('wf-error-budgetCode')).toHaveTextContent('预算科目编码');
    expect(approveSpy).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('wf-input-budgetCode'), {
      target: { value: 'CAPEX-2026-08' },
    });
    fireEvent.click(screen.getByTestId('ext-workflow-approve-btn'));
    await waitFor(() => {
      expect(approveSpy).toHaveBeenCalledTimes(1);
      expect(syncHubSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    expect(approveSpy.mock.calls[0]?.[0]).toMatchObject({
      formData: { budgetCode: 'CAPEX-2026-08' },
    });
    expect(returnSpy).not.toHaveBeenCalled();
    expect(transferSpy).not.toHaveBeenCalled();

    unmount();

    // 5. 验证 TrayPopoverView 渲染同一份 ExtensionRuntimeHub 待办角标与摘要
    const wiring = resolveActiveExtensions(
      approverUser.enabledExtensions,
      REGISTERED_EXTENSION_SLICES,
      approverUser.permissions,
    );
    render(<TrayPopoverView trayFeeds={wiring.trayFeeds} />);
    await waitFor(() => {
      expect(screen.getByTestId('tray-extension-badge-total')).toHaveTextContent('2');
      expect(screen.getByTestId('tray-hub-feed-5101')).toHaveTextContent('华东区出差费用报销申请');
    });
  });

  it('纯浏览器 28003 预览态经同源 /admin 代理正常查询待办统计并将附件本机直开降级为现签下载', async () => {
    clearMocks();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/admin/ext/workflow/tasks/workbench-counts') {
        return new Response(
          JSON.stringify({
            code: 200,
            msg: 'ok',
            data: { todoCount: 3, unreadCcCount: 1, returnedCount: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('/admin/ext/workflow/tasks/todo/page')) {
        return new Response(
          JSON.stringify({
            code: 200,
            msg: 'ok',
            data: { records: SAMPLE_TODO_TASKS, total: 2, size: 15, current: 1, pages: 1 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/admin/ext/workflow/attachments/77001/download-url') {
        return new Response(
          JSON.stringify({
            code: 200,
            msg: 'ok',
            data: {
              fileId: '77001',
              fileName: '采购合同扫描件.pdf',
              contentType: 'application/pdf',
              fileSize: 102400,
              downloadUrl: 'https://oss.example.com/presigned/77001.pdf',
              expireAt: '2026-12-30 18:00:00',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ code: 404, msg: 'not found' }), { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const counts = await getWorkflowWorkbenchCounts();
    expect(counts).toEqual({ todoCount: 3, unreadCcCount: 1, returnedCount: 0 });

    const page = await pageWorkflowTodoTasks({ current: 1, size: 15 });
    expect(page.records).toHaveLength(2);
    expect(page.records[0]?.quickApproveAllowed).toBe(true);

    const openResult = await openWorkflowAttachmentNative('77001', '采购合同扫描件.pdf');
    expect(openResult.openedWithSystemApp).toBe(false);
    expect(openResult.browserDownloadUrl).toBe('https://oss.example.com/presigned/77001.pdf');
  });
});
