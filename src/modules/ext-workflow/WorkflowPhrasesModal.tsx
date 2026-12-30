import { Pencil, Plus, Trash2, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { normalizeDesktopApiError, type WorkflowApprovalPhraseVO } from '@/bridge';
import { Button } from '@/core/ui/Button';
import { useExtWorkflowStore } from './ext-workflow-store';

/**
 * 审批工作流「个人常用审批语」管理弹层：
 * 展示系统内置只读默认短语与个人自定义短语列表（上限 20 条），支持一键新增、修改、删除与直接选用填入。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const MAX_CUSTOM_PHRASES = 20;

export interface WorkflowPhrasesModalProps {
  open: boolean;
  onClose: () => void;
  onPickPhrase?: (content: string) => void;
}

export function WorkflowPhrasesModal({
  open,
  onClose,
  onPickPhrase,
}: WorkflowPhrasesModalProps) {
  const phrases = useExtWorkflowStore((s) => s.phrases);
  const addPhrase = useExtWorkflowStore((s) => s.addPhrase);
  const editPhrase = useExtWorkflowStore((s) => s.editPhrase);
  const removePhrase = useExtWorkflowStore((s) => s.removePhrase);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [contentInput, setContentInput] = useState('');
  const [sortInput, setSortInput] = useState('0');
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  const customCount = phrases.customPhrases.length;
  const reachedLimit = !editingId && customCount >= MAX_CUSTOM_PHRASES;

  const resetForm = () => {
    setEditingId(null);
    setContentInput('');
    setSortInput('0');
  };

  const handleStartEdit = (item: WorkflowApprovalPhraseVO) => {
    setEditingId(item.id);
    setContentInput(item.content);
    setSortInput(String(item.sort ?? 0));
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = contentInput.trim();
    if (!trimmed) {
      toast.warning('常用审批语内容不能为空');
      return;
    }
    setBusy(true);
    try {
      const sortNum = Number.parseInt(sortInput, 10) || 0;
      if (editingId) {
        await editPhrase(editingId, trimmed, sortNum);
        toast.success('已更新个人常用审批语');
      } else {
        await addPhrase(trimmed, sortNum);
        toast.success('已新增个人常用审批语');
      }
      resetForm();
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (id: string) => {
    setBusy(true);
    try {
      await removePhrase(id);
      if (editingId === id) {
        resetForm();
      }
      toast.success('已删除该条常用审批语');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="常用审批语管理"
      data-testid="ext-workflow-phrases-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
    >
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface shadow-lg">
        <header className="flex items-center justify-between border-b border-border px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold text-ink">常用审批语管理</h2>
            <p className="text-[11px] text-ink-secondary">
              个人自定义上限 {MAX_CUSTOM_PHRASES} 条（当前 {customCount} / {MAX_CUSTOM_PHRASES}），审批与批量同意时可一键填入。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭常用审批语管理"
            onClick={onClose}
            className="cursor-pointer rounded p-1 text-ink-muted hover:bg-subtle hover:text-ink"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </header>

        <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-4">
          {/* 内置只读短语 */}
          <section>
            <div className="mb-1.5 text-[11px] font-medium text-ink-secondary">
              系统内置默认短语（只读）
            </div>
            <div className="flex flex-wrap gap-1.5">
              {phrases.builtInPhrases.length === 0 ? (
                <span className="text-xs text-ink-muted">暂无内置短语</span>
              ) : (
                phrases.builtInPhrases.map((text) => (
                  <button
                    key={text}
                    type="button"
                    data-testid={`ext-workflow-builtin-phrase-${text}`}
                    onClick={() => {
                      onPickPhrase?.(text);
                      if (onPickPhrase) onClose();
                    }}
                    className="cursor-pointer rounded-full border border-border bg-subtle px-2.5 py-1 text-xs text-ink transition-colors hover:border-brand hover:text-brand"
                  >
                    {text}
                  </button>
                ))
              )}
            </div>
          </section>

          {/* 新增 / 修改表单 */}
          <form
            onSubmit={(e) => void handleSubmit(e)}
            className="flex flex-col gap-2 rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-canvas p-3"
          >
            <div className="text-[11px] font-medium text-ink">
              {editingId ? '编辑个人常用语' : '新增个人常用语'}
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                maxLength={200}
                data-testid="ext-workflow-phrase-input"
                placeholder="例如：核对无误，同意按预算执行"
                value={contentInput}
                onChange={(e) => setContentInput(e.target.value)}
                className="h-8 flex-1 rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface px-2.5 text-xs text-ink outline-none focus:border-brand"
              />
              <input
                type="number"
                aria-label="排序号"
                data-testid="ext-workflow-phrase-sort"
                value={sortInput}
                onChange={(e) => setSortInput(e.target.value)}
                className="h-8 w-16 rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface px-2 font-mono text-xs text-ink outline-none focus:border-brand"
              />
            </div>
            <div className="flex items-center justify-end gap-1.5">
              {editingId ? (
                <Button type="button" variant="ghost" size="sm" onClick={resetForm}>
                  取消编辑
                </Button>
              ) : null}
              <Button
                type="submit"
                variant="primary"
                size="sm"
                data-testid="ext-workflow-phrase-save-btn"
                disabled={busy || reachedLimit}
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{editingId ? '保存修改' : reachedLimit ? '已达 20 条上限' : '新增常用语'}</span>
              </Button>
            </div>
          </form>

          {/* 个人自定义短语列表 */}
          <section>
            <div className="mb-1.5 text-[11px] font-medium text-ink-secondary">
              个人自定义常用语
            </div>
            {phrases.customPhrases.length === 0 ? (
              <p className="rounded-[var(--solid-desktop-radius-md)] border border-dashed border-border px-3 py-4 text-center text-xs text-ink-muted">
                暂未添加个人常用审批语
              </p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {phrases.customPhrases.map((item) => (
                  <div
                    key={item.id}
                    data-testid={`ext-workflow-custom-phrase-${item.id}`}
                    className="flex items-center justify-between gap-2 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 py-2"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onPickPhrase?.(item.content);
                        if (onPickPhrase) onClose();
                      }}
                      className="min-w-0 flex-1 cursor-pointer text-left text-xs text-ink hover:text-brand"
                    >
                      {item.content}
                    </button>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        aria-label={`编辑常用语 ${item.content}`}
                        data-testid={`ext-workflow-edit-phrase-${item.id}`}
                        onClick={() => handleStartEdit(item)}
                        className="cursor-pointer rounded p-1 text-ink-muted hover:bg-subtle hover:text-ink"
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={`删除常用语 ${item.content}`}
                        data-testid={`ext-workflow-delete-phrase-${item.id}`}
                        disabled={busy}
                        onClick={() => void handleDelete(item.id)}
                        className="cursor-pointer rounded p-1 text-ink-muted hover:bg-danger-soft hover:text-danger"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
