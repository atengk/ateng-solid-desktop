import { Lock, ShieldAlert, Unlock } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { normalizeDesktopApiError } from '@/bridge';
import { SolidBrandMark } from '@/core/components/SolidBrandMark';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';

/**
 * 全窗遮蔽式 6 位本机离线快捷 PIN 锁屏覆层。
 * 断网离线状态下全程由 Rust PBKDF2-HMAC-SHA256 恒定时间校验解锁；
 * 连续输错 5 次自动清空本机令牌与 PIN 退回登录页并完整保留本地离线隔离库，
 * 同时提供「忘记 PIN？重新登录并重置」安全逃生入口。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export function PinLockOverlay() {
  const currentUser = useShellStore((s) => s.currentUser);
  const unlockPin = useShellStore((s) => s.unlockPin);
  const forgotPin = useShellStore((s) => s.forgotPin);

  const [pin, setPin] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [attemptsRemaining, setAttemptsRemaining] = useState<number | null>(null);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const cleaned = pin.trim();
    if (!/^\d{6}$/.test(cleaned)) {
      setErrorMessage('请输入 6 位纯数字解锁 PIN');
      return;
    }
    setErrorMessage(null);
    setSubmitting(true);
    try {
      const outcome = await unlockPin(cleaned);
      setPin('');
      if (outcome.unlocked) {
        setAttemptsRemaining(null);
        toast.success('已解锁桌面工作台');
        return;
      }
      if (outcome.wipedSession) {
        toast.warning('连续输错 5 次 PIN，已清空本机登录令牌并退回登录页（离线隔离库已保留）');
        return;
      }
      setAttemptsRemaining(outcome.attemptsRemaining);
      setErrorMessage(
        `PIN 不正确，剩余 ${outcome.attemptsRemaining} 次尝试机会（连错 5 次将退回登录页）`,
      );
    } catch (err) {
      setErrorMessage(normalizeDesktopApiError(err).msg);
    } finally {
      setSubmitting(false);
    }
  };

  const handleForgotPin = async () => {
    setSubmitting(true);
    try {
      await forgotPin();
      toast.info('已清理本机令牌与 PIN 锁，请重新登录后按需重新设置（离线隔离库已保留）');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="工作台已锁定"
      data-testid="pin-lock-overlay"
      className="fixed inset-0 z-50 flex items-center justify-center bg-canvas/95 p-6 backdrop-blur-md"
    >
      <section className="w-full max-w-sm rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-6 text-center shadow-lg">
        <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-brand-soft text-brand">
          <Lock className="h-5 w-5" aria-hidden="true" />
        </div>

        <div className="flex items-center justify-center gap-2">
          <SolidBrandMark size={18} />
          <h1 className="text-base font-semibold text-ink">工作台已锁定</h1>
        </div>
        <p className="mt-1 text-xs text-ink-secondary">
          {currentUser ? `${currentUser.nickname || currentUser.username} · ` : ''}
          请输入 6 位本机快捷 PIN 离线解锁（锁屏期间已自动暂停剪贴板采集）
        </p>

        <form onSubmit={(e) => void handleSubmit(e)} className="mt-4 flex flex-col gap-3 text-left">
          <div className="flex flex-col gap-1">
            <label htmlFor="pin-unlock-input" className="text-xs font-medium text-ink-secondary">
              6 位解锁 PIN
            </label>
            <input
              id="pin-unlock-input"
              name="pinUnlock"
              type="password"
              inputMode="numeric"
              pattern="\d{6}"
              maxLength={6}
              required
              autoFocus
              autoComplete="off"
              placeholder="输入 6 位数字 PIN"
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
              className="h-10 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 text-center font-mono text-base tracking-[0.5em] text-ink outline-none focus:border-brand"
            />
          </div>

          {errorMessage ? (
            <div
              role="alert"
              data-testid="pin-unlock-error"
              className="flex items-start gap-2 rounded-[var(--solid-desktop-radius-md)] border border-danger/40 bg-danger-soft px-3 py-2 text-xs text-danger"
            >
              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{errorMessage}</span>
            </div>
          ) : null}

          {attemptsRemaining !== null && attemptsRemaining > 0 ? (
            <p className="text-center text-[11px] text-ink-muted tabular-nums">
              剩余尝试次数：{attemptsRemaining} / 5
            </p>
          ) : null}

          <Button
            type="submit"
            variant="primary"
            size="md"
            disabled={submitting || pin.length !== 6}
            className="h-9 w-full"
          >
            <Unlock className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{submitting ? '正在离线校验…' : '解锁工作台'}</span>
          </Button>
        </form>

        <div className="mt-4 border-t border-border-muted pt-3">
          <button
            type="button"
            data-testid="pin-forgot-reset-btn"
            disabled={submitting}
            onClick={() => void handleForgotPin()}
            className="cursor-pointer text-xs font-medium text-ink-secondary underline-offset-4 hover:text-brand hover:underline"
          >
            忘记 PIN？重新登录并重置
          </button>
        </div>
      </section>
    </div>
  );
}
