import { invoke } from '@tauri-apps/api/core';
import { gatewayRequest } from './gateway';
import { isTauriRuntime } from './runtime';
import { normalizeDesktopApiError } from './types';

/**
 * `ext-workflow` 桌面审批速办、常用审批语、快捷批量同意与受控附件直开桥接层。
 *
 * 严格约束：
 * - Tauri 原生壳由 Rust 托管网关下载审批附件至当前激活 `Scoped Local Vault` 的 `temp/` 目录
 *   并经 `tauri-plugin-opener` 调操作系统默认软件直开（严禁向 WebView 暴露 `satoken-admin`）；
 * - 纯浏览器 28003 预览态直连 Vite 同源 `/admin` 代理，保证四页签查询、批量同意、常用语 CRUD、
 *   表单校验提交、驳回/退回/转办/抄送/撤回均真实可用，本机直开附件优雅降级为安全现签下载并提示。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export type BackendFieldPermission = 'EDITABLE' | 'READONLY' | 'HIDDEN' | 'REQUIRED';

export type ProcessInstanceStatus =
  | 'RUNNING'
  | 'RETURNED'
  | 'APPROVED'
  | 'REJECTED'
  | 'WITHDRAWN'
  | 'TERMINATED'
  | string;

export type WorkflowTaskStatus =
  | 'PENDING'
  | 'APPROVED'
  | 'REJECTED'
  | 'RETURNED'
  | 'CANCELLED'
  | string;

export type CcReadStatus = 'UNREAD' | 'READ' | string;

export interface WorkflowPageResult<T> {
  records: T[];
  total: number;
  size: number;
  current: number;
  pages: number;
}

/** 工作台统计计数（`GET /admin/ext/workflow/tasks/workbench-counts`） */
export interface WorkflowWorkbenchCountsVO {
  todoCount: number;
  unreadCcCount: number;
  returnedCount: number;
}

/** 待办与已办任务行视图（`WorkflowTaskVO`） */
export interface WorkflowTaskVO {
  id: string;
  tenantId?: string;
  instanceId: string;
  tokenId?: string | null;
  processKey?: string | null;
  title?: string | null;
  starterId?: string | null;
  starterName?: string | null;
  nodeId: string;
  nodeName?: string | null;
  assigneeId: string;
  assigneeName?: string | null;
  assigneeInactive?: boolean;
  quickApproveAllowed?: boolean;
  signType?: string | null;
  status: WorkflowTaskStatus;
  statusLabel?: string | null;
  comment?: string | null;
  dueTime?: string | null;
  finishTime?: string | null;
  createTime?: string | null;
}

/** 流程实例行视图（`WorkflowInstanceVO`） */
export interface WorkflowInstanceVO {
  id: string;
  tenantId?: string;
  processDefId?: string;
  processKey: string;
  processName?: string | null;
  versionNo?: number;
  businessKey?: string | null;
  title: string;
  starterId: string;
  starterName?: string | null;
  status: ProcessInstanceStatus;
  statusLabel?: string | null;
  formData: Record<string, unknown>;
  variables?: Record<string, unknown>;
  startTime?: string | null;
  endTime?: string | null;
}

/** 审批进度时间线单条流水（`WorkflowTaskHistoryVO`） */
export interface WorkflowTaskHistoryVO {
  id: string;
  instanceId: string;
  taskId?: string | null;
  nodeId?: string | null;
  nodeName?: string | null;
  actionType: string;
  actionLabel?: string | null;
  operatorId?: string | null;
  operatorName?: string | null;
  targetUserId?: string | null;
  targetUserName?: string | null;
  targetNodeId?: string | null;
  comment?: string | null;
  operateTime?: string | null;
}

/** 待办可执行动作策略（`TaskAvailableActionsVO`） */
export interface TaskAvailableActionsVO {
  approve: boolean;
  reject: boolean;
  returnTask: boolean;
  transfer: boolean;
  cc: boolean;
  returnScope?: string | null;
}

