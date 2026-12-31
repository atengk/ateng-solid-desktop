import { ArrowRight, ClipboardCheck, Zap } from 'lucide-react';
import { useNavigate } from 'react-router';
import { hasRequiredPermissions } from '@/app/extension-wiring';
import type { ExtensionTrayFeedItem } from '@/bridge';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';
import { useExtWorkflowStore } from './ext-workflow-store';

/**
 * `ext-workflow` 今日聚焦首页审批待办聚合卡（挂载于 `focusCards` 槽位，受 `approve`/`start` 权限门控）。
 *
 * 实时汇总待我审批数、未读抄送数与退回待重提数，并展示最近 3 条待办直达入口。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const EMPTY_TRAY_FEED: readonly ExtensionTrayFeedItem[] = [];

export function ExtWorkflowFocusCard() {
  const navigate = useNavigate();
  const userPermissions = useShellStore((s) => s.userPermissions);
  const hubBadge = useShellStore((s) => s.extensionBadges.workflow ?? 0);
  const hubTrayFeed = useShellStore((s) => s.extensionTrayFeeds.workflow ?? EMPTY_TRAY_FEED);

  const counts = useExtWorkflowStore((s) => s.counts);
  const recentTodoItems = useExtWorkflowStore((s) => s.recentTodoItems);

  const canApprove = hasRequiredPermissions(userPermissions, ['ext:workflow:approve']);
  const totalBadge = hubBadge > 0 ? hubBadge : counts.todoCount + counts.unreadCcCount;

  const previewList =
    recentTodoItems.length > 0
      ? recentTodoItems.slice(0, 3).map((item) => ({
          id: item.id,
          title: item.title || `待办 #${item.id}`,
          subtitle: [item.nodeName, item.starterName].filter(Boolean).join(' · '),
          quick: Boolean(item.quickApproveAllowed),
        }))
      : hubTrayFeed.slice(0, 3).map((item) => ({
          id: item.id,
          title: item.title,
          subtitle: item.subtitle ?? '',
          quick: item.badge === '可速批',
        }));

  return (
    <section
      data-testid="ext-workflow-focus-card"
      className="flex flex-col justify-between gap-3 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs"
    >
      <div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-ink">
            <ClipboardCheck className="h-4 w-4 text-brand" aria-hidden="true" />
            <span>审批速办工作台</span>
            <span
              data-testid="ext-workflow-focus-badge"
              className="rounded-full bg-brand-soft px-2 py-0.5 font-mono text-[10px] font-semibold text-brand tabular-nums"
            >
              {totalBadge} 待处理
            </span>
          </div>
          <div className="flex items-center gap-2 font-mono text-[10px] text-ink-muted">
            {canApprove ? (
              <>
                <span>待办 {counts.todoCount}</span>
                <span>抄送 {counts.unreadCcCount}</span>
              </>
            ) : null}
            <span>退回 {counts.returnedCount}</span>
          </div>
        </div>

        <div className="mt-2.5 flex flex-col gap-1.5">
          {!canApprove ? (
            <p className="rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2.5 text-[11px] text-ink-secondary">
              当前账号拥有发起视角权限，可前往「我发起的」跟踪申请进度与撤回在途单据。
            </p>
          ) : previewList.length === 0 ? (
            <p className="rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2.5 text-[11px] text-ink-muted">
              当前暂无待审批任务，新待办到达时将自动同步至此。
            </p>
          ) : (
            previewList.map((item) => (
              <button
                key={item.id}
                type="button"
                data-testid={`ext-workflow-focus-item-${item.id}`}
                onClick={() =>
                  void navigate(`/main/workflow?tab=todo&taskId=${encodeURIComponent(item.id)}`)
                }
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-canvas px-2.5 py-2 text-left transition-colors hover:border-brand"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-medium text-ink">{item.title}</div>
                  {item.subtitle ? (
                    <div className="mt-0.5 truncate text-[10px] text-ink-muted">{item.subtitle}</div>
                  ) : null}
                </div>
                {item.quick ? (
                  <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-brand-soft px-1.5 py-0.5 text-[10px] font-medium text-brand">
                    <Zap className="h-2.5 w-2.5" aria-hidden="true" />
                    <span>可速批</span>
                  </span>
                ) : null}
              </button>
            ))
          )}
        </div>
      </div>

      <div className="flex justify-end pt-1">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          data-testid="ext-workflow-focus-open-btn"
          onClick={() => void navigate(canApprove ? '/main/workflow?tab=todo' : '/main/workflow?tab=started')}
        >
          <span>进入审批速办</span>
          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>
    </section>
  );
}
