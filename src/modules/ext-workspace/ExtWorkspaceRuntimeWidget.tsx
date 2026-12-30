import { AlertTriangle, CloudOff, RefreshCw } from 'lucide-react';
import { useEffect } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import {
  SOLID_EVENTS,
  syncWorkspaceTzOffset,
  useTauriEvent,
  type WorkspaceDueReminderPayload,
  type WorkspaceSyncOutcome,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { dispatchBizUrl } from '@/core/routing/biz-url';
import { useShellStore } from '@/core/state/shell-store';
import { useExtWorkspaceStore } from './ext-workspace-store';

/**
 * `ext-workspace` 顶栏生命周期守护与低调同步状态微标挂件（挂载于 `topBarWidgets` 槽位）。
 *
 * 职责：
 * 1. 受 `enabledExtensions` 门控挂载：登录/在线水合后立即同步时区偏移、加载隔离库并执行首轮 `push ➔ pull`；
 * 2. 在线态每 `60s` 周期性静默增量拉取；监听浏览器 `online` 事件实现断网复网自动同步；
 * 3. 订阅 Rust `solid://ext-workspace-synced` 与 `solid://ext-workspace-due-reminder` 事件：
 *    收到冲突副本即时提示，收到未发系统通知的待办到期事件时弹应用内温和轻提示并支持点击直达；
 * 4. 仅在存在离线待同步条目或冲突副本时于顶栏展示克制微标，常态零视觉噪音。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const PERIODIC_SYNC_INTERVAL_MS = 60_000;

export function ExtWorkspaceRuntimeWidget() {
  const navigate = useNavigate();
  const authStatus = useShellStore((s) => s.authStatus);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const profiles = useShellStore((s) => s.profiles);
  const enabledExtensions = useShellStore((s) => s.enabledExtensions);
  const openDrawer = useShellStore((s) => s.openDrawer);

  const syncState = useExtWorkspaceStore((s) => s.syncState);
  const isSyncing = useExtWorkspaceStore((s) => s.isSyncing);
  const conflictCount = useExtWorkspaceStore((s) => s.conflictNotices.length);
  const loadLocalAll = useExtWorkspaceStore((s) => s.loadLocalAll);
  const syncNow = useExtWorkspaceStore((s) => s.syncNow);
  const applySyncOutcome = useExtWorkspaceStore((s) => s.applySyncOutcome);

  const isSignedIn = authStatus === 'authenticated' || authStatus === 'offline';

  // 1. 登录或切换环境时加载本机隔离库，在线态自动执行首次 push -> pull
  useEffect(() => {
    if (!isSignedIn) return;
    let cancelled = false;
    void syncWorkspaceTzOffset();
    void loadLocalAll().then(() => {
      if (!cancelled && authStatus === 'authenticated') {
        void syncNow(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isSignedIn, authStatus, activeProfileId, loadLocalAll, syncNow]);

  // 2. 在线态每 60s 周期静默增量拉取 + 监听浏览器 online 复网立即同步
  useEffect(() => {
    if (authStatus !== 'authenticated' || typeof window === 'undefined') {
      return;
    }
    const timer = window.setInterval(() => {
      void syncNow(true);
    }, PERIODIC_SYNC_INTERVAL_MS);

    const onOnline = () => {
      void syncNow(true);
    };
    window.addEventListener('online', onOnline);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', onOnline);
    };
  }, [authStatus, syncNow]);

  useTauriEvent<WorkspaceSyncOutcome>(SOLID_EVENTS.EXT_WORKSPACE_SYNCED, (outcome) => {
    if (!outcome || typeof outcome !== 'object') return;
    applySyncOutcome(outcome);
    void loadLocalAll();
  });

  useTauriEvent<WorkspaceDueReminderPayload>(
    SOLID_EVENTS.EXT_WORKSPACE_DUE_REMINDER,
    (payload) => {
      if (!payload || typeof payload !== 'object') return;
      // 若系统原生通知未能派发（如未装配通知插件或受系统拦截），应用内给出克制轻提示
      if (!payload.osNotified) {
        toast.info(`${payload.title}：${payload.body}`, {
          action:
            payload.bizUrl && !payload.redactedForLockscreen
              ? {
                  label: '查看待办',
                  onClick: () => {
                    const activeProfile =
                      profiles.find((p) => p.id === activeProfileId) ?? null;
                    const webBase =
                      activeProfile?.webAdminUrl || BRAND_CONFIG.defaultWebAdminUrl || '';
                    void dispatchBizUrl(payload.bizUrl!, {
                      activeExtensionIds: enabledExtensions,
                      webAdminUrl: webBase,
                      navigateMain: (route) => navigate(route),
                      openDrawerInMain: (tabId, focusId) => openDrawer(tabId, focusId),
                    }).catch(() => {});
                  },
                }
              : undefined,
        });
      }
    },
  );

  if (conflictCount > 0) {
    return (
      <button
        type="button"
        data-testid="ext-workspace-conflict-pill"
        title={`存在 ${conflictCount} 份便签冲突副本，点击查看`}
        onClick={() => void navigate('/main/workspace?tab=notes')}
        className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-warning/40 bg-warning-soft px-2 text-[11px] font-medium text-warning transition-colors hover:border-warning"
      >
        <AlertTriangle className="h-3 w-3" aria-hidden="true" />
        <span>冲突副本 {conflictCount}</span>
      </button>
    );
  }

  if (authStatus === 'offline' && syncState.dirtyCount > 0) {
    return (
      <button
        type="button"
        data-testid="ext-workspace-dirty-pill"
        title={`离线待同步 ${syncState.dirtyCount} 条效率空间变更，联网后自动同步`}
        onClick={() => void navigate('/main/workspace')}
        className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-border bg-subtle px-2 text-[10px] font-medium text-ink-secondary transition-colors hover:border-brand hover:text-ink"
      >
        <CloudOff className="h-3 w-3 text-warning" aria-hidden="true" />
        <span>待同步 {syncState.dirtyCount}</span>
      </button>
    );
  }

  if (isSyncing) {
    return (
      <span
        data-testid="ext-workspace-syncing-pill"
        className="inline-flex h-6 items-center gap-1 rounded-full border border-border bg-canvas px-2 text-[10px] text-ink-muted"
      >
        <RefreshCw className="h-2.5 w-2.5 animate-spin text-brand" aria-hidden="true" />
        <span>同步中</span>
      </span>
    );
  }

  return null;
}