/** 待办办理详情视图（`GET /admin/ext/workflow/tasks/{taskId}`） */
export interface WorkflowTaskDetailVO {
  task: WorkflowTaskVO;
  instance: WorkflowInstanceVO;
  formSchema: Record<string, unknown>;
  fieldPermissions: Record<string, BackendFieldPermission | string>;
  nodeStatusMap?: Record<string, string>;
  histories: WorkflowTaskHistoryVO[];
  availableActions: TaskAvailableActionsVO;
}

/** 个人视角流程实例聚合详情视图（`GET /admin/ext/workflow/instances/{instanceId}`） */
export interface WorkflowInstanceDetailVO {
  instance: WorkflowInstanceVO;
  formSchema: Record<string, unknown>;
  effectiveFieldPermissions: Record<string, BackendFieldPermission | string>;
  nodeStatusMap?: Record<string, string>;
  histories: WorkflowTaskHistoryVO[];
  pendingTasks?: WorkflowTaskVO[];
  viewMode?: string;
  canWithdraw: boolean;
  canResubmit: boolean;
  canIntervene?: boolean;
}

/** 抄送给我列表行（`WorkflowCcRecordVO`） */
export interface WorkflowCcRecordVO {
  id: string;
  instanceId: string;
  processKey?: string | null;
  title?: string | null;
  taskId?: string | null;
  nodeId?: string | null;
  nodeName?: string | null;
  receiverId: string;
  receiverName?: string | null;
  senderId?: string | null;
  senderName?: string | null;
  comment?: string | null;
  readStatus: CcReadStatus;
  readTime?: string | null;
  createTime?: string | null;
}

/** 合法可退回前置节点（`WorkflowReturnableNodeVO`） */
export interface WorkflowReturnableNodeVO {
  nodeId: string;
  nodeName: string;
  nodeType: string;
}

/** 快捷批量同意逐条结果（`WorkflowBatchApproveItemVO`） */
export interface WorkflowBatchApproveItemVO {
  taskId: string;
  instanceId?: string | null;
  success: boolean;
  code?: number | null;
  message?: string | null;
  instanceStatus?: string | null;
}

/** 快捷批量同意聚合结果（`WorkflowBatchApproveResultVO`） */
export interface WorkflowBatchApproveResultVO {
  totalCount: number;
  successCount: number;
  failCount: number;
  items: WorkflowBatchApproveItemVO[];
}

/** 个人自定义常用审批语单项（`WorkflowApprovalPhraseVO`） */
export interface WorkflowApprovalPhraseVO {
  id: string;
  content: string;
  sort: number;
  createTime?: string | null;
  updateTime?: string | null;
}

/** 常用审批语聚合响应（`WorkflowApprovalPhraseListVO`） */
export interface WorkflowApprovalPhraseListVO {
  builtInPhrases: string[];
  customPhrases: WorkflowApprovalPhraseVO[];
}

/** 在职人员脱敏选项（转办 / 人工抄送） */
export interface WorkflowUserOptionVO {
  userId: string;
  username: string;
  nickname: string;
  deptId?: string | null;
  deptName?: string | null;
}

export interface WorkflowRecipientOptionsVO {
  users: WorkflowUserOptionVO[];
}

/** 附件现签下载短链响应（`WorkflowAttachmentDownloadVO`） */
export interface WorkflowAttachmentDownloadVO {
  fileId: string;
  fileName: string;
  contentType: string;
  fileSize: number;
  downloadUrl: string;
  expireAt: string;
}

/** 审批表单附件脱敏项 */
export interface WorkflowAttachmentItemVO {
  fileId: string;
  fileName: string;
  fileSize?: number;
  contentType?: string;
}

/** Rust 侧下载并调系统默认软件打开审批附件的结果 */
export interface WorkflowAttachmentOpenResult {
  fileId: string;
  fileName: string;
  localPath?: string | null;
  byteSize: number;
  openedWithSystemApp: boolean;
  browserDownloadUrl?: string | null;
}

