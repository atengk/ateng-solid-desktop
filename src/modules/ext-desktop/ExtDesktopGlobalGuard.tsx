import {
  AlertTriangle,
  ArrowUpCircle,
  Download,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldX,
  X,
} from 'lucide-react';
import { useEffect, useRef } from 'react';
import { toast } from 'sonner';
import {
  SOLID_EVENTS,
  normalizeDesktopApiError,
  useTauriEvent,
  type DesktopUpdatePolicySnapshot,
  type DeviceSecurityNotice,
  type UpdateProgressPayload,
} from '@/bridge';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';
import { useExtDesktopStore } from './ext-desktop-store';

/**
 * `ext-desktop` 全局生命周期守护、全屏强更阻断覆层（`FORCE`）、可选更新详情弹层
 * 以及 `129009`（已吊销）/ `129010`（已完成远程擦除）/ `129011`（已擦除）明确安全告知弹窗。
 *
 * 严格遵循 Spec 13D 双轨更新原则：
 * - 未登录冷启动、切换连接配置与切换通道均自动触发匿名 `/policy` 策略校验；
 * - 登录后且 `desktop` 位于 `enabledExtensions` 时立即触发一次认证心跳；
 * - 监听浏览器 `online` 事件补发离线待回执 `wipe-ack`；
 * - `FORCE` 状态下展示不可关闭的全屏阻断覆层，无公钥开源包或 Linux `.deb` 自动切换安全浏览器下载链接。
 *
 * @author Ateng
 * @since 2026-12-30
 */

function formatProgressPercent(progress: UpdateProgressPayload | null): string | null {
  if (!progress || !progress.totalBytes || progress.totalBytes <= 0) {
    return null;
  }
  const pct = Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100));
  return `${pct}%`;
}

