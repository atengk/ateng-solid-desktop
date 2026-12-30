import {
  AlertCircle,
  CheckCircle2,
  CornerUpLeft,
  Send,
  UserPlus,
  X,
} from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import {
  batchApproveWorkflowTasks,
  ccWorkflowInstance,
  getWorkflowRecipientOptions,
  getWorkflowReturnableNodes,
  normalizeDesktopApiError,
  returnWorkflowTask,
  transferWorkflowTask,
  type TaskAvailableActionsVO,
  type WorkflowBatchApproveResultVO,
  type WorkflowReturnableNodeVO,
  type WorkflowTaskVO,
  type WorkflowUserOptionVO,
} from '@/bridge';
import { Button } from '@/core/ui/Button';
import { useExtWorkflowStore } from './ext-workflow-store';

/**
 * 审批工作流高阶交互弹层集合：
 * 1. `WorkflowBatchApproveModal`：快捷批量同意（最多 20 条无必填待办），支持常用审批语一键填入并展示逐条成功/失败明细
 *    （明确区分 `120026` 必填字段拦截项与已成功项）；
 * 2. `WorkflowExtraActionPanel`：单条待办高阶动作面板（退回前置节点、转办给同事、人工抄送）。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface WorkflowBatchApproveModalProps {
  open: boolean;
  selectedTasks: readonly WorkflowTaskVO[];
  onClose: () => void;
  onCompleted: (result: WorkflowBatchApproveResultVO) => void;
}

export function WorkflowBatchApproveModal({
  open,
  selectedTasks,
  onClose,
  onCompleted,
}: WorkflowBatchApproveModalProps) {
  const phrases = useExtWorkflowStore((s) => s.phrases);
  const [comment, setComment] = useState('同意');
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<WorkflowBatchApproveResultVO | null>(null);

  if (!open) return null;

  const quickPhrases = [
    ...phrases.customPhrases.map((p) => p.content),
    ...phrases.builtInPhrases,
  ].slice(0, 8);

  const handleSubmit = async () => {
    if (selectedTasks.length === 0) return;
    setSubmitting(true);
    try {
      const res = await batchApproveWorkflowTasks(
        selectedTasks.map((t) => t.id),
        comment,
      );
      setResult(res);
      onCompleted(res);
      if (res.failCount === 0) {
        toast.success(`已快捷批量同意 ${res.successCount} 条待办`);
      } else {
        toast.warning(
          `批量处理完成：成功 ${res.successCount} 条，失败 ${res.failCount} 条，请查看逐条明细`,
        );
      }
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setSubmitting(false);
    }
  };

  const handleClose = () => {
    setResult(null);
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="快捷批量同意确认"
      data-testid="ext-workflow-batch-approve-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
    >
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface shadow-lg">
        <header className="flex items-center justify-between border-b border-border px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold text-ink">快捷批量同意</h2>
            <p className="text-[11px] text-ink-secondary">
              已选 <strong className="font-mono text-ink">{selectedTasks.length}</strong> 条无必填待办（单次上限 20 条，逐条独立事务隔离）。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭批量同意窗口"
            onClick={handleClose}
            className="cursor-pointer rounded p-1 text-ink-muted hover:bg-subtle hover:text-ink"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </header>

        <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4">
          {!result ? (
            <>
              <div className="max-h-36 overflow-y-auto rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-canvas p-2.5">
                <ul className="flex flex-col gap-1 text-xs text-ink">
                  {selectedTasks.map((task) => (
                    <li key={task.id} className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium">{task.title || `任务 #${task.id}`}</span>
                      <span className="shrink-0 text-[10px] text-ink-muted">
                        {task.nodeName || task.nodeId}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="wf-batch-comment"
                  className="text-[11px] font-medium text-ink-secondary"
                >
                  统一审批意见（可选，点击常用语一键填入）
                </label>
                {quickPhrases.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {quickPhrases.map((text) => (
                      <button
                        key={text}
                        type="button"
                        onClick={() => setComment(text)}
                        className="cursor-pointer rounded-full border border-border bg-subtle px-2 py-0.5 text-[11px] text-ink-secondary hover:border-brand hover:text-brand"
                      >
                        {text}
                      </button>
                    ))}
                  </div>
                ) : null}
                <textarea
                  id="wf-batch-comment"
                  data-testid="ext-workflow-batch-comment"
                  rows={3}
                  maxLength={500}
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                  placeholder="请输入统一审批意见…"
                  className="rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-2 text-xs text-ink outline-none focus:border-brand"
                />
              </div>
            </>
          ) : (
            <div data-testid="ext-workflow-batch-result" className="flex flex-col gap-3">
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas p-2.5">
                  <div className="text-[10px] text-ink-muted">提交总数</div>
                  <div className="mt-0.5 font-mono text-base font-semibold text-ink">
                    {result.totalCount}
                  </div>
                </div>
                <div className="rounded-[var(--solid-desktop-radius-md)] border border-brand/30 bg-brand-soft p-2.5">
                  <div className="text-[10px] text-brand">已审批通过</div>
                  <div
                    data-testid="ext-workflow-batch-success-count"
                    className="mt-0.5 font-mono text-base font-semibold text-brand"
                  >
                    {result.successCount}
                  </div>
                </div>
                <div className="rounded-[var(--solid-desktop-radius-md)] border border-danger/30 bg-danger-soft p-2.5">
                  <div className="text-[10px] text-danger">拦截/失败</div>
                  <div
                    data-testid="ext-workflow-batch-fail-count"
                    className="mt-0.5 font-mono text-base font-semibold text-danger"
                  >
                    {result.failCount}
                  </div>
                </div>
              </div>

              <div className="max-h-56 divide-y divide-border-light overflow-y-auto rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas">
                {result.items.map((item) => {
                  const matchedTask = selectedTasks.find((t) => t.id === item.taskId);
                  return (
                    <div
                      key={item.taskId}
                      data-testid={`ext-workflow-batch-item-${item.taskId}`}
                      className="flex items-start justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 font-medium text-ink">
                          {item.success ? (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
                          ) : (
                            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-danger" aria-hidden="true" />
                          )}
                          <span className="truncate">
                            {matchedTask?.title || `任务 #${item.taskId}`}
                          </span>
                        </div>
                        <p
                          className={`mt-0.5 text-[11px] ${
                            item.success ? 'text-ink-secondary' : 'text-danger'
                          }`}
                        >
                          {item.code === 120026
                            ? `[120026 含必填项] ${item.message || '该节点存在必填表单字段，请点开单条填写后再同意'}`
                            : item.message || (item.success ? '审批通过' : '执行失败')}
                        </p>
                      </div>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] ${
                          item.success
                            ? 'bg-brand-soft text-brand'
                            : 'bg-danger-soft text-danger'
                        }`}
                      >
                        {item.success ? '成功' : item.code ?? '失败'}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
          {!result ? (
            <>
              <Button type="button" variant="ghost" size="sm" onClick={handleClose}>
                取消
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                data-testid="ext-workflow-batch-confirm-btn"
                disabled={submitting}
                onClick={() => void handleSubmit()}
              >
                {submitting ? '批量处理中…' : `确认批量同意 (${selectedTasks.length})`}
              </Button>
            </>
          ) : (
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid="ext-workflow-batch-close-btn"
              onClick={handleClose}
            >
              完成并关闭
            </Button>
          )}
        </footer>
      </div>
    </div>
  );
}

export interface WorkflowExtraActionPanelProps {
  taskId: string;
  instanceId: string;
  availableActions: TaskAvailableActionsVO;
  comment: string;
  onActionDone: () => void;
}

type ExtraMode = 'return' | 'transfer' | 'cc' | null;

export function WorkflowExtraActionPanel({
  taskId,
  instanceId,
  availableActions,
  comment,
  onActionDone,
}: WorkflowExtraActionPanelProps) {
  const [mode, setMode] = useState<ExtraMode>(null);
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // 退回节点
  const [returnableNodes, setReturnableNodes] = useState<WorkflowReturnableNodeVO[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState('');

  // 转办 / 抄送选人
  const [userKeyword, setUserKeyword] = useState('');
  const [userOptions, setUserOptions] = useState<WorkflowUserOptionVO[]>([]);
  const [transferUserId, setTransferUserId] = useState('');
  const [ccUserIds, setCcUserIds] = useState<string[]>([]);

  const loadReturnNodes = async () => {
    setMode('return');
    setLoadingOptions(true);
    try {
      const nodes = await getWorkflowReturnableNodes(taskId);
      setReturnableNodes(nodes);
      setSelectedNodeId(nodes[0]?.nodeId ?? '');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
      setMode(null);
    } finally {
      setLoadingOptions(false);
    }
  };

  const loadUsers = async (nextMode: 'transfer' | 'cc', keyword = '') => {
    setMode(nextMode);
    setLoadingOptions(true);
    try {
      const opts = await getWorkflowRecipientOptions(keyword, 50);
      setUserOptions(opts.users);
      if (nextMode === 'transfer') {
        setTransferUserId(opts.users[0]?.userId ?? '');
      }
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setLoadingOptions(false);
    }
  };

  const handleConfirmReturn = async () => {
    if (!selectedNodeId) {
      toast.warning('请选择目标退回节点');
      return;
    }
    setSubmitting(true);
    try {
      await returnWorkflowTask(taskId, {
        targetNodeId: selectedNodeId,
        comment: comment.trim() || undefined,
      });
      toast.success('已退回至指定前置节点');
      setMode(null);
      onActionDone();
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmTransfer = async () => {
    if (!transferUserId) {
      toast.warning('请选择转办接收人');
      return;
    }
    setSubmitting(true);
    try {
      await transferWorkflowTask(taskId, {
        targetUserId: transferUserId,
        comment: comment.trim() || undefined,
      });
      toast.success('已将当前待办转办给指定同事');
      setMode(null);
      onActionDone();
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmCc = async () => {
    if (ccUserIds.length === 0) {
      toast.warning('请至少选择一名抄送接收人');
      return;
    }
    setSubmitting(true);
    try {
      await ccWorkflowInstance(instanceId, {
        taskId,
        receiverIds: ccUserIds,
        comment: comment.trim() || undefined,
      });
      toast.success(`已抄送给 ${ccUserIds.length} 位同事`);
      setCcUserIds([]);
      setMode(null);
      onActionDone();
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {availableActions.returnTask ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="ext-workflow-return-trigger"
            onClick={() => void loadReturnNodes()}
          >
            <CornerUpLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>退回前置节点</span>
          </Button>
        ) : null}

        {availableActions.transfer ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="ext-workflow-transfer-trigger"
            onClick={() => void loadUsers('transfer')}
          >
            <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>转办</span>
          </Button>
        ) : null}

        {availableActions.cc ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="ext-workflow-cc-trigger"
            onClick={() => void loadUsers('cc')}
          >
            <Send className="h-3.5 w-3.5" aria-hidden="true" />
            <span>人工抄送</span>
          </Button>
        ) : null}
      </div>

      {mode === 'return' ? (
        <div
          data-testid="ext-workflow-return-panel"
          className="flex flex-col gap-2 rounded-[var(--solid-desktop-radius-md)] border border-border bg-subtle p-3"
        >
          <div className="text-xs font-medium text-ink">选择合法可退回节点</div>
          {loadingOptions ? (
            <span className="text-xs text-ink-muted">正在加载可退回节点…</span>
          ) : returnableNodes.length === 0 ? (
            <span className="text-xs text-ink-muted">当前无可退回前置节点</span>
          ) : (
            <select
              aria-label="退回目标节点"
              data-testid="ext-workflow-return-node-select"
              value={selectedNodeId}
              onChange={(e) => setSelectedNodeId(e.target.value)}
              className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2 text-xs text-ink outline-none focus:border-brand"
            >
              {returnableNodes.map((node) => (
                <option key={node.nodeId} value={node.nodeId}>
                  {node.nodeName} ({node.nodeType === 'START' ? '发起节点' : node.nodeId})
                </option>
              ))}
            </select>
          )}
          <div className="flex justify-end gap-1.5">
            <Button type="button" variant="ghost" size="sm" onClick={() => setMode(null)}>
              取消
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid="ext-workflow-return-confirm"
              disabled={submitting || !selectedNodeId}
              onClick={() => void handleConfirmReturn()}
            >
              {submitting ? '退回中…' : '确认退回'}
            </Button>
          </div>
        </div>
      ) : null}

      {mode === 'transfer' || mode === 'cc' ? (
        <div
          data-testid={`ext-workflow-${mode}-panel`}
          className="flex flex-col gap-2 rounded-[var(--solid-desktop-radius-md)] border border-border bg-subtle p-3"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-ink">
              {mode === 'transfer' ? '选择转办接收人' : '选择人工抄送同事（可多选）'}
            </span>
            <div className="flex items-center gap-1">
              <input
                type="text"
                placeholder="姓名/账号筛选…"
                value={userKeyword}
                onChange={(e) => setUserKeyword(e.target.value)}
                className="h-7 w-36 rounded border border-border bg-canvas px-2 text-[11px] text-ink outline-none focus:border-brand"
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void loadUsers(mode, userKeyword)}
              >
                筛选
              </Button>
            </div>
          </div>

          {loadingOptions ? (
            <span className="text-xs text-ink-muted">正在加载同租户在职同事…</span>
          ) : userOptions.length === 0 ? (
            <span className="text-xs text-ink-muted">未找到匹配的在职同事</span>
          ) : mode === 'transfer' ? (
            <select
              aria-label="转办接收人"
              data-testid="ext-workflow-transfer-user-select"
              value={transferUserId}
              onChange={(e) => setTransferUserId(e.target.value)}
              className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2 text-xs text-ink outline-none focus:border-brand"
            >
              {userOptions.map((u) => (
                <option key={u.userId} value={u.userId}>
                  {u.nickname || u.username} ({u.deptName || u.username})
                </option>
              ))}
            </select>
          ) : (
            <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto rounded border border-border-muted bg-canvas p-2">
              {userOptions.map((u) => {
                const checked = ccUserIds.includes(u.userId);
                return (
                  <label
                    key={u.userId}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] ${
                      checked
                        ? 'border-brand bg-brand-soft text-brand'
                        : 'border-border bg-surface text-ink-secondary'
                    }`}
                  >
                    <input
                      type="checkbox"
                      data-testid={`ext-workflow-cc-user-${u.userId}`}
                      checked={checked}
                      onChange={(e) =>
                        setCcUserIds((prev) =>
                          e.target.checked
                            ? [...prev, u.userId]
                            : prev.filter((id) => id !== u.userId),
                        )
                      }
                      className="sr-only"
                    />
                    <span>{u.nickname || u.username}</span>
                  </label>
                );
              })}
            </div>
          )}

          <div className="flex justify-end gap-1.5">
            <Button type="button" variant="ghost" size="sm" onClick={() => setMode(null)}>
              取消
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid={`ext-workflow-${mode}-confirm`}
              disabled={submitting}
              onClick={() =>
                void (mode === 'transfer' ? handleConfirmTransfer() : handleConfirmCc())
              }
            >
              {submitting ? '提交中…' : mode === 'transfer' ? '确认转办' : '确认抄送'}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
