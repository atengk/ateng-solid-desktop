import { BellOff, Radio } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import {
  SOLID_EVENTS,
  useTauriEvent,
  type NoticeRuntimeSnapshot,
  type NoticeUpdatedEvent,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { dispatchBizUrl } from '@/core/routing/biz-url';
import { useShellStore } from '@/core/state/shell-store';
import { useExtNoticeStore } from './ext-notice-store';

/**
 * `ext-notice` 顶栏生命周期守护与低调状态微标挂件（挂载于 `topBarWidgets` 槽位）。
 *
 * 职责：
 * 1. 受 `enabledExtensions` 门控仅在启用 `notice` 扩展且已登录时挂载，按在线/离线/登出态启停 Rust 单点 SSE 长连接；
 * 2. 订阅 `solid://ext-notice-stream-state` 与 `solid://ext-notice-updated` 事件驱动收件箱与首页聚焦卡实时同步，
 *    并在收到系统通知点击回调（`reason === 'notification_clicked'`）时调用 Core `dispatchBizUrl` 精准分发；
 * 3. 开启专注免打扰或命中 `111009` 降级轮询时在顶栏呈现极低调胶囊微标，常态零视觉干扰。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export function ExtNoticeRuntimeWidget() {
  const navigate = useNavigate();
  const authStatus = useShellStore((s) => s.authStatus);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const profiles = useShellStore((s) => s.profiles);
  const enabledExtensions = useShellStore((s) => s.enabledExtensions);
  const openDrawer = useShellStore((s) => s.openDrawer);

  const streamMode = useExtNoticeStore((s) => s.streamMode);
  const dndEnabled = useExtNoticeStore((s) => s.preferences.dndEnabled);
  const dndStartTime = useExtNoticeStore((s) => s.preferences.dndStartTime);
  const dndEndTime = useExtNoticeStore((s) => s.preferences.dndEndTime);
  const startStream = useExtNoticeStore((s) => s.startStream);
  const stopStream = useExtNoticeStore((s) => s.stopStream);
  const refreshRecent = useExtNoticeStore((s) => s.refreshRecent);
  const applyRuntimeSnapshot = useExtNoticeStore((s) => s.applyRuntimeSnapshot);
  const bumpRefresh = useExtNoticeStore((s) => s.bumpRefresh);

  const startedRef = useRef(false);

  useEffect(() => {
    if (authStatus === 'authenticated') {
      startedRef.current = true;
      void startStream().catch(() => {
        // 连接异常交由 Rust 退避重试或用户手动刷新，不刷屏弹窗
      });
    } else if (startedRef.current) {
      startedRef.current = false;
      void stopStream().catch(() => {});
    }
  }, [authStatus, activeProfileId, startStream, stopStream]);

  useEffect(() => {
    return () => {
      if (startedRef.current) {
        startedRef.current = false;
        void stopStream().catch(() => {});
      }
    };
  }, [stopStream]);

  useTauriEvent<NoticeRuntimeSnapshot>(SOLID_EVENTS.EXT_NOTICE_STREAM_STATE, (snapshot) => {
    if (snapshot && typeof snapshot === 'object') {
      applyRuntimeSnapshot(snapshot);
    }
  });

  useTauriEvent<NoticeUpdatedEvent>(SOLID_EVENTS.EXT_NOTICE_UPDATED, (payload) => {
    if (!payload || typeof payload !== 'object') return;
    bumpRefresh(typeof payload.unreadCount === 'number' ? payload.unreadCount : undefined);
    void refreshRecent().catch(() => {});

    if (payload.reason === 'notification_clicked' && payload.bizUrl) {
      const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;
      const webBase = activeProfile?.webAdminUrl || BRAND_CONFIG.defaultWebAdminUrl || '';
      void dispatchBizUrl(payload.bizUrl, {
        activeExtensionIds: enabledExtensions,
        webAdminUrl: webBase,
        navigateMain: (route) => navigate(route),
        openDrawerInMain: (tabId, focusId) => openDrawer(tabId, focusId),
      }).catch((err) => {
        toast.error(err instanceof Error ? err.message : String(err));
      });
    }
  });

  if (dndEnabled) {
    const windowText =
      dndStartTime && dndEndTime ? `${dndStartTime}–${dndEndTime}` : '全天静音';
    return (
      <button
        type="button"
        data-testid="ext-notice-dnd-pill"
        title={`专注免打扰已开启（${windowText}），点击调整配置`}
        onClick={() => void navigate('/main/inbox?panel=dnd')}
        className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-border bg-subtle px-2 text-[11px] font-medium text-ink-secondary transition-colors hover:border-brand hover:text-brand"
      >
        <BellOff className="h-3 w-3 text-warning" aria-hidden="true" />
        <span>免打扰中</span>
      </button>
    );
  }

  if (streamMode === 'polling_fallback') {
    return (
      <button
        type="button"
        data-testid="ext-notice-polling-pill"
        title="服务端未启用通知 SSE 实时推送，已自动平滑降级为 60 秒轮询"
        onClick={() => void navigate('/main/inbox')}
        className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-border bg-canvas px-2 text-[10px] font-medium text-ink-muted transition-colors hover:border-brand hover:text-ink"
      >
        <Radio className="h-2.5 w-2.5" aria-hidden="true" />
        <span>轮询同步</span>
      </button>
    );
  }

  return null;
}
