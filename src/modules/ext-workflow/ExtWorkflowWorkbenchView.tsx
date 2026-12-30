import {
  Check,
  CheckCheck,
  ClipboardCheck,
  Clock,
  ExternalLink,
  MessageSquarePlus,
  RefreshCw,
  RotateCcw,
  XCircle,
  Zap,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { hasRequiredPermissions } from '@/app/extension-wiring';
import {
  approveWorkflowTask,
  buildSafeWebAdminBookmarkUrl,
  getWorkflowInstanceDetail,
  getWorkflowTaskDetail,
  markWorkflowCcRead,
  markWorkflowCcReadBatch,
  normalizeDesktopApiError,
  openSafeExternalUrl,
  pageWorkflowCcRecords,
  pageWorkflowDoneTasks,
  pageWorkflowMyStarted,
  pageWorkflowTodoTasks,
  rejectWorkflowTask,
  withdrawWorkflowInstance,
  type WorkflowCcRecordVO,
  type WorkflowInstanceDetailVO,
  type WorkflowInstanceVO,
  type WorkflowTaskDetailVO,
  type WorkflowTaskHistoryVO,
  type WorkflowTaskVO,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';
import { useExtWorkflowStore } from './ext-workflow-store';
import { WorkflowBatchApproveModal, WorkflowExtraActionPanel } from './WorkflowActionDialogs';
import { WorkflowFormSection } from './WorkflowFormSection';
import { WorkflowPhrasesModal } from './WorkflowPhrasesModal';
import {
  collectWritableWorkflowFormData,
  parseWorkflowFormFields,
  validateRequiredWorkflowFields,
} from './workflow-form-utils';

/**
 * `ext-workflow` 桌面端「审批速办」四页签左列表右详情双栏主视图（`/main/workflow`）。
 *
 * 核心能力：
 * 1. 精细 RBAC 门控：`待我审批`、`我已审批`、`抄送给我` 需 `ext:workflow:approve`，`我发起的` 需 `ext:workflow:start`
 *    （均兼容 `*:*:*`），自动落位首个有权页签，无权页签绝不请求后端杜绝 `403`；
 * 2. 待办页签高亮 `quickApproveAllowed` 支持最多 20 条快捷批量同意 + 个人常用审批语增删改查；
 * 3. 右栏详情渲染动态字段权限表单（标准可写/必填校验 + 审批附件隔离库本机直开）、审批时间线与全套动作
 *    （同意 / 驳回 / 退回前置节点 / 转办 / 人工抄送 / 抄送标已读 / 撤回），操作完成后实时同步 `ExtensionRuntimeHub`；
 * 4. 发起新流程、流程设计器、退回重提与复杂表单编辑均提供带上下文的一键外跳 Web 后台按钮（严禁 URL 拼接令牌）。
 *
 * @author Ateng
 * @since 2026-12-30
 */

type WorkbenchTab = 'todo' | 'done' | 'cc' | 'started';

const PAGE_SIZE = 15;
const MAX_BATCH_APPROVE = 20;

const INSTANCE_STATUS_META: Record<string, { label: string; cls: string }> = {
  RUNNING: { label: '审批中', cls: 'bg-brand-soft text-brand' },
  RETURNED: { label: '已退回', cls: 'bg-warning-soft text-warning' },
  APPROVED: { label: '已通过', cls: 'bg-brand-soft text-brand' },
  REJECTED: { label: '已驳回', cls: 'bg-danger-soft text-danger' },
  WITHDRAWN: { label: '已撤回', cls: 'bg-subtle text-ink-secondary' },
  TERMINATED: { label: '已终止', cls: 'bg-danger-soft text-danger' },
};

function renderStatusPill(status: string, fallbackLabel?: string | null) {
  const meta = INSTANCE_STATUS_META[status] ?? {
    label: fallbackLabel || status,
    cls: 'bg-subtle text-ink-secondary',
  };
  return (
    <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${meta.cls}`}>
      {fallbackLabel || meta.label}
    </span>
  );
}

export function ExtWorkflowWorkbenchView() {
  const [searchParams, setSearchParams] = useSearchParams();

  const authStatus = useShellStore((s) => s.authStatus);
  const userPermissions = useShellStore((s) => s.userPermissions);
  const profiles = useShellStore((s) => s.profiles);
  const activeProfileId = useShellStore((s) => s.activeProfileId);

  const counts = useExtWorkflowStore((s) => s.counts);
  const phrases = useExtWorkflowStore((s) => s.phrases);
  const phrasesLoaded = useExtWorkflowStore((s) => s.phrasesLoaded);
  const refreshSeq = useExtWorkflowStore((s) => s.refreshSeq);
  const syncHub = useExtWorkflowStore((s) => s.syncHub);
  const loadPhrases = useExtWorkflowStore((s) => s.loadPhrases);

  const canApprove = hasRequiredPermissions(userPermissions, ['ext:workflow:approve']);
  const canStart = hasRequiredPermissions(userPermissions, ['ext:workflow:start']);

  const allowedTabs = useMemo<WorkbenchTab[]>(() => {
    const tabs: WorkbenchTab[] = [];
    if (canApprove) {
      tabs.push('todo', 'done', 'cc');
    }
    if (canStart) {
      tabs.push('started');
    }
    return tabs;
  }, [canApprove, canStart]);

  const rawTab = searchParams.get('tab') as WorkbenchTab | null;
  const activeTab: WorkbenchTab =
    rawTab && allowedTabs.includes(rawTab) ? rawTab : (allowedTabs[0] ?? 'started');
  const selectedTaskId = searchParams.get('taskId');
  const selectedInstanceId = searchParams.get('instanceId');

  // 列表分页与数据状态
  const [pageCurrent, setPageCurrent] = useState(1);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(1);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [ccReadFilter, setCcReadFilter] = useState<'' | 'UNREAD' | 'READ'>('');
  const [startedKeyword, setStartedKeyword] = useState('');

  const [todoRows, setTodoRows] = useState<WorkflowTaskVO[]>([]);
  const [doneRows, setDoneRows] = useState<WorkflowTaskVO[]>([]);
  const [ccRows, setCcRows] = useState<WorkflowCcRecordVO[]>([]);
  const [startedRows, setStartedRows] = useState<WorkflowInstanceVO[]>([]);

  // 批量勾选集合
  const [checkedTodoIds, setCheckedTodoIds] = useState<string[]>([]);
  const [checkedCcIds, setCheckedCcIds] = useState<string[]>([]);
  const [batchModalOpen, setBatchModalOpen] = useState(false);
  const [phrasesModalOpen, setPhrasesModalOpen] = useState(false);

  // 右栏详情状态
  const [detailLoading, setDetailLoading] = useState(false);
  const [taskDetail, setTaskDetail] = useState<WorkflowTaskDetailVO | null>(null);
  const [instanceDetail, setInstanceDetail] = useState<WorkflowInstanceDetailVO | null>(null);

  // 办理表单与审批意见状态
  const [formValues, setFormValues] = useState<Record<string, unknown>>({});
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const [comment, setComment] = useState('');
  const [submittingAction, setSubmittingAction] = useState(false);
  const [syncing, setSyncing] = useState(false);

  // 持有 approve 权限时预拉取常用审批语
  useEffect(() => {
    if (authStatus !== 'authenticated' || !canApprove || phrasesLoaded) {
      return;
    }
    void loadPhrases().catch(() => {});
  }, [authStatus, canApprove, phrasesLoaded, loadPhrases]);

  // 加载当前页签列表数据
  useEffect(() => {
    if (authStatus !== 'authenticated' || allowedTabs.length === 0) {
      return;
    }
    let cancelled = false;

    const loadList = async () => {
      try {
        if (activeTab === 'todo' && canApprove) {
          const res = await pageWorkflowTodoTasks({ current: pageCurrent, size: PAGE_SIZE });
          if (cancelled) return;
          setTodoRows(res.records);
          setTotal(res.total);
          setPages(res.pages);
        } else if (activeTab === 'done' && canApprove) {
          const res = await pageWorkflowDoneTasks({ current: pageCurrent, size: PAGE_SIZE });
          if (cancelled) return;
          setDoneRows(res.records);
          setTotal(res.total);
          setPages(res.pages);
        } else if (activeTab === 'cc' && canApprove) {
          const res = await pageWorkflowCcRecords({
            current: pageCurrent,
            size: PAGE_SIZE,
            readStatus: ccReadFilter || undefined,
          });
          if (cancelled) return;
          setCcRows(res.records);
          setTotal(res.total);
          setPages(res.pages);
        } else if (activeTab === 'started' && canStart) {
          const res = await pageWorkflowMyStarted({
            current: pageCurrent,
            size: PAGE_SIZE,
            titleKeyword: startedKeyword.trim() || undefined,
          });
          if (cancelled) return;
          setStartedRows(res.records);
          setTotal(res.total);
          setPages(res.pages);
        }
        setListError(null);
        setListLoading(false);
      } catch (err) {
        if (cancelled) return;
        setListError(normalizeDesktopApiError(err).msg);
        setListLoading(false);
      }
    };

    void loadList();
    return () => {
      cancelled = true;
    };
  }, [
    authStatus,
    allowedTabs.length,
    activeTab,
    canApprove,
    canStart,
    pageCurrent,
    ccReadFilter,
    startedKeyword,
    refreshSeq,
    reloadNonce,
  ]);

  // 加载右侧详情（按 taskId 或 instanceId）
  useEffect(() => {
    if (authStatus !== 'authenticated') {
      return;
    }
    if (!selectedTaskId && !selectedInstanceId) {
      return;
    }
    let cancelled = false;

    const loadDetail = async () => {
      try {
        if (selectedTaskId && (activeTab === 'todo' || activeTab === 'done') && canApprove) {
          const detail = await getWorkflowTaskDetail(selectedTaskId);
          if (cancelled) return;
          setTaskDetail(detail);
          setInstanceDetail(null);
          setFormValues({ ...(detail.instance.formData ?? {}) });
          setFormErrors({});
          setComment('');
          setDetailLoading(false);
          return;
        }
        if (selectedInstanceId) {
          const detail = await getWorkflowInstanceDetail(selectedInstanceId);
          if (cancelled) return;
          setInstanceDetail(detail);
          setTaskDetail(null);
          setFormValues({ ...(detail.instance.formData ?? {}) });
          setFormErrors({});
          setComment('');
          setDetailLoading(false);
        }
      } catch (err) {
        if (cancelled) return;
        setDetailLoading(false);
        toast.error(normalizeDesktopApiError(err).msg);
      }
    };

    void loadDetail();
    return () => {
      cancelled = true;
    };
  }, [authStatus, activeTab, selectedTaskId, selectedInstanceId, canApprove, reloadNonce]);

  const activeInstance = taskDetail?.instance ?? instanceDetail?.instance ?? null;
  const activeSchema = taskDetail?.formSchema ?? instanceDetail?.formSchema ?? null;
  const activePermissions =
    taskDetail?.fieldPermissions ?? instanceDetail?.effectiveFieldPermissions ?? null;
  const activeHistories: WorkflowTaskHistoryVO[] =
    taskDetail?.histories ?? instanceDetail?.histories ?? [];
  const isTodoEditable = Boolean(
    activeTab === 'todo' &&
      taskDetail &&
      taskDetail.task.status === 'PENDING' &&
      taskDetail.availableActions.approve,
  );

  const { fields: parsedFields, hasComplexEditableFields } = useMemo(
    () => parseWorkflowFormFields(activeSchema, activePermissions, isTodoEditable),
    [activeSchema, activePermissions, isTodoEditable],
  );

  const selectedQuickTasks = useMemo(
    () => todoRows.filter((row) => checkedTodoIds.includes(row.id) && row.quickApproveAllowed),
    [todoRows, checkedTodoIds],
  );

  const quickPhrases = useMemo(
    () => [
      ...phrases.customPhrases.map((p) => p.content),
      ...phrases.builtInPhrases,
    ].slice(0, 6),
    [phrases],
  );

  const openWebAdminPath = async (relativePath: string) => {
    const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;
    const webBase = (activeProfile?.webAdminUrl || BRAND_CONFIG.defaultWebAdminUrl || '').trim();
    if (!webBase) {
      toast.info('尚未配置配套 Web 后台地址，请在连接环境设置中补充');
      return;
    }
    try {
      const safeUrl = buildSafeWebAdminBookmarkUrl(webBase, relativePath);
      await openSafeExternalUrl(safeUrl);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const switchTab = (nextTab: WorkbenchTab) => {
    setListLoading(true);
    setPageCurrent(1);
    setCheckedTodoIds([]);
    setCheckedCcIds([]);
    setTaskDetail(null);
    setInstanceDetail(null);
    const next = new URLSearchParams();
    next.set('tab', nextTab);
    setSearchParams(next, { replace: true });
  };

  const selectTaskRow = (task: WorkflowTaskVO) => {
    setDetailLoading(true);
    const next = new URLSearchParams(searchParams);
    next.set('tab', activeTab);
    next.set('taskId', task.id);
    next.set('instanceId', task.instanceId);
    setSearchParams(next, { replace: true });
  };

  const selectInstanceRow = (instanceId: string) => {
    setDetailLoading(true);
    const next = new URLSearchParams(searchParams);
    next.set('tab', activeTab);
    next.delete('taskId');
    next.set('instanceId', instanceId);
    setSearchParams(next, { replace: true });
  };

  const handleRefreshAll = async () => {
    setSyncing(true);
    try {
      await syncHub();
      setReloadNonce((n) => n + 1);
      toast.success('审批列表与待办角标已同步');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setSyncing(false);
    }
  };

  const handleAfterMutation = async (clearDetail = true) => {
    if (clearDetail) {
      setTaskDetail(null);
      setInstanceDetail(null);
      const next = new URLSearchParams(searchParams);
      next.delete('taskId');
      next.delete('instanceId');
      setSearchParams(next, { replace: true });
    }
    setCheckedTodoIds([]);
    setCheckedCcIds([]);
    setReloadNonce((n) => n + 1);
    await syncHub().catch(() => {});
  };

  const toggleTodoCheck = (task: WorkflowTaskVO) => {
    if (!task.quickApproveAllowed) return;
    setCheckedTodoIds((prev) => {
      if (prev.includes(task.id)) {
        return prev.filter((id) => id !== task.id);
      }
      if (prev.length >= MAX_BATCH_APPROVE) {
        toast.warning(`单次快捷批量同意最多勾选 ${MAX_BATCH_APPROVE} 条待办`);
        return prev;
      }
      return [...prev, task.id];
    });
  };

  const handleApproveCurrent = async () => {
    if (!taskDetail) return;
    const errors = validateRequiredWorkflowFields(parsedFields, formValues);
    if (Object.keys(errors).length > 0) {
      setFormErrors(errors);
      toast.warning('请先完整填写当前节点标红的必填表单项');
      return;
    }
    setSubmittingAction(true);
    try {
      const writableData = collectWritableWorkflowFormData(parsedFields, formValues);
      await approveWorkflowTask(taskDetail.task.id, {
        comment: comment.trim() || undefined,
        ...(Object.keys(writableData).length > 0 ? { formData: writableData } : {}),
      });
      toast.success('已同意通过该审批待办');
      await handleAfterMutation(true);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setSubmittingAction(false);
    }
  };

  const handleRejectCurrent = async () => {
    if (!taskDetail) return;
    setSubmittingAction(true);
    try {
      await rejectWorkflowTask(taskDetail.task.id, {
        comment: comment.trim() || undefined,
      });
      toast.success('已驳回终止该审批流程');
      await handleAfterMutation(true);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setSubmittingAction(false);
    }
  };

  const handleMarkSingleCcRead = async (cc: WorkflowCcRecordVO) => {
    try {
      await markWorkflowCcRead(cc.id);
      setCcRows((prev) =>
        prev.map((row) => (row.id === cc.id ? { ...row, readStatus: 'READ' } : row)),
      );
      await syncHub().catch(() => {});
      toast.success('已标记该条抄送为已读');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const handleMarkBatchCcRead = async () => {
    if (checkedCcIds.length === 0) return;
    try {
      await markWorkflowCcReadBatch(checkedCcIds);
      setCcRows((prev) =>
        prev.map((row) =>
          checkedCcIds.includes(row.id) ? { ...row, readStatus: 'READ' } : row,
        ),
      );
      setCheckedCcIds([]);
      await syncHub().catch(() => {});
      toast.success('已批量标记选中抄送为已读');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const handleWithdrawInstance = async () => {
    if (!instanceDetail) return;
    setSubmittingAction(true);
    try {
      await withdrawWorkflowInstance(instanceDetail.instance.id, comment.trim() || undefined);
      toast.success('已撤回该在途审批流程');
      await handleAfterMutation(false);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setSubmittingAction(false);
    }
  };

  const tabMeta: Record<WorkbenchTab, { label: string; badge?: number }> = {
    todo: { label: '待我审批', badge: counts.todoCount },
    done: { label: '我已审批' },
    cc: { label: '抄送给我', badge: counts.unreadCcCount },
    started: { label: '我发起的', badge: counts.returnedCount },
  };

  const activeWebContextPath = taskDetail
    ? `/ext/workflow/workbench?taskId=${encodeURIComponent(taskDetail.task.id)}`
    : instanceDetail
      ? `/ext/workflow/workbench?instanceId=${encodeURIComponent(instanceDetail.instance.id)}`
      : '/ext/workflow/workbench';

  return (
    <div
      data-testid="ext-workflow-workbench-view"
      className="mx-auto flex h-full w-full max-w-6xl flex-col gap-3"
    >
      {/* 顶部标题与 Web 后台快捷直达 */}
      <header className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-[var(--solid-desktop-radius-md)] bg-brand-soft text-brand">
            <ClipboardCheck className="h-4 w-4" aria-hidden="true" />
          </div>
          <div>
            <h1 className="text-base font-semibold tracking-tight text-ink">审批速办</h1>
            <p className="text-[11px] text-ink-secondary">
              极速处理待办、复用常用审批语并本机直开隔离库附件；流程设计与发起新流程一键直达配套 Web 后台。
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="ext-workflow-sync-btn"
            disabled={syncing || authStatus !== 'authenticated'}
            onClick={() => void handleRefreshAll()}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>同步刷新</span>
          </Button>

          {canApprove ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="ext-workflow-phrases-btn"
              onClick={() => {
                setPhrasesModalOpen(true);
                void loadPhrases().catch(() => {});
              }}
            >
              <MessageSquarePlus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>常用审批语</span>
            </Button>
          ) : null}

          {canStart ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="ext-workflow-open-web-start-btn"
              onClick={() => void openWebAdminPath('/ext/workflow/start')}
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Web 发起流程</span>
            </Button>
          ) : null}

          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="ext-workflow-open-web-designer-btn"
            onClick={() => void openWebAdminPath('/ext/workflow/definition')}
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            <span>流程设计器</span>
          </Button>
        </div>
      </header>

      {/* 四页签导航条 + 页签内快捷操作 */}
      <section className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface px-3 py-2 shadow-xs">
        <div role="tablist" aria-label="审批工作台页签" className="flex flex-wrap items-center gap-1">
          {allowedTabs.map((tabKey) => {
            const meta = tabMeta[tabKey];
            const selected = activeTab === tabKey;
            return (
              <button
                key={tabKey}
                type="button"
                role="tab"
                aria-selected={selected}
                data-testid={`ext-workflow-tab-${tabKey}`}
                onClick={() => switchTab(tabKey)}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--solid-desktop-radius-md)] px-3 py-1.5 text-xs font-medium transition-colors ${
                  selected
                    ? 'bg-brand-soft text-brand'
                    : 'text-ink-secondary hover:bg-subtle hover:text-ink'
                }`}
              >
                <span>{meta.label}</span>
                {meta.badge && meta.badge > 0 ? (
                  <span className="rounded-full bg-brand px-1.5 py-0.2 font-mono text-[10px] font-semibold text-brand-ink tabular-nums">
                    {meta.badge > 99 ? '99+' : meta.badge}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        {/* 待办批量同意入口 / 抄送批量已读 / 我发起的关键词筛选 */}
        <div className="flex items-center gap-2">
          {activeTab === 'todo' ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid="ext-workflow-batch-approve-trigger"
              disabled={selectedQuickTasks.length === 0}
              onClick={() => setBatchModalOpen(true)}
            >
              <Zap className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                快捷批量同意 ({selectedQuickTasks.length}/{MAX_BATCH_APPROVE})
              </span>
            </Button>
          ) : null}

          {activeTab === 'cc' ? (
            <>
              <select
                aria-label="抄送阅读状态筛选"
                value={ccReadFilter}
                onChange={(e) => {
                  setPageCurrent(1);
                  setCcReadFilter(e.target.value as '' | 'UNREAD' | 'READ');
                }}
                className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2 text-xs text-ink outline-none focus:border-brand"
              >
                <option value="">全部抄送</option>
                <option value="UNREAD">仅未读</option>
                <option value="READ">仅已读</option>
              </select>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="ext-workflow-cc-read-batch-btn"
                disabled={checkedCcIds.length === 0}
                onClick={() => void handleMarkBatchCcRead()}
              >
                <CheckCheck className="h-3.5 w-3.5" aria-hidden="true" />
                <span>批量标已读 ({checkedCcIds.length})</span>
              </Button>
            </>
          ) : null}

          {activeTab === 'started' ? (
            <input
              type="text"
              data-testid="ext-workflow-started-search"
              placeholder="按流程标题筛选…"
              value={startedKeyword}
              onChange={(e) => {
                setPageCurrent(1);
                setStartedKeyword(e.target.value);
              }}
              className="h-8 w-44 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 text-xs text-ink outline-none focus:border-brand"
            />
          ) : null}
        </div>
      </section>

      {/* 主体双栏：左列表 + 右详情 */}
      <section className="grid min-h-[460px] flex-1 grid-cols-1 gap-3 lg:grid-cols-12">
        {/* 左列表 */}
        <div
          data-testid="ext-workflow-list"
          className="flex flex-col justify-between rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface shadow-xs lg:col-span-5"
        >
          <div className="flex-1 divide-y divide-border-light overflow-y-auto">
            {authStatus !== 'authenticated' ? (
              <div className="p-6 text-center text-xs text-ink-muted">
                当前处于离线受控态，网络恢复后将自动同步审批待办列表。
              </div>
            ) : listError ? (
              <div className="p-6 text-center text-xs text-danger">{listError}</div>
            ) : listLoading ? (
              <div className="p-6 text-center text-xs text-ink-muted">正在加载审批列表…</div>
            ) : activeTab === 'todo' ? (
              todoRows.length === 0 ? (
                <div className="p-8 text-center text-xs text-ink-muted">暂无待我审批任务</div>
              ) : (
                todoRows.map((task) => {
                  const isSelected = selectedTaskId === task.id;
                  const isChecked = checkedTodoIds.includes(task.id);
                  const checkDisabled =
                    !task.quickApproveAllowed ||
                    (!isChecked && checkedTodoIds.length >= MAX_BATCH_APPROVE);
                  return (
                    <div
                      key={task.id}
                      data-testid={`ext-workflow-todo-row-${task.id}`}
                      className={`flex items-start gap-2.5 px-3 py-3 transition-colors ${
                        isSelected ? 'bg-brand-soft/60' : 'hover:bg-subtle'
                      }`}
                    >
                      <input
                        type="checkbox"
                        aria-label={`勾选批量同意 ${task.title || task.id}`}
                        data-testid={`ext-workflow-todo-check-${task.id}`}
                        checked={isChecked}
                        disabled={checkDisabled}
                        title={
                          task.quickApproveAllowed
                            ? '勾选加入快捷批量同意'
                            : '该节点存在必填表单项，需打开右栏填写后单条同意'
                        }
                        onChange={() => toggleTodoCheck(task)}
                        className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--solid-desktop-brand)] disabled:cursor-not-allowed disabled:opacity-40"
                      />
                      <button
                        type="button"
                        onClick={() => selectTaskRow(task)}
                        className="min-w-0 flex-1 cursor-pointer text-left"
                      >
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-semibold text-ink">
                            {task.title || `待办 #${task.id}`}
                          </span>
                          {task.quickApproveAllowed ? (
                            <span
                              data-testid={`ext-workflow-quick-badge-${task.id}`}
                              className="inline-flex shrink-0 items-center gap-0.5 rounded bg-brand-soft px-1.5 py-0.2 text-[10px] font-medium text-brand"
                            >
                              <Zap className="h-2.5 w-2.5" aria-hidden="true" />
                              <span>可速批</span>
                            </span>
                          ) : (
                            <span className="shrink-0 rounded bg-warning-soft px-1.5 py-0.2 text-[10px] text-warning">
                              含必填项
                            </span>
                          )}
                        </div>
                        <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-ink-secondary">
                          <span className="truncate">
                            {task.nodeName || task.nodeId} · 发起人 {task.starterName || '—'}
                          </span>
                          <span className="shrink-0 font-mono text-[10px] text-ink-muted">
                            {task.createTime ? task.createTime.slice(5, 16) : ''}
                          </span>
                        </div>
                      </button>
                    </div>
                  );
                })
              )
            ) : activeTab === 'done' ? (
              doneRows.length === 0 ? (
                <div className="p-8 text-center text-xs text-ink-muted">暂无我已审批记录</div>
              ) : (
                doneRows.map((task) => (
                  <button
                    key={task.id}
                    type="button"
                    data-testid={`ext-workflow-done-row-${task.id}`}
                    onClick={() => selectTaskRow(task)}
                    className={`flex w-full cursor-pointer flex-col gap-1 px-3.5 py-3 text-left transition-colors ${
                      selectedTaskId === task.id ? 'bg-brand-soft/60' : 'hover:bg-subtle'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-semibold text-ink">
                        {task.title || `任务 #${task.id}`}
                      </span>
                      {renderStatusPill(task.status, task.statusLabel)}
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-ink-secondary">
                      <span className="truncate">
                        {task.nodeName || task.nodeId} · 发起人 {task.starterName || '—'}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-ink-muted">
                        {task.finishTime ? task.finishTime.slice(5, 16) : ''}
                      </span>
                    </div>
                  </button>
                ))
              )
            ) : activeTab === 'cc' ? (
              ccRows.length === 0 ? (
                <div className="p-8 text-center text-xs text-ink-muted">暂无抄送给我的记录</div>
              ) : (
                ccRows.map((cc) => {
                  const isUnread = cc.readStatus === 'UNREAD';
                  const isChecked = checkedCcIds.includes(cc.id);
                  return (
                    <div
                      key={cc.id}
                      data-testid={`ext-workflow-cc-row-${cc.id}`}
                      className={`flex items-start gap-2.5 px-3 py-3 transition-colors ${
                        selectedInstanceId === cc.instanceId ? 'bg-brand-soft/60' : 'hover:bg-subtle'
                      }`}
                    >
                      <input
                        type="checkbox"
                        aria-label={`选择抄送 ${cc.title || cc.id}`}
                        disabled={!isUnread}
                        checked={isChecked}
                        onChange={(e) =>
                          setCheckedCcIds((prev) =>
                            e.target.checked
                              ? [...prev, cc.id]
                              : prev.filter((id) => id !== cc.id),
                          )
                        }
                        className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--solid-desktop-brand)] disabled:opacity-40"
                      />
                      <button
                        type="button"
                        onClick={() => selectInstanceRow(cc.instanceId)}
                        className="min-w-0 flex-1 cursor-pointer text-left"
                      >
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`h-2 w-2 shrink-0 rounded-full ${
                              isUnread ? 'bg-brand' : 'bg-transparent'
                            }`}
                          />
                          <span
                            className={`truncate text-xs ${
                              isUnread ? 'font-semibold text-ink' : 'text-ink-secondary'
                            }`}
                          >
                            {cc.title || `实例 #${cc.instanceId}`}
                          </span>
                        </div>
                        <div className="mt-1 flex items-center justify-between text-[11px] text-ink-muted">
                          <span className="truncate">
                            抄送人 {cc.senderName || '系统'} · {cc.nodeName || '流程抄送'}
                          </span>
                          <span className="shrink-0 font-mono text-[10px]">
                            {cc.createTime ? cc.createTime.slice(5, 16) : ''}
                          </span>
                        </div>
                      </button>
                      {isUnread ? (
                        <button
                          type="button"
                          data-testid={`ext-workflow-cc-read-${cc.id}`}
                          onClick={() => void handleMarkSingleCcRead(cc)}
                          className="shrink-0 cursor-pointer rounded bg-subtle px-2 py-1 text-[10px] text-brand hover:bg-brand-soft"
                        >
                          标已读
                        </button>
                      ) : null}
                    </div>
                  );
                })
              )
            ) : startedRows.length === 0 ? (
              <div className="p-8 text-center text-xs text-ink-muted">暂无我发起的流程申请</div>
            ) : (
              startedRows.map((inst) => (
                <button
                  key={inst.id}
                  type="button"
                  data-testid={`ext-workflow-started-row-${inst.id}`}
                  onClick={() => selectInstanceRow(inst.id)}
                  className={`flex w-full cursor-pointer flex-col gap-1 px-3.5 py-3 text-left transition-colors ${
                    selectedInstanceId === inst.id ? 'bg-brand-soft/60' : 'hover:bg-subtle'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-semibold text-ink">{inst.title}</span>
                    {renderStatusPill(inst.status, inst.statusLabel)}
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-ink-secondary">
                    <span className="truncate">{inst.processName || inst.processKey}</span>
                    <span className="shrink-0 font-mono text-[10px] text-ink-muted">
                      {inst.startTime ? inst.startTime.slice(5, 16) : ''}
                    </span>
                  </div>
                </button>
              ))
            )}
          </div>

          <footer className="flex items-center justify-between border-t border-border-light px-3 py-2 text-[11px] text-ink-secondary">
            <span>
              共 <strong className="font-mono text-ink">{total}</strong> 条 · 第 {pageCurrent} /{' '}
              {pages} 页
            </span>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pageCurrent <= 1}
                onClick={() => {
                  setListLoading(true);
                  setPageCurrent((p) => Math.max(1, p - 1));
                }}
              >
                上一页
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pageCurrent >= pages}
                onClick={() => {
                  setListLoading(true);
                  setPageCurrent((p) => Math.min(pages, p + 1));
                }}
              >
                下一页
              </Button>
            </div>
          </footer>
        </div>

        {/* 右详情 */}
        <article
          data-testid="ext-workflow-detail"
          className="flex flex-col gap-4 overflow-y-auto rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-5 shadow-xs lg:col-span-7"
        >
          {detailLoading ? (
            <div className="flex flex-1 items-center justify-center text-xs text-ink-muted">
              正在加载审批详情与动态表单…
            </div>
          ) : !activeInstance ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center text-ink-muted">
              <ClipboardCheck className="h-7 w-7 opacity-40" aria-hidden="true" />
              <p className="text-xs">从左侧列表选择任意审批单查看表单内容、审批进度并快速办理。</p>
            </div>
          ) : (
            <>
              {/* 审批单头信息 */}
              <div className="border-b border-border-light pb-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {renderStatusPill(activeInstance.status, activeInstance.statusLabel)}
                    <span className="rounded bg-subtle px-2 py-0.5 text-[11px] text-ink-secondary">
                      {activeInstance.processName || activeInstance.processKey}
                    </span>
                    {taskDetail?.task.nodeName ? (
                      <span className="rounded bg-brand-soft px-2 py-0.5 text-[11px] font-medium text-brand">
                        当前节点：{taskDetail.task.nodeName}
                      </span>
                    ) : null}
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="ext-workflow-detail-open-web-btn"
                    onClick={() => void openWebAdminPath(activeWebContextPath)}
                  >
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>在 Web 后台打开</span>
                  </Button>
                </div>

                <h2
                  data-testid="ext-workflow-detail-title"
                  className="mt-2 text-base font-semibold text-ink"
                >
                  {activeInstance.title}
                </h2>
                <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px] text-ink-muted">
                  <span>发起人：{activeInstance.starterName || activeInstance.starterId}</span>
                  {activeInstance.startTime ? (
                    <span className="font-mono">发起时间：{activeInstance.startTime}</span>
                  ) : null}
                  <span className="font-mono">单号：#{activeInstance.id}</span>
                </div>
              </div>

              {/* 动态表单与附件区 */}
              <section>
                <h3 className="mb-2 text-xs font-semibold text-ink">申请表单</h3>
                <WorkflowFormSection
                  fields={parsedFields}
                  values={formValues}
                  errors={formErrors}
                  hasComplexEditableFields={hasComplexEditableFields}
                  onChangeValue={(key, val) => {
                    setFormValues((prev) => ({ ...prev, [key]: val }));
                    if (formErrors[key]) {
                      setFormErrors((prev) => {
                        const next = { ...prev };
                        delete next[key];
                        return next;
                      });
                    }
                  }}
                  onOpenWebFallback={() => void openWebAdminPath(activeWebContextPath)}
                />
              </section>

              {/* 待我审批动作办理区 */}
              {isTodoEditable && taskDetail ? (
                <section
                  data-testid="ext-workflow-approve-bar"
                  className="flex flex-col gap-2.5 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas p-3.5"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-ink">审批意见与办理动作</span>
                    <button
                      type="button"
                      onClick={() => setPhrasesModalOpen(true)}
                      className="cursor-pointer text-[11px] text-brand hover:underline"
                    >
                      管理常用语
                    </button>
                  </div>

                  {quickPhrases.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {quickPhrases.map((text) => (
                        <button
                          key={text}
                          type="button"
                          onClick={() => setComment(text)}
                          className="cursor-pointer rounded-full border border-border bg-surface px-2 py-0.5 text-[11px] text-ink-secondary hover:border-brand hover:text-brand"
                        >
                          {text}
                        </button>
                      ))}
                    </div>
                  ) : null}

                  <textarea
                    rows={2}
                    maxLength={500}
                    data-testid="ext-workflow-comment-input"
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                    placeholder="填写审批意见（同意时可选，驳回/退回建议写明理由）…"
                    className="rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand"
                  />

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      data-testid="ext-workflow-approve-btn"
                      disabled={submittingAction}
                      onClick={() => void handleApproveCurrent()}
                    >
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{submittingAction ? '提交中…' : '同意'}</span>
                    </Button>

                    {taskDetail.availableActions.reject ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        data-testid="ext-workflow-reject-btn"
                        disabled={submittingAction}
                        onClick={() => void handleRejectCurrent()}
                      >
                        <XCircle className="h-3.5 w-3.5 text-danger" aria-hidden="true" />
                        <span>驳回</span>
                      </Button>
                    ) : null}
                  </div>

                  <WorkflowExtraActionPanel
                    taskId={taskDetail.task.id}
                    instanceId={taskDetail.instance.id}
                    availableActions={taskDetail.availableActions}
                    comment={comment}
                    onActionDone={() => void handleAfterMutation(true)}
                  />
                </section>
              ) : null}

              {/* 我发起的：撤回 / 退回重提入口 */}
              {instanceDetail && (instanceDetail.canWithdraw || instanceDetail.canResubmit) ? (
                <section
                  data-testid="ext-workflow-starter-actions"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3.5 py-2.5"
                >
                  <span className="text-xs text-ink-secondary">发起人快捷操作</span>
                  <div className="flex items-center gap-2">
                    {instanceDetail.canWithdraw ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        data-testid="ext-workflow-withdraw-btn"
                        disabled={submittingAction}
                        onClick={() => void handleWithdrawInstance()}
                      >
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>撤回流程</span>
                      </Button>
                    ) : null}
                    {instanceDetail.canResubmit ? (
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        data-testid="ext-workflow-resubmit-web-btn"
                        onClick={() => void openWebAdminPath(activeWebContextPath)}
                      >
                        <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>前往 Web 后台修改重提</span>
                      </Button>
                    ) : null}
                  </div>
                </section>
              ) : null}

              {/* 审批进度时间线 */}
              <section data-testid="ext-workflow-timeline">
                <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-ink">
                  <Clock className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
                  <span>审批进度时间线</span>
                </h3>
                {activeHistories.length === 0 ? (
                  <p className="text-xs text-ink-muted">暂无审批流转记录</p>
                ) : (
                  <ol className="flex flex-col gap-2 border-l-2 border-border pl-3.5">
                    {activeHistories.map((h) => (
                      <li key={h.id} className="relative text-xs">
                        <span className="absolute top-1.5 -left-[21px] h-2.5 w-2.5 rounded-full border-2 border-surface bg-brand" />
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium text-ink">
                            {h.nodeName || h.nodeId || '流程节点'} · {h.actionLabel || h.actionType}
                          </span>
                          <span className="font-mono text-[10px] text-ink-muted">
                            {h.operateTime || ''}
                          </span>
                        </div>
                        <div className="mt-0.5 text-[11px] text-ink-secondary">
                          操作人：{h.operatorName || h.operatorId || '系统'}
                          {h.targetUserName ? ` ➔ ${h.targetUserName}` : ''}
                        </div>
                        {h.comment ? (
                          <p className="mt-1 rounded bg-subtle px-2 py-1 text-[11px] text-ink-regular">
                            {h.comment}
                          </p>
                        ) : null}
                      </li>
                    ))}
                  </ol>
                )}
              </section>
            </>
          )}
        </article>
      </section>

      {/* 快捷批量同意弹层 */}
      <WorkflowBatchApproveModal
        open={batchModalOpen}
        selectedTasks={selectedQuickTasks}
        onClose={() => setBatchModalOpen(false)}
        onCompleted={() => {
          setCheckedTodoIds([]);
          setReloadNonce((n) => n + 1);
          void syncHub().catch(() => {});
        }}
      />

      {/* 个人常用审批语管理弹层 */}
      <WorkflowPhrasesModal
        open={phrasesModalOpen}
        onClose={() => setPhrasesModalOpen(false)}
        onPickPhrase={(text) => setComment(text)}
      />
    </div>
  );
}