export function ExtDesktopGlobalGuard() {
  const initialized = useShellStore((s) => s.initialized);
  const authStatus = useShellStore((s) => s.authStatus);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const currentUser = useShellStore((s) => s.currentUser);
  const enabledExtensions = useShellStore((s) => s.enabledExtensions);
  const setDeviceFingerprintResetSuggested = useShellStore(
    (s) => s.setDeviceFingerprintResetSuggested,
  );

  const updatePolicy = useExtDesktopStore((s) => s.updatePolicy);
  const capability = useExtDesktopStore((s) => s.capability);
  const securityNotice = useExtDesktopStore((s) => s.securityNotice);
  const installingUpdate = useExtDesktopStore((s) => s.installingUpdate);
  const installProgress = useExtDesktopStore((s) => s.installProgress);
  const lastInstallOutcome = useExtDesktopStore((s) => s.lastInstallOutcome);
  const updateModalOpen = useExtDesktopStore((s) => s.updateModalOpen);
  const hydrate = useExtDesktopStore((s) => s.hydrate);
  const applyUpdatePolicy = useExtDesktopStore((s) => s.applyUpdatePolicy);
  const applySecurityNotice = useExtDesktopStore((s) => s.applySecurityNotice);
  const applyInstallProgress = useExtDesktopStore((s) => s.applyInstallProgress);
  const setUpdateModalOpen = useExtDesktopStore((s) => s.setUpdateModalOpen);
  const checkUpdatePolicy = useExtDesktopStore((s) => s.checkUpdatePolicy);
  const runHeartbeat = useExtDesktopStore((s) => s.runHeartbeat);
  const flushPendingWipeAcks = useExtDesktopStore((s) => s.flushPendingWipeAcks);
  const executeInstallOrFallbackDownload = useExtDesktopStore(
    (s) => s.executeInstallOrFallbackDownload,
  );
  const relaunchAfterInstall = useExtDesktopStore((s) => s.relaunchAfterInstall);
  const dismissSecurityNotice = useExtDesktopStore((s) => s.dismissSecurityNotice);

  const lastHeartbeatKeyRef = useRef<string | null>(null);

  // 1. 首次启动水合 ext-desktop 运行态并按激活环境拉取匿名更新策略（覆盖未登录冷启动与切换环境）
  useEffect(() => {
    if (!initialized || !activeProfileId) {
      return;
    }
    let cancelled = false;
    void hydrate()
      .then((snap) => {
        if (cancelled) return;
        if (snap?.lastSecurityNotice?.kind === 'already_wiped') {
          setDeviceFingerprintResetSuggested(true);
        }
        return checkUpdatePolicy().catch(() => null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [initialized, activeProfileId, hydrate, checkUpdatePolicy, setDeviceFingerprintResetSuggested]);

  // 2. 登录水合完成且 `desktop` 已启用时立即执行一次认证心跳（同会话身份去重）
  useEffect(() => {
    const desktopEnabled = enabledExtensions.includes('desktop');
    if (authStatus !== 'authenticated' || !activeProfileId || !currentUser || !desktopEnabled) {
      if (authStatus !== 'authenticated') {
        lastHeartbeatKeyRef.current = null;
      }
      return;
    }
    const key = `${activeProfileId}:${currentUser.tenantId}:${currentUser.userId}`;
    if (lastHeartbeatKeyRef.current === key) {
      return;
    }
    lastHeartbeatKeyRef.current = key;
    void runHeartbeat().catch(() => {
      // 网络瞬时失败留待 5 分钟定时心跳重试
    });
  }, [authStatus, activeProfileId, currentUser, enabledExtensions, runHeartbeat]);

  // 3. 监听网络恢复事件，自动补发离线待回执 wipe-ack
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () => {
      void flushPendingWipeAcks();
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [flushPendingWipeAcks]);

  // 4. 订阅 Rust 广播的更新策略、下载进度与终端安全拦截事件
  useTauriEvent<DesktopUpdatePolicySnapshot>(SOLID_EVENTS.EXT_DESKTOP_UPDATE_POLICY, (policy) => {
    applyUpdatePolicy(policy);
  });

  useTauriEvent<UpdateProgressPayload>(SOLID_EVENTS.EXT_DESKTOP_UPDATE_PROGRESS, (progress) => {
    applyInstallProgress(progress);
  });

  useTauriEvent<DeviceSecurityNotice>(SOLID_EVENTS.EXT_DESKTOP_SECURITY_NOTICE, (notice) => {
    applySecurityNotice(notice);
    if (notice.kind === 'already_wiped') {
      setDeviceFingerprintResetSuggested(true);
    }
  });

  const isForceBlocked = Boolean(
    updatePolicy && (updatePolicy.forceUpdate || updatePolicy.updateType === 'FORCE'),
  );
  const showOptionalModal = Boolean(
    !isForceBlocked && updateModalOpen && updatePolicy && updatePolicy.updateType === 'OPTIONAL',
  );
  const effectiveCap = updatePolicy?.capability ?? capability;
  const isNativeUpdater = effectiveCap?.mode === 'native_signed_updater';
  const progressPercent = formatProgressPercent(installProgress);

  const handleInstallAction = async () => {
    try {
      const outcome = await executeInstallOrFallbackDownload();
      if (outcome.mode === 'browser_download_fallback') {
        toast.info('已在默认浏览器打开安全安装包下载链接');
      } else if (outcome.installed) {
        toast.success('更新包已通过 Ed25519 验签并安装完成');
      } else {
        toast.info(outcome.message);
      }
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  return (
    <>
      {/* A. 全屏不可跳过强制更新阻断覆层（FORCE） */}
      {isForceBlocked && updatePolicy ? (
        <div
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="force-update-title"
          data-testid="ext-desktop-force-update-overlay"
          className="fixed inset-0 z-50 flex items-center justify-center bg-canvas/95 p-6 backdrop-blur-sm"
        >
          <div className="w-full max-w-md rounded-[var(--solid-desktop-radius-lg)] border border-warning/50 bg-surface p-6 shadow-xl">
            <div className="mb-3 flex items-center gap-2.5 text-warning">
              <AlertTriangle className="h-5 w-5 shrink-0" aria-hidden="true" />
              <h2 id="force-update-title" className="text-base font-semibold text-ink">
                当前客户端版本过低，须升级后继续使用
              </h2>
            </div>

            <p className="text-xs leading-relaxed text-ink-secondary">
              当前版本 <strong className="font-mono text-ink">v{updatePolicy.currentVersion}</strong>{' '}
              低于平台最低兼容版本{' '}
              <strong className="font-mono text-ink">
                v{updatePolicy.minSupportedVersion || updatePolicy.latestVersion || '-'}
              </strong>
              。请立即升级至最新版本{' '}
              <strong className="font-mono text-brand">
                v{updatePolicy.latestVersion || '-'}
              </strong>
              （通道：{updatePolicy.channel}）。
            </p>

            {updatePolicy.releaseNotes ? (
              <div className="mt-3 max-h-36 overflow-y-auto rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle p-3 text-[11px] whitespace-pre-wrap text-ink-regular">
                {updatePolicy.releaseNotes}
              </div>
            ) : null}

            {!isNativeUpdater && effectiveCap?.fallbackReason ? (
              <div
                data-testid="ext-desktop-updater-fallback-hint"
                className="mt-3 rounded-[var(--solid-desktop-radius-md)] border border-border bg-subtle px-3 py-2 text-[11px] text-ink-secondary"
              >
                {effectiveCap.fallbackReason}
              </div>
            ) : null}

            {installProgress ? (
              <div
                data-testid="ext-desktop-update-progress"
                className="mt-3 rounded-[var(--solid-desktop-radius-md)] border border-brand/30 bg-brand-soft px-3 py-2 text-[11px] text-brand"
              >
                {installProgress.message ||
                  `正在下载签名安装包${progressPercent ? `（${progressPercent}）` : '…'}`}
              </div>
            ) : null}

            <div className="mt-5 flex items-center justify-end gap-2">
              {lastInstallOutcome?.restartRequired ? (
                <Button
                  type="button"
                  variant="primary"
                  size="md"
                  data-testid="ext-desktop-relaunch-btn"
                  onClick={() => void relaunchAfterInstall()}
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>立即重启应用</span>
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="primary"
                  size="md"
                  data-testid="ext-desktop-force-update-action"
                  disabled={installingUpdate}
                  onClick={() => void handleInstallAction()}
                >
                  {isNativeUpdater ? (
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>
                    {installingUpdate
                      ? '正在下载并验签…'
                      : isNativeUpdater
                        ? '立即下载并验签安装'
                        : '在浏览器中安全下载安装包'}
                  </span>
                </Button>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* B. 可选更新详情弹窗（由顶栏更新微标唤起） */}
      {showOptionalModal && updatePolicy ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="optional-update-title"
          data-testid="ext-desktop-optional-update-modal"
          className="fixed inset-0 z-40 flex items-center justify-center bg-black/35 p-6 backdrop-blur-[1px]"
        >
          <div className="w-full max-w-md rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-5 shadow-xl">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ArrowUpCircle className="h-4 w-4 text-brand" aria-hidden="true" />
                <h2 id="optional-update-title" className="text-sm font-semibold text-ink">
                  发现新版本 v{updatePolicy.latestVersion}
                </h2>
              </div>
              <button
                type="button"
                aria-label="关闭更新弹窗"
                onClick={() => setUpdateModalOpen(false)}
                className="cursor-pointer rounded p-1 text-ink-muted hover:bg-subtle hover:text-ink"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <p className="text-xs text-ink-secondary">
              当前版本 <span className="font-mono">v{updatePolicy.currentVersion}</span> · 订阅通道{' '}
              <span className="font-mono">{updatePolicy.channel}</span>
            </p>

            {updatePolicy.releaseNotes ? (
              <div className="mt-3 max-h-40 overflow-y-auto rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle p-3 text-[11px] whitespace-pre-wrap text-ink-regular">
                {updatePolicy.releaseNotes}
              </div>
            ) : null}

            {!isNativeUpdater && effectiveCap?.fallbackReason ? (
              <div className="mt-3 rounded-[var(--solid-desktop-radius-md)] border border-border bg-subtle px-3 py-2 text-[11px] text-ink-secondary">
                {effectiveCap.fallbackReason}
              </div>
            ) : null}

            {installProgress ? (
              <div className="mt-3 rounded-[var(--solid-desktop-radius-md)] border border-brand/30 bg-brand-soft px-3 py-2 text-[11px] text-brand">
                {installProgress.message ||
                  `正在下载签名安装包${progressPercent ? `（${progressPercent}）` : '…'}`}
              </div>
            ) : null}

            <div className="mt-4 flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setUpdateModalOpen(false)}
              >
                稍后提醒
              </Button>
              {lastInstallOutcome?.restartRequired ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={() => void relaunchAfterInstall()}
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>立即重启生效</span>
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  data-testid="ext-desktop-optional-update-action"
                  disabled={installingUpdate}
                  onClick={() => void handleInstallAction()}
                >
                  {installingUpdate ? (
                    <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : isNativeUpdater ? (
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>
                    {installingUpdate
                      ? '下载验签中…'
                      : isNativeUpdater
                        ? '立即验签更新'
                        : '浏览器安全下载'}
                  </span>
                </Button>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* C. 终端安全拦截告知弹窗（129009 已吊销 / 129010 已完成远程擦除 / 129011 已擦除） */}
      {securityNotice ? (
        <div
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="device-security-notice-title"
          data-testid="ext-desktop-security-notice-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-6 backdrop-blur-[1px]"
        >
          <div className="w-full max-w-md rounded-[var(--solid-desktop-radius-lg)] border border-danger/40 bg-surface p-5 shadow-xl">
            <div className="mb-3 flex items-center gap-2.5 text-danger">
              {securityNotice.kind === 'wiped' ? (
                <ShieldX className="h-5 w-5 shrink-0" aria-hidden="true" />
              ) : (
                <ShieldAlert className="h-5 w-5 shrink-0" aria-hidden="true" />
              )}
              <h2 id="device-security-notice-title" className="text-sm font-semibold text-ink">
                {securityNotice.kind === 'wiped'
                  ? '本机已完成远程安全擦除 (129010)'
                  : securityNotice.kind === 'revoked'
                    ? '当前桌面终端已被吊销信任 (129009)'
                    : '当前桌面终端处于已擦除限制态 (129011)'}
              </h2>
            </div>

            <p className="text-xs leading-relaxed text-ink-regular">{securityNotice.message}</p>

            {securityNotice.reason ? (
              <div
                data-testid="ext-desktop-security-notice-reason"
                className="mt-2.5 rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-3 py-2 text-[11px] text-ink-secondary"
              >
                原因说明：{securityNotice.reason}
              </div>
            ) : null}

            {securityNotice.kind === 'wiped' ? (
              <div className="mt-2.5 flex flex-wrap gap-2 text-[11px] text-ink-muted">
                <span>
                  隔离库状态：{securityNotice.vaultShredded ? '已物理粉碎' : '本地无残留库'}
                </span>
                <span>·</span>
                <span>
                  审计回执：
                  {securityNotice.wipeAckSent ? '已回传服务端' : '已加入待联网自动补发队列'}
                </span>
              </div>
            ) : null}

            <div className="mt-4 flex justify-end">
              <Button
                type="button"
                variant="primary"
                size="sm"
                data-testid="ext-desktop-security-notice-confirm"
                onClick={() => void dismissSecurityNotice()}
              >
                已知晓
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