const WORKFLOW_BASE = '/admin/ext/workflow';

function normalizeTask(raw: WorkflowTaskVO): WorkflowTaskVO {
  return {
    ...raw,
    id: String(raw.id ?? ''),
    instanceId: String(raw.instanceId ?? ''),
    assigneeId: String(raw.assigneeId ?? ''),
    quickApproveAllowed: Boolean(raw.quickApproveAllowed),
  };
}

function normalizeInstance(raw: WorkflowInstanceVO): WorkflowInstanceVO {
  return {
    ...raw,
    id: String(raw.id ?? ''),
    starterId: String(raw.starterId ?? ''),
    formData: raw.formData && typeof raw.formData === 'object' ? raw.formData : {},
  };
}

function normalizeCc(raw: WorkflowCcRecordVO): WorkflowCcRecordVO {
  return {
    ...raw,
    id: String(raw.id ?? ''),
    instanceId: String(raw.instanceId ?? ''),
    taskId: raw.taskId != null ? String(raw.taskId) : null,
  };
}

function normalizePage<T>(
  raw: Partial<WorkflowPageResult<T>> | null | undefined,
  mapper: (row: T) => T,
  fallbackCurrent: number,
  fallbackSize: number,
): WorkflowPageResult<T> {
  const records = Array.isArray(raw?.records) ? raw.records.map(mapper) : [];
  return {
    records,
    total: Number(raw?.total ?? records.length),
    size: Number(raw?.size ?? fallbackSize),
    current: Number(raw?.current ?? fallbackCurrent),
    pages: Math.max(1, Number(raw?.pages ?? 1)),
  };
}

// ---------- 工作台统计与跨窗 Hub 同步 ----------

export async function getWorkflowWorkbenchCounts(): Promise<WorkflowWorkbenchCountsVO> {
  const raw = await gatewayRequest<Partial<WorkflowWorkbenchCountsVO>>(
    'GET',
    `${WORKFLOW_BASE}/tasks/workbench-counts`,
  );
  return {
    todoCount: Number(raw?.todoCount ?? 0),
    unreadCcCount: Number(raw?.unreadCcCount ?? 0),
    returnedCount: Number(raw?.returnedCount ?? 0),
  };
}

