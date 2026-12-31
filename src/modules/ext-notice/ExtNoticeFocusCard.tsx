import { ArrowRight, Bell, BellOff, SlidersHorizontal } from 'lucide-react';
import { useNavigate } from 'react-router';
import type { ExtensionTrayFeedItem } from '@/bridge';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';
import { useExtNoticeStore } from './ext-notice-store';

/**
 * `ext-notice` 今日聚焦首页聚合卡片（挂载于 `focusCards` 槽位）。
 *
 * 实时汇总未读站内通知数、专注免打扰与通道状态，并展示最近 3 条通知摘要，
 * 点击任意条目直达收件箱对应详情（`/main/inbox?noticeId=<id>`）。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const EMPTY_TRAY_FEED: readonly ExtensionTrayFeedItem[] = [];

export function ExtNoticeFocusCard() {
  const navigate = useNavigate();
  const runtimeMode = useShellStore((s) => s.runtimeMode);
  const hubBadge = useShellStore((s) => s.extensionBadges.notice ?? 0);
  const hubTrayFeed = useShellStore((s) => s.extensionTrayFeeds.notice ?? EMPTY_TRAY_FEED);

  const unreadCount = useExtNoticeStore((s) => s.unreadCount);
  const streamMode = useExtNoticeStore((s) => s.streamMode);
  const recentItems = useExtNoticeStore((s) => s.recentItems);
  const dndEnabled = useExtNoticeStore((s) => s.preferences.dndEnabled);

  const effectiveUnread = hubBadge > 0 ? hubBadge : unreadCount;

  const previewList =
    recentItems.length > 0
      ? recentItems.slice(0, 3).map((item) => ({
          id: item.id,
          title: item.title,
          publishTime: item.publishTime ?? '',
          isRead: item.isRead,
          level: item.level,
        }))
      : hubTrayFeed.slice(0, 3).map((item) => ({
          id: item.id,
          title: item.title,
          publishTime: item.subtitle ?? '',
          isRead: item.badge?.includes('未读') ? 0 : 1,
          level: item.badge?.includes('紧急') ? 'URGENT' : 'NORMAL',
        }));

  const modeLabel =
    runtimeMode !== 'tauri'
      ? '浏览器预览'
      : streamMode === 'connected'
        ? '实时连接'
        : streamMode === 'polling_fallback'
          ? '60s 轮询降级'
          : streamMode === 'connecting'
            ? '连接中'
            : '待连接';

  return (
    <section
      data-testid="ext-notice-focus-card"
      className="flex flex-col justify-between gap-3 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs"
    >
      <div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-ink">
            <Bell className="h-4 w-4 text-brand" aria-hidden="true" />
            <span>站内通知收件箱</span>
            <span
              data-testid="ext-notice-focus-unread"
              className="rounded-full bg-brand-soft px-2 py-0.5 font-mono text-[10px] font-semibold text-brand tabular-nums"
            >
              {effectiveUnread} 未读
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            {dndEnabled ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-1.5 py-0.5 text-[10px] font-medium text-warning">
                <BellOff className="h-2.5 w-2.5" aria-hidden="true" />
                <span>免打扰</span>
              </span>
            ) : null}
            <span
              data-testid="ext-notice-focus-mode"
              className="rounded-full bg-subtle px-2 py-0.5 text-[10px] text-ink-secondary"
            >
              {modeLabel}
            </span>
          </div>
        </div>

        <div className="mt-2.5 flex flex-col gap-1.5">
          {previewList.length === 0 ? (
            <p className="rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2.5 text-[11px] text-ink-muted">
              暂无未读或近期站内通知，新消息到达时将实时同步至此。
            </p>
          ) : (
            previewList.map((item) => (
              <button
                key={item.id}
                type="button"
                data-testid={`ext-notice-focus-item-${item.id}`}
                onClick={() => void navigate(`/main/inbox?noticeId=${encodeURIComponent(item.id)}`)}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-canvas px-2.5 py-2 text-left transition-colors hover:border-brand"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      item.isRead === 0 ? 'bg-brand' : 'bg-border'
                    }`}
                  />
                  <span
                    className={`truncate text-xs ${
                      item.isRead === 0 ? 'font-medium text-ink' : 'text-ink-secondary'
                    }`}
                  >
                    {item.title}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {item.level === 'URGENT' ? (
                    <span className="rounded bg-danger-soft px-1.5 py-0.5 text-[10px] font-medium text-danger">
                      紧急
                    </span>
                  ) : null}
                  {item.publishTime ? (
                    <span className="font-mono text-[10px] text-ink-muted">
                      {item.publishTime.slice(5, 16)}
                    </span>
                  ) : null}
                </div>
              </button>
            ))
          )}
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 pt-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void navigate('/main/inbox?panel=dnd')}
        >
          <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
          <span>免打扰设置</span>
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          data-testid="ext-notice-focus-open-inbox"
          onClick={() => void navigate('/main/inbox')}
        >
          <span>打开收件箱</span>
          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>
    </section>
  );
}
