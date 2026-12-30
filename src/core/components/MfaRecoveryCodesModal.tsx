import { Copy, Download, ShieldCheck } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  clipboardWriteSensitive,
  normalizeDesktopApiError,
  saveRecoveryCodesTxt,
} from '@/bridge';
import { translate } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';

/**
 * MFA 强制首绑完成一次性 8 组紧急恢复码强制留存弹窗（不可按 Esc 误跳过）。
 * 一键复制强制调用 `clipboardWriteSensitive`（向 Rust 登记一次性哈希豁免，绝不落入剪贴板历史），
 * 并提供系统原生保存弹窗导出 `.txt` 文件。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface MfaRecoveryCodesModalProps {
  codes: readonly string[];
  onConfirmed: () => void;
}

export function MfaRecoveryCodesModal({ codes, onConfirmed }: MfaRecoveryCodesModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const locale = useShellStore((s) => s.effectiveLocale);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);

  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const open = codes.length > 0;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  if (!open) {
    return null;
  }

  const handleSafeCopy = async () => {
    setBusy(true);
    try {
      await clipboardWriteSensitive(codes.join('\n'));
      toast.success('已安全复制到系统剪贴板（已豁免本地剪贴板历史记录）');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveTxt = async () => {
    setBusy(true);
    try {
      const saved = await saveRecoveryCodesTxt(codes);
      if (saved) {
        toast.success('已将 8 组紧急恢复码另存为纯文本文件');
      }
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      data-testid="mfa-recovery-modal"
      {...({ closedby: 'none' } as Record<string, string>)}
      onCancel={(event) => event.preventDefault()}
      className="w-[min(520px,calc(100vw-32px))] p-5"
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-start gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-brand-soft text-brand">
            <ShieldCheck className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <h1 id={titleId} className="text-sm font-semibold text-ink">
              {t('mfa.recoveryTitle')}
            </h1>
            <p className="mt-1 text-xs leading-relaxed text-ink-secondary">
              {t('mfa.recoveryDesc')}
            </p>
          </div>
        </div>

        <ol
          data-testid="mfa-recovery-list"
          className="grid grid-cols-2 gap-2 rounded-[var(--solid-desktop-radius-md)] border border-border bg-subtle p-3 font-mono text-xs text-ink"
        >
          {codes.map((code, index) => (
            <li
              key={code}
              className="flex items-center justify-between rounded bg-surface px-2.5 py-1.5 border border-border-muted"
            >
              <span className="text-[10px] text-ink-muted">
                {String(index + 1).padStart(2, '0')}
              </span>
              <span className="font-semibold tracking-wider">{code}</span>
            </li>
          ))}
        </ol>

        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void handleSaveTxt()}
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('mfa.recoverySaveTxt')}</span>
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void handleSafeCopy()}
          >
            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('mfa.recoveryCopySafe')}</span>
          </Button>
        </div>

        <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-regular">
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(e) => setAcknowledged(e.target.checked)}
          />
          <span>{t('mfa.recoveryConfirmCheck')}</span>
        </label>

        <div className="flex justify-end">
          <Button
            type="button"
            variant="primary"
            size="md"
            disabled={!acknowledged}
            onClick={onConfirmed}
          >
            {t('mfa.recoveryProceed')}
          </Button>
        </div>
      </div>
    </dialog>
  );
}
