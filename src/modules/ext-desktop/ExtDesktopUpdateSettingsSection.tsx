import {
  CheckCircle2,
  Download,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from 'lucide-react';
import { useEffect } from 'react';
import { toast } from 'sonner';
import { normalizeDesktopApiError, type DesktopUpdateChannel } from '@/bridge';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';
import { useExtDesktopStore } from './ext-desktop-store';

/**
 * 设置页 `ext-desktop` 独立分栏「桌面更新与终端治理」：
 * 提供更新通道切换（`stable` / `beta`）、手动检查更新策略、当前分发签名能力说明、
 * 原生验签热更新或安全浏览器下载触发，以及离线待补发 `wipe-ack` 队列状态自检。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export function ExtDesktopUpdateSettingsSection() {
  const appVersion = useShellStore((s) => s.appVersion);
  const channel = useExtDesktopStore((s) => s.channel);
  const capability = useExtDesktopStore((s) => s.capability);
  const updatePolicy = useExtDesktopStore((s) => s.updatePolicy);
  const pendingWipeAckCount = useExtDesktopStore((s) => s.pendingWipeAckCount);
  const checkingPolicy = useExtDesktopStore((s) => s.checkingPolicy);
  const installingUpdate = useExtDesktopStore((s) => s.installingUpdate);
  const lastInstallOutcome = useExtDesktopStore((s) => s.lastInstallOutcome);
  const hydrate = useExtDesktopStore((s) => s.hydrate);
  const switchChannel = useExtDesktopStore((s) => s.switchChannel);
  const checkUpdatePolicy = useExtDesktopStore((s) => s.checkUpdatePolicy);
  const executeInstallOrFallbackDownload = useExtDesktopStore(
    (s) => s.executeInstallOrFallbackDownload,
  );
  const relaunchAfterInstall = useExtDesktopStore((s) => s.relaunchAfterInstall);

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  const effectiveCap = updatePolicy?.capability ?? capability;
  const isNativeUpdater = effectiveCap?.mode === 'native_signed_updater';

  const handleSelectChannel = async (next: DesktopUpdateChannel) => {
    try {
      await switchChannel(next);
      toast.success(`已切换更新订阅通道为 ${next}`);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const handleManualCheck = async () => {
    try {
      const policy = await checkUpdatePolicy(channel);
      if (policy.updateType === 'UP_TO_DATE') {
        toast.success(`当前版本 v${policy.currentVersion} 已是最新`);
      } else if (policy.updateType === 'OPTIONAL') {
        toast.info(`发现可选新版本 v${policy.latestVersion}`);
      } else {
        toast.warning(`需强制更新至 v${policy.latestVersion}`);
      }
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const handleInstall = async () => {
    try {
      const outcome = await executeInstallOrFallbackDownload();
      if (outcome.mode === 'browser_download_fallback') {
        toast.info('已通过浏览器打开安全安装包下载链接');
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
    <div data-testid="ext-desktop-update-settings" className="flex flex-col gap-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2.5">
        <div>
          <div className="font-medium text-ink">订阅更新通道</div>
          <div className="mt-0.5 text-[11px] text-ink-muted">
            正式办公推荐 <code>stable</code> 稳定通道，抢先体验测试版可切至 <code>beta</code>。
          </div>
        </div>
        <div className="flex items-center gap-1.5" role="group" aria-label="更新通道选择">
          <Button
            type="button"
            variant={channel === 'stable' ? 'primary' : 'secondary'}
            size="sm"
            data-testid="ext-desktop-channel-stable"
            aria-pressed={channel === 'stable'}
            onClick={() => void handleSelectChannel('stable')}
          >
            稳定版 (stable)
          </Button>
          <Button
            type="button"
            variant={channel === 'beta' ? 'primary' : 'secondary'}
            size="sm"
            data-testid="ext-desktop-channel-beta"
            aria-pressed={channel === 'beta'}
            onClick={() => void handleSelectChannel('beta')}
          >
            预览版 (beta)
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-canvas px-3 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 font-medium text-ink">
            <CheckCircle2 className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
            <span>
              当前版本 <span className="font-mono">v{updatePolicy?.currentVersion || appVersion}</span>
              {updatePolicy?.latestVersion ? (
                <span className="ml-2 text-ink-secondary">
                  · 远端最新 <span className="font-mono">v{updatePolicy.latestVersion}</span>
                </span>
              ) : null}
            </span>
          </div>
          <div className="mt-1 text-[11px] text-ink-muted">
            {updatePolicy?.updateType === 'OPTIONAL'
              ? '存在可选新版本，点击右侧按钮即可开始更新。'
              : updatePolicy?.updateType === 'FORCE'
                ? '当前版本低于最低兼容要求，须强制升级。'
                : '当前已是该通道下的最新版本。'}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="ext-desktop-check-update-btn"
            disabled={checkingPolicy}
            onClick={() => void handleManualCheck()}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${checkingPolicy ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>{checkingPolicy ? '检查中…' : '检查更新'}</span>
          </Button>

          {updatePolicy && updatePolicy.updateType !== 'UP_TO_DATE' ? (
            lastInstallOutcome?.restartRequired ? (
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={() => void relaunchAfterInstall()}
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>立即重启</span>
              </Button>
            ) : (
              <Button
                type="button"
                variant="primary"
                size="sm"
                data-testid="ext-desktop-settings-install-btn"
                disabled={installingUpdate}
                onClick={() => void handleInstall()}
              >
                {isNativeUpdater ? (
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{isNativeUpdater ? '验签安装更新' : '浏览器下载安装包'}</span>
              </Button>
            )
          ) : null}
        </div>
      </div>

      <div className="flex flex-col gap-1.5 rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2.5 text-[11px] text-ink-secondary">
        <div className="flex items-center gap-1.5 font-medium text-ink">
          <ShieldCheck className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
          <span>
            更新执行模式：
            {isNativeUpdater ? '原生 Ed25519 签名静默热更新' : '安全浏览器下载降级模式'}
          </span>
        </div>
        {effectiveCap?.fallbackReason ? <p>{effectiveCap.fallbackReason}</p> : null}
        {pendingWipeAckCount > 0 ? (
          <p className="text-warning">
            存在 {pendingWipeAckCount} 条离线远程擦除回执等待联网后自动补发。
          </p>
        ) : null}
      </div>
    </div>
  );
}