/** 同步审批待办/未读抄送角标与前 5 条待办动态至 Rust `ExtensionRuntimeHub`（纯浏览器态回落至 HTTP 计数） */
export async function syncWorkflowExtensionHub(): Promise<WorkflowWorkbenchCountsVO> {
  if (!isTauriRuntime()) {
    return getWorkflowWorkbenchCounts();
  }
  try {
    return await invoke<WorkflowWorkbenchCountsVO>('ext_workflow_sync_hub');
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}

// ---------- 四页签分页与详情 ----------

export async function pageWorkflowTodoTasks(
  query: { current?: number; size?: number; instanceId?: string } = {},
): Promise<WorkflowPageResult<WorkflowTaskVO>> {
  const current = query.current ?? 1;
  const size = query.size ?? 15;
  const params = new URLSearchParams({ current: String(current), size: String(size) });
  if (query.instanceId?.trim()) params.set('instanceId', query.instanceId.trim());
  const raw = await gatewayRequest<Partial<WorkflowPageResult<WorkflowTaskVO>>>(
    'GET',
    `${WORKFLOW_BASE}/tasks/todo/page?${params.toString()}`,
  );
  return normalizePage(raw, normalizeTask, current, size);
}

export async function pageWorkflowDoneTasks(
  query: { current?: number; size?: number; instanceId?: string } = {},
): Promise<WorkflowPageResult<WorkflowTaskVO>> {
  const current = query.current ?? 1;
  const size = query.size ?? 15;
  const params = new URLSearchParams({ current: String(current), size: String(size) });
  if (query.instanceId?.trim()) params.set('instanceId', query.instanceId.trim());
  const raw = await gatewayRequest<Partial<WorkflowPageResult<WorkflowTaskVO>>>(
    'GET',
    `${WORKFLOW_BASE}/tasks/done/page?${params.toString()}`,
  );
  return normalizePage(raw, normalizeTask, current, size);
}

export async function pageWorkflowCcRecords(
  query: { current?: number; size?: number; readStatus?: CcReadStatus } = {},
): Promise<WorkflowPageResult<WorkflowCcRecordVO>> {
  const current = query.current ?? 1;
  const size = query.size ?? 15;
  const params = new URLSearchParams({ current: String(current), size: String(size) });
  if (query.readStatus?.trim()) params.set('readStatus', query.readStatus.trim());
  const raw = await gatewayRequest<Partial<WorkflowPageResult<WorkflowCcRecordVO>>>(
    'GET',
    `${WORKFLOW_BASE}/cc/page?${params.toString()}`,
  );
  return normalizePage(raw, normalizeCc, current, size);
}

export async function pageWorkflowMyStarted(
  query: {
    current?: number;
    size?: number;
    titleKeyword?: string;
    status?: ProcessInstanceStatus;
  } = {},
): Promise<WorkflowPageResult<WorkflowInstanceVO>> {
  const current = query.current ?? 1;
  const size = query.size ?? 15;
  const params = new URLSearchParams({ current: String(current), size: String(size) });
  if (query.titleKeyword?.trim()) params.set('titleKeyword', query.titleKeyword.trim());
  if (query.status?.trim()) params.set('status', query.status.trim());
  const raw = await gatewayRequest<Partial<WorkflowPageResult<WorkflowInstanceVO>>>(
    'GET',
    `${WORKFLOW_BASE}/instances/my-started/page?${params.toString()}`,
  );
  return normalizePage(raw, normalizeInstance, current, size);
}

export async function getWorkflowTaskDetail(taskId: string): Promise<WorkflowTaskDetailVO> {
  const raw = await gatewayRequest<WorkflowTaskDetailVO>(
    'GET',
    `${WORKFLOW_BASE}/tasks/${encodeURIComponent(taskId.trim())}`,
  );
  return {
    ...raw,
    task: normalizeTask(raw.task),
    instance: normalizeInstance(raw.instance),
    formSchema: raw.formSchema ?? {},
    fieldPermissions: raw.fieldPermissions ?? {},
    histories: Array.isArray(raw.histories) ? raw.histories : [],
    availableActions: raw.availableActions ?? {
      approve: false,
      reject: false,
      returnTask: false,
      transfer: false,
      cc: false,
    },
  };
}

export async function getWorkflowInstanceDetail(
  instanceId: string,
): Promise<WorkflowInstanceDetailVO> {
  const raw = await gatewayRequest<WorkflowInstanceDetailVO>(
    'GET',
    `${WORKFLOW_BASE}/instances/${encodeURIComponent(instanceId.trim())}`,
  );
  return {
    ...raw,
    instance: normalizeInstance(raw.instance),
    formSchema: raw.formSchema ?? {},
    effectiveFieldPermissions: raw.effectiveFieldPermissions ?? {},
    histories: Array.isArray(raw.histories) ? raw.histories : [],
    canWithdraw: Boolean(raw.canWithdraw),
    canResubmit: Boolean(raw.canResubmit),
  };
}

// ---------- 审批办理、快捷批量同意、退回/转办/抄送/撤回 ----------

export async function approveWorkflowTask(
  taskId: string,
  payload: { comment?: string; formData?: Record<string, unknown>; ccUserIds?: string[] } = {},
): Promise<WorkflowInstanceVO> {
  const raw = await gatewayRequest<WorkflowInstanceVO>(
    'POST',
    `${WORKFLOW_BASE}/tasks/${encodeURIComponent(taskId.trim())}/approve`,
    { body: payload },
  );
  return normalizeInstance(raw);
}

export async function batchApproveWorkflowTasks(
  taskIds: string[],
  comment?: string,
): Promise<WorkflowBatchApproveResultVO> {
  const raw = await gatewayRequest<WorkflowBatchApproveResultVO>(
    'POST',
    `${WORKFLOW_BASE}/tasks/batch-approve`,
    {
      body: {
        taskIds,
        ...(comment?.trim() ? { comment: comment.trim() } : {}),
      },
    },
  );
  return {
    totalCount: Number(raw?.totalCount ?? 0),
    successCount: Number(raw?.successCount ?? 0),
    failCount: Number(raw?.failCount ?? 0),
    items: Array.isArray(raw?.items)
      ? raw.items.map((item) => ({
          ...item,
          taskId: String(item.taskId ?? ''),
          instanceId: item.instanceId != null ? String(item.instanceId) : null,
          success: Boolean(item.success),
        }))
      : [],
  };
}

export async function rejectWorkflowTask(
  taskId: string,
  payload: { comment?: string; ccUserIds?: string[] } = {},
): Promise<WorkflowInstanceVO> {
  const raw = await gatewayRequest<WorkflowInstanceVO>(
    'POST',
    `${WORKFLOW_BASE}/tasks/${encodeURIComponent(taskId.trim())}/reject`,
    { body: payload },
  );
  return normalizeInstance(raw);
}

export async function getWorkflowReturnableNodes(
  taskId: string,
): Promise<WorkflowReturnableNodeVO[]> {
  const rows = await gatewayRequest<WorkflowReturnableNodeVO[]>(
    'GET',
    `${WORKFLOW_BASE}/tasks/${encodeURIComponent(taskId.trim())}/returnable-nodes`,
  );
  return Array.isArray(rows) ? rows : [];
}

export async function returnWorkflowTask(
  taskId: string,
  payload: { targetNodeId: string; comment?: string; ccUserIds?: string[] },
): Promise<WorkflowInstanceVO> {
  const raw = await gatewayRequest<WorkflowInstanceVO>(
    'POST',
    `${WORKFLOW_BASE}/tasks/${encodeURIComponent(taskId.trim())}/return`,
    { body: payload },
  );
  return normalizeInstance(raw);
}

export async function transferWorkflowTask(
  taskId: string,
  payload: { targetUserId: string; comment?: string; ccUserIds?: string[] },
): Promise<WorkflowTaskVO> {
  const raw = await gatewayRequest<WorkflowTaskVO>(
    'POST',
    `${WORKFLOW_BASE}/tasks/${encodeURIComponent(taskId.trim())}/transfer`,
    { body: payload },
  );
  return normalizeTask(raw);
}

export async function ccWorkflowInstance(
  instanceId: string,
  payload: { taskId?: string; receiverIds: string[]; comment?: string },
): Promise<void> {
  await gatewayRequest<void>(
    'POST',
    `${WORKFLOW_BASE}/instances/${encodeURIComponent(instanceId.trim())}/cc`,
    { body: payload },
  );
}

export async function markWorkflowCcRead(ccId: string): Promise<void> {
  await gatewayRequest<void>('PUT', `${WORKFLOW_BASE}/cc/${encodeURIComponent(ccId.trim())}/read`);
}

export async function markWorkflowCcReadBatch(ccIds: string[]): Promise<number> {
  const res = await gatewayRequest<number>('PUT', `${WORKFLOW_BASE}/cc/read-batch`, {
    body: { ccIds },
  });
  return Number(res ?? 0);
}

export async function withdrawWorkflowInstance(
  instanceId: string,
  comment?: string,
): Promise<WorkflowInstanceVO> {
  const raw = await gatewayRequest<WorkflowInstanceVO>(
    'POST',
    `${WORKFLOW_BASE}/instances/${encodeURIComponent(instanceId.trim())}/withdraw`,
    { body: comment?.trim() ? { comment: comment.trim() } : {} },
  );
  return normalizeInstance(raw);
}

// ---------- 个人常用审批语与人员选择 ----------

export async function listWorkflowApprovalPhrases(): Promise<WorkflowApprovalPhraseListVO> {
  const raw = await gatewayRequest<Partial<WorkflowApprovalPhraseListVO>>(
    'GET',
    `${WORKFLOW_BASE}/phrases`,
  );
  return {
    builtInPhrases: Array.isArray(raw?.builtInPhrases) ? raw.builtInPhrases : [],
    customPhrases: Array.isArray(raw?.customPhrases)
      ? raw.customPhrases.map((item) => ({
          ...item,
          id: String(item.id ?? ''),
          sort: Number(item.sort ?? 0),
        }))
      : [],
  };
}

export async function createWorkflowApprovalPhrase(
  content: string,
  sort = 0,
): Promise<WorkflowApprovalPhraseVO> {
  const raw = await gatewayRequest<WorkflowApprovalPhraseVO>('POST', `${WORKFLOW_BASE}/phrases`, {
    body: { content: content.trim(), sort },
  });
  return { ...raw, id: String(raw.id ?? ''), sort: Number(raw.sort ?? 0) };
}

export async function updateWorkflowApprovalPhrase(
  id: string,
  content: string,
  sort = 0,
): Promise<WorkflowApprovalPhraseVO> {
  const raw = await gatewayRequest<WorkflowApprovalPhraseVO>(
    'PUT',
    `${WORKFLOW_BASE}/phrases/${encodeURIComponent(id.trim())}`,
    { body: { content: content.trim(), sort } },
  );
  return { ...raw, id: String(raw.id ?? ''), sort: Number(raw.sort ?? 0) };
}

export async function deleteWorkflowApprovalPhrase(id: string): Promise<void> {
  await gatewayRequest<void>('DELETE', `${WORKFLOW_BASE}/phrases/${encodeURIComponent(id.trim())}`);
}

export async function getWorkflowRecipientOptions(
  keyword?: string,
  limit = 50,
): Promise<WorkflowRecipientOptionsVO> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (keyword?.trim()) params.set('keyword', keyword.trim());
  const raw = await gatewayRequest<Partial<WorkflowRecipientOptionsVO>>(
    'GET',
    `${WORKFLOW_BASE}/recipients/options?${params.toString()}`,
  );
  return {
    users: Array.isArray(raw?.users)
      ? raw.users.map((u) => ({ ...u, userId: String(u.userId ?? '') }))
      : [],
  };
}

