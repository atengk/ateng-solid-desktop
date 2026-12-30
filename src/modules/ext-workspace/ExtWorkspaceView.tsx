import {
  AlertTriangle,
  CheckCircle2,
  CheckSquare,
  CloudOff,
  FileText,
  NotebookPen,
  RefreshCw,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import { useEffect } from 'react';
import { useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { normalizeDesktopApiError } from '@/bridge';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';
import { WorkspaceDirectoryPanel } from './WorkspaceDirectoryPanel';
import { WorkspaceNotesPanel } from './WorkspaceNotesPanel';
import { WorkspaceSnippetsPanel } from './WorkspaceSnippetsPanel';
import { WorkspaceTodosPanel } from './WorkspaceTodosPanel';
import { useExtWorkspaceStore } from './ext-workspace-store';

/**
 * `ext-workspace` 主工作台视图（`/main/workspace`）：
 * 承载 4 个子页签（便签 / 待办看板 / 常用片段 / 同事通讯录）、顶部同步状态胶囊与手动同步按钮、
 * 长文本冲突副本一键直达提示条，以及服务端配额/超长拒收告警条。
 *
 * 严格遵循 React 19 `react-hooks/set-state-in-effect`：当前活动页签与定位 `id`/`userId`
 * 直接由 `useSearchParams()` 派生，杜绝在 `useEffect` 内同步调用 `setState`。
 *
 * @author Ateng
 * @since 2026-12-30
 */

type WorkspaceTabKey = 'notes' | 'todos' | 'snippets' | 'directory';

const WORKSPACE_TABS: ReadonlyArray<{
  key: WorkspaceTabKey;
  label: string;
}> = [
  { key: 'notes', label: '便签' },
  { key: 'todos', label: '待办看板' },
  { key: 'snippets', label: '常用片段' },
  { key: 'directory', label: '同事通讯录' },
];

function resolveTabKey(raw: string | null): WorkspaceTabKey {
  if (raw === 'todos' || raw === 'snippets' || raw === 'directory') {
    return raw;
  }
  return 'notes';
}

export function ExtWorkspaceView() {
  const [searchParams, setSearchParams] = useSearchParams();
  const authStatus = useShellStore((s) => s.authStatus);
  const runtimeMode = useShellStore((s) => s.runtimeMode);

  const syncState = useExtWorkspaceStore((s) => s.syncState);
  const isSyncing = useExtWorkspaceStore((s) => s.isSyncing);
  const lastSyncError = useExtWorkspaceStore((s) => s.lastSyncError);
  const conflictNotices = useExtWorkspaceStore((s) => s.conflictNotices);
  const rejectedNotices = useExtWorkspaceStore((s) => s.rejectedNotices);
  const loadLocalAll = useExtWorkspaceStore((s) => s.loadLocalAll);
  const syncNow = useExtWorkspaceStore((s) => s.syncNow);
  const dismissConflictNotice = useExtWorkspaceStore((s) => s.dismissConflictNotice);
  const clearRejectedNotices = useExtWorkspaceStore((s) => s.clearRejectedNotices);

  const activeTab = resolveTabKey(searchParams.get('tab'));
  const focusId = searchParams.get('id');
  const focusUserId = searchParams.get('userId');
  const isOffline = authStatus === 'offline';
  const canPushOnline = authStatus === 'authenticated';

  useEffect(() => {
    void loadLocalAll();
  }, [loadLocalAll]);

  const handleSelectTab = (tab: WorkspaceTabKey) => {
    const next = new URLSearchParams();
    next.set('tab', tab);
    setSearchParams(next, { replace: true });
  };

  const handleManualSync = async () => {
    if (!canPushOnline) {
      toast.info('当前处于离线受控工作态，联网恢复后将自动同步全部待推送变更');
      return;
    }
    try {
      const outcome = await syncNow(false);
      if (!outcome) return;
      if (outcome.conflictCopies.length > 0) {
        toast.warning(
          `同步完成，检测到 ${outcome.conflictCopies.length} 份便签冲突并已自动生成冲突副本`,
        );
      } else if (outcome.rejectedItems.length > 0) {
        toast.warning(`同步完成，但有 ${outcome.rejectedItems.length} 条记录被服务端拒收`);
      } else {
        toast.success('效率空间双向增量同步已完成');
      }
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const handleJumpToConflictCopy = (copyClientUid: string) => {
    const next = new URLSearchParams();
    next.set('tab', 'notes');
    next.set('id', copyClientUid);
    setSearchParams(next, { replace: true });
  };

  return (
    <div
      data-testid="ext-workspace-view"
      className="mx-auto flex h-full w-full max-w-6xl flex-col gap-3"
    >
      {/* 顶部标题、子页签与同步状态胶囊 */}
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <NotebookPen className="h-5 w-5 text-brand" aria-hidden="true" />
            <h1 className="text-base font-semibold tracking-tight text-ink">效率空间</h1>
          </div>

          <div
            role="tablist"
            aria-label="效率空间子视图"
            className="inline-flex rounded-[var(--solid-desktop-radius-md)] border border-border bg-subtle p-0.5"
          >
            {WORKSPACE_TABS.map((tab) => {
              const selected = activeTab === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-testid={`workspace-tab-${tab.key}`}
                  onClick={() => handleSelectTab(tab.key)}
                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--solid-desktop-radius-sm)] px-2.5 py-1 text-xs font-medium transition-colors ${
                    selected
                      ? 'bg-surface text-brand shadow-xs'
                      : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  {tab.key === 'notes' ? (
                    <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : tab.key === 'todos' ? (
                    <CheckSquare className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : tab.key === 'snippets' ? (
                    <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <Users className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* 同步状态胶囊 + 手动同步按钮 */}
        <div className="flex items-center gap-2">
          <span
            data-testid="workspace-sync-status-capsule"
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${
              conflictNotices.length > 0
                ? 'border-warning/40 bg-warning-soft text-warning'
                : isOffline || syncState.dirtyCount > 0
                  ? 'border-border bg-subtle text-ink-secondary'
                  : 'border-border bg-surface text-ink-secondary'
            }`}
          >
            {isSyncing ? (
              <>
                <RefreshCw className="h-3 w-3 animate-spin text-brand" aria-hidden="true" />
                <span>同步中…</span>
              </>
            ) : conflictNotices.length > 0 ? (
              <>
                <AlertTriangle className="h-3 w-3 text-warning" aria-hidden="true" />
                <span>存在冲突副本（{conflictNotices.length}）</span>
              </>
            ) : isOffline ? (
              <>
                <CloudOff className="h-3 w-3 text-warning" aria-hidden="true" />
                <span>离线待同步 {syncState.dirtyCount} 条</span>
              </>
            ) : syncState.dirtyCount > 0 ? (
              <>
                <RefreshCw className="h-3 w-3 text-brand" aria-hidden="true" />
                <span>待同步 {syncState.dirtyCount} 条</span>
              </>
            ) : (
              <>
                <CheckCircle2 className="h-3 w-3 text-success" aria-hidden="true" />
                <span>{runtimeMode === 'browser' ? '在线镜像已同步' : '已同步'}</span>
              </>
            )}
          </span>

          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={isSyncing || isOffline}
            data-testid="workspace-manual-sync-btn"
            onClick={() => void handleManualSync()}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isSyncing ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>立即同步</span>
          </Button>
        </div>
      </header>

      {/* 冲突副本顶部可一键直达跳转提示条 */}
      {conflictNotices.length > 0 ? (
        <section
          role="status"
          data-testid="workspace-conflict-banner"
          className="flex flex-col gap-1.5 rounded-[var(--solid-desktop-radius-lg)] border border-warning/40 bg-warning-soft px-3.5 py-2.5 text-xs text-ink"
        >
          {conflictNotices.map((item) => (
            <div
              key={item.copyClientUid}
              className="flex flex-wrap items-center justify-between gap-2"
            >
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
                <span>
                  {item.reason}：<strong>{item.copyTitle}</strong>
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid={`workspace-conflict-jump-${item.copyClientUid}`}
                  onClick={() => handleJumpToConflictCopy(item.copyClientUid)}
                >
                  查看冲突副本
                </Button>
                <button
                  type="button"
                  aria-label="关闭冲突提示"
                  onClick={() => dismissConflictNotice(item.copyClientUid)}
                  className="cursor-pointer rounded p-1 text-ink-muted hover:bg-surface hover:text-ink"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          ))}
        </section>
      ) : null}

      {/* 服务端配额（130003）或内容超长（130004）拒收提示条（保留本地数据不丢失） */}
      {rejectedNotices.length > 0 ? (
        <section
          role="alert"
          data-testid="workspace-rejected-banner"
          className="flex items-start justify-between gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-danger/40 bg-danger-soft px-3.5 py-2.5 text-xs text-danger"
        >
          <div className="flex flex-col gap-0.5">
            {rejectedNotices.map((r) => (
              <span key={`${r.entityType}-${r.clientUid}`}>
                同步拒收{r.errorCode ? ` (${r.errorCode})` : ''}：{r.errorMessage}（已保留本地内容）
              </span>
            ))}
          </div>
          <button
            type="button"
            aria-label="关闭拒收告警"
            onClick={clearRejectedNotices}
            className="cursor-pointer rounded p-1 hover:bg-surface/40"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </section>
      ) : null}

      {lastSyncError ? (
        <div
          role="status"
          className="rounded-[var(--solid-desktop-radius-md)] border border-border bg-subtle px-3 py-1.5 text-[11px] text-ink-secondary"
        >
          最近同步提示：{lastSyncError}
        </div>
      ) : null}

      {/* 4 子页签主体 */}
      <div className="flex min-h-0 flex-1 flex-col">
        {activeTab === 'notes' ? (
          <WorkspaceNotesPanel canPushOnline={canPushOnline} focusId={focusId} />
        ) : activeTab === 'todos' ? (
          <WorkspaceTodosPanel canPushOnline={canPushOnline} focusId={focusId} />
        ) : activeTab === 'snippets' ? (
          <WorkspaceSnippetsPanel canPushOnline={canPushOnline} focusId={focusId} />
        ) : (
          <WorkspaceDirectoryPanel isOffline={isOffline} focusUserId={focusUserId} />
        )}
      </div>
    </div>
  );
}
