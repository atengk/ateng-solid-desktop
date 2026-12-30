import { Clock, Lock, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { normalizeDesktopApiError, type IdleLockMinutes } from '@/bridge';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';

/**
 * 设置中心「安全与锁屏」分栏：
 * 管理当前账号的 6 位离线快捷 PIN（开启 / 修改 / 关闭 / 立即上锁）与闲置自动锁屏阈值；
 * 当系统密钥环处于 `memory_fallback` Fail-Closed 降级态时明确禁用持久化 PIN。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const IDLE_OPTIONS: ReadonlyArray<{ value: IdleLockMinutes; label: string }> = [
  { value: 0, label: '关闭自动锁屏' },
  { value: 5, label: '闲置 5 分钟' },
  { value: 15, label: '闲置 15 分钟（默认）' },
  { value: 30, label: '闲置 30 分钟' },
];

export function SecurityLockSettingsPanel() {
  const runtimeMode = useShellStore((s) => s.runtimeMode);
  const keyringMode = useShellStore((s) => s.keyringMode);
  const keyringDegradedReason = useShellStore((s) => s.keyringDegradedReason);
  const pinEnabled = useShellStore((s) => s.pinEnabled);
  const idleLockMinutes = useShellStore((s) => s.idleLockMinutes);
  const configurePin = useShellStore((s) => s.configurePin);
  const disablePin = useShellStore((s) => s.disablePin);
  const lockNow = useShellStore((s) => s.lockNow);
  const updateIdleLockMinutes = useShellStore((s) => s.updateIdleLockMinutes);

  const [currentPin, setCurrentPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [disableCurrentPin, setDisableCurrentPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const pinUnavailable = runtimeMode === 'browser' || keyringMode === 'memory_fallback';

  const handleConfigurePin = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMessage(null);
    if (!/^\d{6}$/.test(newPin)) {
      setErrorMessage('新 PIN 必须为 6 位纯数字');
      return;
    }
    if (newPin !== confirmPin) {
      setErrorMessage('两次输入的 6 位 PIN 不一致');
      return;
    }
    if (pinEnabled && !/^\d{6}$/.test(currentPin)) {
      setErrorMessage('修改既有 PIN 须先输入当前 6 位 PIN');
      return;
    }

    setBusy(true);
    try {
      await configurePin(pinEnabled ? currentPin : null, newPin);
      setCurrentPin('');
      setNewPin('');
      setConfirmPin('');
      toast.success(pinEnabled ? '已更新本机 6 位快捷 PIN' : '已启用本机 6 位离线快捷 PIN 锁屏');
    } catch (err) {
      setErrorMessage(normalizeDesktopApiError(err).msg);
    } finally {
      setBusy(false);
    }
  };

  const handleDisablePin = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMessage(null);
    if (!/^\d{6}$/.test(disableCurrentPin)) {
      setErrorMessage('关闭锁屏须核验当前 6 位 PIN');
      return;
    }
    setBusy(true);
    try {
      await disablePin(disableCurrentPin);
      setDisableCurrentPin('');
      toast.success('已关闭本机快捷 PIN 锁屏');
    } catch (err) {
      setErrorMessage(normalizeDesktopApiError(err).msg);
    } finally {
      setBusy(false);
    }
  };

  const handleLockNow = async () => {
    try {
      await lockNow();
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const handleIdleChange = async (minutes: IdleLockMinutes) => {
    try {
      await updateIdleLockMinutes(minutes);
      toast.success(minutes === 0 ? '已关闭闲置自动锁屏' : `已设为闲置 ${minutes} 分钟后自动锁屏`);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {keyringMode === 'memory_fallback' ? (
        <div
          role="status"
          data-testid="pin-memory-fallback-notice"
          className="flex items-start gap-2.5 rounded-[var(--solid-desktop-radius-lg)] border border-warning/40 bg-warning-soft px-4 py-3 text-xs text-ink"
        >
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
          <span>
            {keyringDegradedReason ||
              '当前系统密钥环不可用（Fail-Closed 进程内存态），已禁用持久化 6 位 PIN 锁屏以防明文落盘。'}
          </span>
        </div>
      ) : null}

      <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-ink">
            <ShieldCheck className="h-4 w-4 text-brand" aria-hidden="true" />
            <span>本机 6 位离线快捷 PIN 锁屏</span>
            <span
              data-testid="pin-status-badge"
              className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                pinEnabled
                  ? 'bg-brand-soft text-brand'
                  : 'border border-border bg-subtle text-ink-muted'
              }`}
            >
              {pinEnabled ? '已启用' : '默认关闭'}
            </span>
          </div>

          {pinEnabled ? (
            <Button type="button" variant="secondary" size="sm" onClick={() => void handleLockNow()}>
              <Lock className="h-3.5 w-3.5" aria-hidden="true" />
              <span>立即锁屏 (Ctrl/Cmd+Shift+L)</span>
            </Button>
          ) : null}
        </div>

        <p className="mb-3 text-[11px] leading-relaxed text-ink-secondary">
          PIN 经 16 字节随机盐 + PBKDF2-HMAC-SHA256（100,000 轮）派生并存入系统密钥环，断网离线亦可瞬时解锁；连续输错 5 次将自动清空本机登录令牌并退回登录页（完整保留本地离线隔离库）。
        </p>

        {errorMessage ? (
          <div
            role="alert"
            className="mb-3 rounded-[var(--solid-desktop-radius-md)] border border-danger/40 bg-danger-soft px-3 py-2 text-xs text-danger"
          >
            {errorMessage}
          </div>
        ) : null}

        <form onSubmit={(e) => void handleConfigurePin(e)} className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {pinEnabled ? (
            <div className="flex flex-col gap-1">
              <label htmlFor="pin-current" className="text-[11px] font-medium text-ink-secondary">
                当前 6 位 PIN
              </label>
              <input
                id="pin-current"
                name="currentPin"
                type="password"
                inputMode="numeric"
                maxLength={6}
                required
                disabled={pinUnavailable}
                value={currentPin}
                onChange={(e) => setCurrentPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 font-mono text-xs text-ink outline-none focus:border-brand disabled:opacity-50"
              />
            </div>
          ) : null}

          <div className="flex flex-col gap-1">
            <label htmlFor="pin-new" className="text-[11px] font-medium text-ink-secondary">
              {pinEnabled ? '新 6 位数字 PIN' : '设置 6 位数字 PIN'}
            </label>
            <input
              id="pin-new"
              name="newPin"
              type="password"
              inputMode="numeric"
              maxLength={6}
              required
              disabled={pinUnavailable}
              value={newPin}
              onChange={(e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
              className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 font-mono text-xs text-ink outline-none focus:border-brand disabled:opacity-50"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="pin-confirm" className="text-[11px] font-medium text-ink-secondary">
              确认 6 位数字 PIN
            </label>
            <input
              id="pin-confirm"
              name="confirmPin"
              type="password"
              inputMode="numeric"
              maxLength={6}
              required
              disabled={pinUnavailable}
              value={confirmPin}
              onChange={(e) => setConfirmPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
              className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 font-mono text-xs text-ink outline-none focus:border-brand disabled:opacity-50"
            />
          </div>

          <div className="flex justify-end sm:col-span-3">
            <Button type="submit" variant="primary" size="sm" disabled={busy || pinUnavailable}>
              {pinEnabled ? '修改 6 位 PIN' : '启用 6 位 PIN 锁屏'}
            </Button>
          </div>
        </form>

        {pinEnabled ? (
          <form
            onSubmit={(e) => void handleDisablePin(e)}
            className="mt-4 flex flex-wrap items-end justify-between gap-3 border-t border-border-muted pt-3"
          >
            <div className="flex flex-col gap-1">
              <label htmlFor="pin-disable-verify" className="text-[11px] font-medium text-ink-secondary">
                核验当前 PIN 以关闭锁屏
              </label>
              <input
                id="pin-disable-verify"
                name="disableCurrentPin"
                type="password"
                inputMode="numeric"
                maxLength={6}
                required
                placeholder="输入当前 6 位 PIN"
                value={disableCurrentPin}
                onChange={(e) => setDisableCurrentPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                className="h-8 w-44 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 font-mono text-xs text-ink outline-none focus:border-brand"
              />
            </div>
            <Button type="submit" variant="danger" size="sm" disabled={busy}>
              关闭 PIN 锁屏
            </Button>
          </form>
        ) : null}
      </section>

      <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
        <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-ink">
          <Clock className="h-4 w-4 text-brand" aria-hidden="true" />
          <span>闲置自动锁屏阈值</span>
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="闲置自动锁屏阈值">
          {IDLE_OPTIONS.map((opt) => {
            const active = idleLockMinutes === opt.value;
            return (
              <Button
                key={opt.value}
                type="button"
                variant={active ? 'primary' : 'secondary'}
                size="sm"
                aria-pressed={active}
                disabled={pinUnavailable}
                onClick={() => void handleIdleChange(opt.value)}
              >
                {opt.label}
              </Button>
            );
          })}
        </div>
      </section>
    </div>
  );
}