// ---------- 受控附件下载与隔离库本机直开 ----------

export async function getWorkflowAttachmentDownloadUrl(
  fileId: string,
): Promise<WorkflowAttachmentDownloadVO> {
  const raw = await gatewayRequest<WorkflowAttachmentDownloadVO>(
    'GET',
    `${WORKFLOW_BASE}/attachments/${encodeURIComponent(fileId.trim())}/download-url`,
  );
  return {
    ...raw,
    fileId: String(raw.fileId ?? fileId),
    fileSize: Number(raw.fileSize ?? 0),
  };
}

/**
 * 下载审批附件至当前激活隔离库 `temp/` 并调系统默认软件直开（纯浏览器 28003 预览态降级返回现签下载地址）。
 */
export async function openWorkflowAttachmentNative(
  fileId: string,
  fileName?: string | null,
): Promise<WorkflowAttachmentOpenResult> {
  if (!isTauriRuntime()) {
    const meta = await getWorkflowAttachmentDownloadUrl(fileId);
    return {
      fileId: meta.fileId,
      fileName: meta.fileName || fileName || `attachment-${fileId}`,
      localPath: null,
      byteSize: meta.fileSize,
      openedWithSystemApp: false,
      browserDownloadUrl: meta.downloadUrl,
    };
  }
  try {
    return await invoke<WorkflowAttachmentOpenResult>('ext_workflow_open_attachment', {
      fileId: fileId.trim(),
      fileName: fileName?.trim() || null,
    });
  } catch (err) {
    throw normalizeDesktopApiError(err);
  }
}
