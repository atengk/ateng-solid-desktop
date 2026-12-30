import { ArrowDownUp, X } from 'lucide-react';
import { useEffect } from 'react';
import type { ExtensionDrawerTabSlot } from '@/app/extension-wiring';
import { useShellStore } from '@/core/state/shell-store';

/**
 * 主工作台右侧统一「传输与任务抽屉（Transfer & Task Drawer）」宿主容器。
 *
 * 零耦合架构设计：
 * - `ext-file`（文件传输队列）与 `ext-task-center`（异步导入导出任务）彼此零横向导入，
 *   各自向 `extension-wiring` `drawerTabs` 声明页签槽位；
 * - 双开时自动渲染顶部双 Tab 切换条与各页签实时计数；
 * - 单裁其一时自动收敛为单视图直出（不展示多余 Tab 切换条）；
 * - 双裁（`drawerTabs.length === 0`）时零 DOM 挂载、彻底隐身。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface TransferTaskDrawerProps {
  drawerTabs: readonly ExtensionDrawerTabSlot[];
}

export function TransferTaskDrawer({ drawerTabs }: TransferTaskDrawerProps) {
  const drawerOpen = useShellStore((s) => s.drawerOpen);
  const activeDrawerTabId = useShellStore((s) => s.activeDrawerTabId);
  const drawerFocusId = useShellStore((s) => s.drawerFocusId);
  const extensionBadges = useShellStore((s) => s.extensionBadges);
  const openDrawer = useShellStore((s) => s.openDrawer);
  const closeDrawer = useShellStore((s) => s.closeDrawer);

  useEffect(() => {
    if (!drawerOpen || drawerTabs.length === 0 || typeof window === 'undefined') {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeDrawer();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [drawerOpen, drawerTabs.length, closeDrawer]);

  if (drawerTabs.length === 0 || !drawerOpen) {
    return null;
  }

  const activeTab =
    drawerTabs.find(
      (tab) => tab.id === activeDrawerTabId || tab.extensionId === activeDrawerTabId,
    ) ?? drawerTabs[0]!;
  const ActivePanel = activeTab.component;

  return (
    <div
      data-testid="transfer-task-drawer-backdrop"
      className="absolute inset-0 z-30 flex justify-end bg-slate-950/25 backdrop-blur-[1px]"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          closeDrawer();
        }
      }}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="传输与任务抽屉"
        data-testid="transfer-task-drawer"
        className="flex h-full w-full max-w-[420px] flex-col border-l border-border bg-surface shadow-2xl"
      >
        <header className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2 text-xs font-semibold text-ink">
            <ArrowDownUp className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
            <span>{drawerTabs.length === 1 ? activeTab.title : '传输与任务'}</span>
          </div>
          <button
            type="button"
            data-testid="transfer-task-drawer-close"
            aria-label="关闭传输与任务抽屉"
            onClick={closeDrawer}
            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[4px] text-ink-secondary transition-colors hover:bg-subtle hover:text-ink"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </header>

        {drawerTabs.length > 1 ? (
          <div
            role="tablist"
            aria-label="传输与任务页签"
            data-testid="transfer-task-drawer-tablist"
            className="flex shrink-0 items-center gap-1 border-b border-border bg-canvas px-3 py-1.5"
          >
            {drawerTabs.map((tab) => {
              const selected = tab.id === activeTab.id;
              const badgeCount = extensionBadges[tab.badgeKey ?? tab.extensionId] ?? 0;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-testid={`transfer-task-tab-${tab.id}`}
                  onClick={() => openDrawer(tab.id, null)}
                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--solid-desktop-radius-md)] px-2.5 py-1 text-xs font-medium transition-colors ${
                    selected
                      ? 'bg-brand-soft text-brand'
                      : 'text-ink-secondary hover:bg-subtle hover:text-ink'
                  }`}
                >
                  <span>{tab.title}</span>
                  {badgeCount > 0 ? (
                    <span
                      data-testid={`transfer-task-tab-badge-${tab.id}`}
                      className="rounded-full bg-brand px-1.5 py-0.2 font-mono text-[10px] font-semibold text-brand-ink tabular-nums"
                    >
                      {badgeCount > 99 ? '99+' : badgeCount}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-y-auto p-4" data-testid="transfer-task-drawer-body">
          <ActivePanel focusId={drawerFocusId} />
        </div>
      </aside>
    </div>
  );
}
