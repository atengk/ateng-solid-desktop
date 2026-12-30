import { ArrowRight, CheckSquare, FileText, NotebookPen, Sparkles } from 'lucide-react';
import { useNavigate } from 'react-router';
import { useExtWorkspaceStore } from './ext-workspace-store';

/**
 * `ext-workspace` 今日聚焦首页聚合卡片（挂载于 `focusCards` 槽位）。
 * 展示本机隔离库活跃便签数、未完成待办数、常用片段数及同步状态，支持一键直达对应子页签。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export function ExtWorkspaceFocusCard() {
  const navigate = useNavigate();
  const syncState = useExtWorkspaceStore((s) => s.syncState);
  const todos = useExtWorkspaceStore((s) => s.todos);
  const conflictCount = useExtWorkspaceStore((s) => s.conflictNotices.length);

  const upcomingTodos = todos
    .filter((t) => t.status !== 'DONE')
    .slice(0, 3);

  return (
    <div
      data-testid="ext-workspace-focus-card"
      className="flex flex-col justify-between gap-3 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-ink">
          <NotebookPen className="h-4 w-4 text-brand" aria-hidden="true" />
          <span>效率空间</span>
          <span className="rounded-full bg-subtle px-2 py-0.5 text-[10px] font-normal text-ink-secondary">
            {conflictCount > 0
              ? `冲突副本 ${conflictCount}`
              : syncState.dirtyCount > 0
                ? `待同步 ${syncState.dirtyCount}`
                : 'Local-First 已同步'}
          </span>
        </div>
        <button
          type="button"
          onClick={() => void navigate('/main/workspace')}
          className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-brand hover:underline"
        >
          <span>进入空间</span>
          <ArrowRight className="h-3 w-3" aria-hidden="true" />
        </button>
      </div>

      <div className="grid grid-cols-3 gap-2">
        <button
          type="button"
          onClick={() => void navigate('/main/workspace?tab=notes')}
          className="cursor-pointer rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-2.5 py-2 text-left transition-colors hover:border-brand"
        >
          <div className="flex items-center gap-1 text-[10px] text-ink-muted">
            <FileText className="h-3 w-3 text-brand" aria-hidden="true" />
            <span>便签</span>
          </div>
          <div className="mt-1 font-mono text-sm font-semibold text-ink tabular-nums">
            {syncState.noteCount}
          </div>
        </button>

        <button
          type="button"
          onClick={() => void navigate('/main/workspace?tab=todos')}
          className="cursor-pointer rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-2.5 py-2 text-left transition-colors hover:border-brand"
        >
          <div className="flex items-center gap-1 text-[10px] text-ink-muted">
            <CheckSquare className="h-3 w-3 text-brand" aria-hidden="true" />
            <span>未完待办</span>
          </div>
          <div className="mt-1 font-mono text-sm font-semibold text-ink tabular-nums">
            {syncState.todoOpenCount}
          </div>
        </button>

        <button
          type="button"
          onClick={() => void navigate('/main/workspace?tab=snippets')}
          className="cursor-pointer rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-2.5 py-2 text-left transition-colors hover:border-brand"
        >
          <div className="flex items-center gap-1 text-[10px] text-ink-muted">
            <Sparkles className="h-3 w-3 text-brand" aria-hidden="true" />
            <span>常用片段</span>
          </div>
          <div className="mt-1 font-mono text-sm font-semibold text-ink tabular-nums">
            {syncState.snippetCount}
          </div>
        </button>
      </div>

      {upcomingTodos.length > 0 ? (
        <ul className="flex flex-col gap-1 border-t border-border-light pt-2">
          {upcomingTodos.map((todo) => (
            <li key={todo.clientUid}>
              <button
                type="button"
                onClick={() =>
                  void navigate(
                    `/main/workspace?tab=todos&id=${todo.serverId ?? todo.clientUid}`,
                  )
                }
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded px-1.5 py-1 text-left text-[11px] text-ink-regular transition-colors hover:bg-subtle"
              >
                <span className="truncate">{todo.title}</span>
                <span className="shrink-0 rounded bg-subtle px-1.5 py-0.5 text-[10px] text-ink-muted">
                  {todo.status === 'DOING' ? '进行中' : '待办'}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="border-t border-border-light pt-2 text-[11px] text-ink-muted">
          离线撰写 Markdown 便签、拖拽推进待办看板，网络恢复自动双向同步。
        </p>
      )}
    </div>
  );
}
