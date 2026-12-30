import {
  draggable,
  dropTargetForElements,
} from '@atlaskit/pragmatic-drag-and-drop/element/adapter';
import {
  CalendarClock,
  CheckCircle2,
  GripVertical,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import {
  normalizeDesktopApiError,
  type ReorderTodoItemInput,
  type WorkspaceTodoPriority,
  type WorkspaceTodoRecord,
  type WorkspaceTodoStatus,
} from '@/bridge';
import { Button } from '@/core/ui/Button';
import { useExtWorkspaceStore } from './ext-workspace-store';

/**
 * 效率空间子页签 ②：三列待办看板（`@atlaskit/pragmatic-drag-and-drop` 跨列/列内拖拽排序 + 截止提醒）。
 *
 * 核心特性：
 * - 基于 Pragmatic Drag and Drop 实现 `TODO`（待开始）/ `DOING`（进行中）/ `DONE`（已完成）跨列与列内拖拽重排；
 * - 同时提供无障碍键盘/按钮状态流转与排序微调，确保触控板、键盘用户与离线测试均可操作；
 * - 支持优先级（低/中/高）、截止时间（精确到分钟，Rust 后台每 60s 自动去重提醒并遵守免打扰与锁屏脱敏）与补充描述编辑。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface WorkspaceTodosPanelProps {
  canPushOnline: boolean;
  focusId?: string | null;
}

const COLUMNS: ReadonlyArray<{ status: WorkspaceTodoStatus; label: string; accent: string }> = [
  { status: 'TODO', label: '待开始', accent: 'text-ink-secondary' },
  { status: 'DOING', label: '进行中', accent: 'text-brand' },
  { status: 'DONE', label: '已完成', accent: 'text-success' },
];

const PRIORITY_META: Record<WorkspaceTodoPriority, { label: string; badgeClass: string }> = {
  HIGH: { label: '高优', badgeClass: 'bg-danger-soft text-danger' },
  MEDIUM: { label: '中优', badgeClass: 'bg-warning-soft text-warning' },
  LOW: { label: '低优', badgeClass: 'bg-subtle text-ink-secondary' },
};

function toDateTimeLocalValue(epochMs?: number | null): string {
  if (!epochMs) return '';
  const d = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDueBadge(epochMs?: number | null): { text: string; overdue: boolean } | null {
  if (!epochMs) return null;
  const d = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    text: `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`,
    overdue: epochMs < Date.now(),
  };
}

interface DraggableTodoCardProps {
  todo: WorkspaceTodoRecord;
  highlighted: boolean;
  onEdit: (todo: WorkspaceTodoRecord) => void;
  onDelete: (clientUid: string) => void;
  onMoveToStatus: (todo: WorkspaceTodoRecord, targetStatus: WorkspaceTodoStatus) => void;
  onDropBeforeCard: (draggedUid: string, targetTodo: WorkspaceTodoRecord) => void;
}

function DraggableTodoCard({
  todo,
  highlighted,
  onEdit,
  onDelete,
  onMoveToStatus,
  onDropBeforeCard,
}: DraggableTodoCardProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);

  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;

    const cleanupDrag = draggable({
      element: el,
      getInitialData: () => ({
        kind: 'workspace-todo',
        clientUid: todo.clientUid,
        status: todo.status,
      }),
      onDragStart: () => setDragging(true),
      onDrop: () => setDragging(false),
    });

    const cleanupDrop = dropTargetForElements({
      element: el,
      canDrop: ({ source }) =>
        source.data.kind === 'workspace-todo' && source.data.clientUid !== todo.clientUid,
      getData: () => ({
        kind: 'workspace-todo-card',
        clientUid: todo.clientUid,
        status: todo.status,
      }),
      onDragEnter: () => setIsDragOver(true),
      onDragLeave: () => setIsDragOver(false),
      onDrop: ({ source }) => {
        setIsDragOver(false);
        const draggedUid =
          typeof source.data.clientUid === 'string' ? source.data.clientUid : null;
        if (draggedUid && draggedUid !== todo.clientUid) {
          onDropBeforeCard(draggedUid, todo);
        }
      },
    });

    return () => {
      cleanupDrag();
      cleanupDrop();
    };
  }, [todo, onDropBeforeCard]);

  const prio = PRIORITY_META[todo.priority] ?? PRIORITY_META.MEDIUM;
  const dueBadge = formatDueBadge(todo.dueTime);

  return (
    <div
      ref={cardRef}
      data-testid={`workspace-todo-card-${todo.clientUid}`}
      className={`group flex flex-col gap-1.5 rounded-[var(--solid-desktop-radius-md)] border bg-canvas p-2.5 transition-all ${
        dragging ? 'opacity-50' : ''
      } ${isDragOver ? 'border-t-2 border-brand' : ''} ${
        highlighted ? 'border-brand ring-1 ring-brand/40' : 'border-border-muted hover:border-brand'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-1.5">
          <GripVertical
            className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-grab text-ink-muted"
            aria-hidden="true"
          />
          <span
            className={`text-xs font-medium break-words ${
              todo.status === 'DONE' ? 'text-ink-muted line-through' : 'text-ink'
            }`}
          >
            {todo.title}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            aria-label={`编辑待办 ${todo.title}`}
            data-testid={`workspace-todo-edit-${todo.clientUid}`}
            onClick={() => onEdit(todo)}
            className="cursor-pointer rounded p-1 text-ink-muted hover:bg-subtle hover:text-ink"
          >
            <Pencil className="h-3 w-3" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={`删除待办 ${todo.title}`}
            data-testid={`workspace-todo-delete-${todo.clientUid}`}
            onClick={() => onDelete(todo.clientUid)}
            className="cursor-pointer rounded p-1 text-ink-muted hover:bg-danger-soft hover:text-danger"
          >
            <Trash2 className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      </div>

      {todo.description ? (
        <p className="line-clamp-2 pl-5 text-[11px] text-ink-secondary">{todo.description}</p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-1.5 pl-5">
        <div className="flex flex-wrap items-center gap-1">
          <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${prio.badgeClass}`}>
            {prio.label}
          </span>
          {dueBadge ? (
            <span
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] ${
                dueBadge.overdue && todo.status !== 'DONE'
                  ? 'bg-danger-soft text-danger'
                  : 'bg-subtle text-ink-secondary'
              }`}
            >
              <CalendarClock className="h-2.5 w-2.5" aria-hidden="true" />
              <span>{dueBadge.text}</span>
            </span>
          ) : null}
          {todo.dirty ? (
            <span className="h-1.5 w-1.5 rounded-full bg-warning" title="待同步" />
          ) : null}
        </div>

        <div className="flex items-center gap-1">
          {COLUMNS.filter((c) => c.status !== todo.status).map((col) => (
            <button
              key={col.status}
              type="button"
              data-testid={`workspace-todo-move-${todo.clientUid}-${col.status}`}
              onClick={() => onMoveToStatus(todo, col.status)}
              className="cursor-pointer rounded border border-border px-1.5 py-0.5 text-[10px] text-ink-secondary transition-colors hover:border-brand hover:text-brand"
            >
              {col.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

interface TodoColumnProps {
  status: WorkspaceTodoStatus;
  label: string;
  accent: string;
  items: WorkspaceTodoRecord[];
  focusId?: string | null;
  onEdit: (todo: WorkspaceTodoRecord) => void;
  onDelete: (clientUid: string) => void;
  onMoveToStatus: (todo: WorkspaceTodoRecord, targetStatus: WorkspaceTodoStatus) => void;
  onDropInColumn: (draggedUid: string, targetStatus: WorkspaceTodoStatus) => void;
  onDropBeforeCard: (draggedUid: string, targetTodo: WorkspaceTodoRecord) => void;
}

function TodoColumn({
  status,
  label,
  accent,
  items,
  focusId,
  onEdit,
  onDelete,
  onMoveToStatus,
  onDropInColumn,
  onDropBeforeCard,
}: TodoColumnProps) {
  const columnRef = useRef<HTMLDivElement | null>(null);
  const [overColumn, setOverColumn] = useState(false);

  useEffect(() => {
    const el = columnRef.current;
    if (!el) return;
    return dropTargetForElements({
      element: el,
      canDrop: ({ source }) => source.data.kind === 'workspace-todo',
      getData: () => ({ kind: 'workspace-todo-column', status }),
      onDragEnter: () => setOverColumn(true),
      onDragLeave: () => setOverColumn(false),
      onDrop: ({ source, location }) => {
        setOverColumn(false);
        // 若最内层落点已是具体卡片，则交由卡片自己的 onDropBeforeCard 处理
        const innerTarget = location.current.dropTargets[0];
        if (innerTarget?.data.kind === 'workspace-todo-card') return;
        const draggedUid =
          typeof source.data.clientUid === 'string' ? source.data.clientUid : null;
        if (draggedUid) {
          onDropInColumn(draggedUid, status);
        }
      },
    });
  }, [status, onDropInColumn]);

  return (
    <section
      ref={columnRef}
      data-testid={`workspace-todo-col-${status}`}
      className={`flex min-h-[320px] flex-col rounded-[var(--solid-desktop-radius-lg)] border bg-surface transition-colors ${
        overColumn ? 'border-brand bg-brand-soft/30' : 'border-border'
      }`}
    >
      <header className="flex items-center justify-between border-b border-border-light px-3 py-2.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          {status === 'DONE' ? (
            <CheckCircle2 className="h-3.5 w-3.5 text-success" aria-hidden="true" />
          ) : null}
          <span className={accent}>{label}</span>
        </div>
        <span className="rounded-full bg-subtle px-2 py-0.5 font-mono text-[10px] text-ink-secondary tabular-nums">
          {items.length}
        </span>
      </header>

      <div className="flex flex-1 flex-col gap-2 overflow-y-auto p-2.5">
        {items.length === 0 ? (
          <div className="flex flex-1 items-center justify-center rounded-[var(--solid-desktop-radius-md)] border border-dashed border-border-muted py-8 text-[11px] text-ink-muted">
            拖拽待办卡片到此处
          </div>
        ) : (
          items.map((todo) => (
            <DraggableTodoCard
              key={todo.clientUid}
              todo={todo}
              highlighted={Boolean(
                focusId && (todo.clientUid === focusId || todo.serverId === focusId),
              )}
              onEdit={onEdit}
              onDelete={onDelete}
              onMoveToStatus={onMoveToStatus}
              onDropBeforeCard={onDropBeforeCard}
            />
          ))
        )}
      </div>
    </section>
  );
}

export function WorkspaceTodosPanel({ canPushOnline, focusId }: WorkspaceTodosPanelProps) {
  const todos = useExtWorkspaceStore((s) => s.todos);
  const saveTodo = useExtWorkspaceStore((s) => s.saveTodo);
  const reorderTodos = useExtWorkspaceStore((s) => s.reorderTodos);
  const removeTodo = useExtWorkspaceStore((s) => s.removeTodo);

  const [formOpen, setFormOpen] = useState(false);
  const [editingUid, setEditingUid] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [status, setStatus] = useState<WorkspaceTodoStatus>('TODO');
  const [priority, setPriority] = useState<WorkspaceTodoPriority>('MEDIUM');
  const [dueLocal, setDueLocal] = useState('');
  const [busy, setBusy] = useState(false);

  const grouped = useMemo(() => {
    const buckets: Record<WorkspaceTodoStatus, WorkspaceTodoRecord[]> = {
      TODO: [],
      DOING: [],
      DONE: [],
    };
    for (const item of todos) {
      const key: WorkspaceTodoStatus =
        item.status === 'DOING' || item.status === 'DONE' ? item.status : 'TODO';
      buckets[key].push(item);
    }
    for (const col of COLUMNS) {
      buckets[col.status].sort(
        (a, b) => a.sortOrder - b.sortOrder || b.clientUpdatedAt - a.clientUpdatedAt,
      );
    }
    return buckets;
  }, [todos]);

  const openCreateForm = () => {
    setEditingUid(null);
    setTitle('');
    setDescription('');
    setStatus('TODO');
    setPriority('MEDIUM');
    setDueLocal('');
    setFormOpen(true);
  };

  const openEditForm = (todo: WorkspaceTodoRecord) => {
    setEditingUid(todo.clientUid);
    setTitle(todo.title);
    setDescription(todo.description ?? '');
    setStatus(todo.status);
    setPriority(todo.priority);
    setDueLocal(toDateTimeLocalValue(todo.dueTime));
    setFormOpen(true);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    try {
      const dueTime = dueLocal ? Date.parse(dueLocal) : null;
      await saveTodo(
        {
          clientUid: editingUid,
          title: title.trim(),
          description: description.trim() || null,
          status,
          priority,
          dueTime: dueTime && !Number.isNaN(dueTime) ? dueTime : null,
        },
        canPushOnline,
      );
      setFormOpen(false);
      toast.success(editingUid ? '已更新待办' : '已新建本地待办');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (clientUid: string) => {
    try {
      await removeTodo(clientUid, canPushOnline);
      toast.success('已删除待办');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const applyReorder = useCallback(
    async (
      draggedUid: string,
      targetStatus: WorkspaceTodoStatus,
      insertBeforeUid: string | null,
    ) => {
      const dragged = todos.find((t) => t.clientUid === draggedUid);
      if (!dragged) return;

      const targetList = grouped[targetStatus].filter((t) => t.clientUid !== draggedUid);
      if (insertBeforeUid) {
        const idx = targetList.findIndex((t) => t.clientUid === insertBeforeUid);
        if (idx >= 0) {
          targetList.splice(idx, 0, dragged);
        } else {
          targetList.push(dragged);
        }
      } else {
        targetList.push(dragged);
      }

      const updates: ReorderTodoItemInput[] = targetList.map((item, idx) => ({
        clientUid: item.clientUid,
        status: targetStatus,
        sortOrder: idx * 10,
      }));

      if (dragged.status !== targetStatus) {
        const sourceRemainder = grouped[dragged.status].filter(
          (t) => t.clientUid !== draggedUid,
        );
        sourceRemainder.forEach((item, idx) => {
          updates.push({
            clientUid: item.clientUid,
            status: dragged.status,
            sortOrder: idx * 10,
          });
        });
      }

      try {
        await reorderTodos(updates, canPushOnline);
      } catch (err) {
        toast.error(normalizeDesktopApiError(err).msg);
      }
    },
    [todos, grouped, reorderTodos, canPushOnline],
  );

  const handleMoveToStatus = useCallback(
    (todo: WorkspaceTodoRecord, targetStatus: WorkspaceTodoStatus) => {
      void applyReorder(todo.clientUid, targetStatus, null);
    },
    [applyReorder],
  );

  const handleDropInColumn = useCallback(
    (draggedUid: string, targetStatus: WorkspaceTodoStatus) => {
      void applyReorder(draggedUid, targetStatus, null);
    },
    [applyReorder],
  );

  const handleDropBeforeCard = useCallback(
    (draggedUid: string, targetTodo: WorkspaceTodoRecord) => {
      void applyReorder(draggedUid, targetTodo.status, targetTodo.clientUid);
    },
    [applyReorder],
  );

  return (
    <div data-testid="workspace-todos-panel" className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-ink-secondary">
          支持跨列与列内拖拽排序，设置截止时间后由 Rust 后台每 60 秒自动去重提醒（遵守免打扰与锁屏防窥）。
        </p>
        <Button
          type="button"
          variant="primary"
          size="sm"
          data-testid="workspace-todo-create-btn"
          onClick={openCreateForm}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>新建待办</span>
        </Button>
      </div>

      {formOpen ? (
        <form
          onSubmit={(e) => void handleSubmit(e)}
          data-testid="workspace-todo-form"
          className="grid grid-cols-1 gap-2.5 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-3.5 sm:grid-cols-4"
        >
          <div className="flex flex-col gap-1 sm:col-span-2">
            <label htmlFor="ws-todo-title" className="text-[11px] font-medium text-ink-secondary">
              待办标题
            </label>
            <input
              id="ws-todo-title"
              type="text"
              required
              maxLength={200}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="如：核对季度预算报表"
              className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 text-xs text-ink outline-none focus:border-brand"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="ws-todo-status" className="text-[11px] font-medium text-ink-secondary">
              所在列
            </label>
            <select
              id="ws-todo-status"
              value={status}
              onChange={(e) => setStatus(e.target.value as WorkspaceTodoStatus)}
              className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2 text-xs text-ink outline-none focus:border-brand"
            >
              <option value="TODO">待开始</option>
              <option value="DOING">进行中</option>
              <option value="DONE">已完成</option>
            </select>
          </div>

          <div className="flex flex-col gap-1">
            <label
              htmlFor="ws-todo-priority"
              className="text-[11px] font-medium text-ink-secondary"
            >
              优先级
            </label>
            <select
              id="ws-todo-priority"
              value={priority}
              onChange={(e) => setPriority(e.target.value as WorkspaceTodoPriority)}
              className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2 text-xs text-ink outline-none focus:border-brand"
            >
              <option value="HIGH">高优先级</option>
              <option value="MEDIUM">中优先级</option>
              <option value="LOW">低优先级</option>
            </select>
          </div>

          <div className="flex flex-col gap-1 sm:col-span-2">
            <label htmlFor="ws-todo-desc" className="text-[11px] font-medium text-ink-secondary">
              补充描述（可选）
            </label>
            <input
              id="ws-todo-desc"
              type="text"
              maxLength={2000}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="补充任务背景、对接人或交付物…"
              className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 text-xs text-ink outline-none focus:border-brand"
            />
          </div>

          <div className="flex flex-col gap-1 sm:col-span-2">
            <label htmlFor="ws-todo-due" className="text-[11px] font-medium text-ink-secondary">
              截止提醒时间（可选）
            </label>
            <input
              id="ws-todo-due"
              type="datetime-local"
              value={dueLocal}
              onChange={(e) => setDueLocal(e.target.value)}
              className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 font-mono text-xs text-ink outline-none focus:border-brand"
            />
          </div>

          <div className="flex justify-end gap-2 sm:col-span-4">
            <Button type="button" variant="ghost" size="sm" onClick={() => setFormOpen(false)}>
              取消
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={busy}
              data-testid="workspace-todo-submit-btn"
            >
              {editingUid ? '保存修改' : '创建待办'}
            </Button>
          </div>
        </form>
      ) : null}

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-3">
        {COLUMNS.map((col) => (
          <TodoColumn
            key={col.status}
            status={col.status}
            label={col.label}
            accent={col.accent}
            items={grouped[col.status]}
            focusId={focusId}
            onEdit={openEditForm}
            onDelete={(uid) => void handleDelete(uid)}
            onMoveToStatus={handleMoveToStatus}
            onDropInColumn={handleDropInColumn}
            onDropBeforeCard={handleDropBeforeCard}
          />
        ))}
      </div>
    </div>
  );
}
