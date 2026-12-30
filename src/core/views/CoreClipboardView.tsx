import { ClipboardList, Lock } from 'lucide-react';
import { translate } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';

/**
 * 纯内核常驻「本地剪贴板历史」视图基座。
 * 恪守纯本地零上云不变量（严禁自动同步至云端），作为剪贴板后台监控与中文 FTS5 检索的常驻承载页。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export function CoreClipboardView() {
  const effectiveLocale = useShellStore((s) => s.effectiveLocale);
  const t = (key: Parameters<typeof translate>[1]) => translate(effectiveLocale, key);

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
      <header>
        <h1 className="text-lg font-semibold tracking-tight text-ink">{t('clipboard.title')}</h1>
        <p className="mt-1 text-xs text-ink-secondary">{t('clipboard.subtitle')}</p>
      </header>

      <section className="flex flex-col items-center justify-center gap-3 rounded-[var(--solid-desktop-radius-lg)] border border-dashed border-border bg-surface px-6 py-12 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-full bg-brand-soft text-brand">
          <ClipboardList className="h-5 w-5" aria-hidden="true" />
        </div>
        <p className="max-w-md text-xs leading-relaxed text-ink-secondary">
          {t('clipboard.emptyHint')}
        </p>
        <div className="inline-flex items-center gap-1.5 rounded-full border border-border-muted bg-subtle px-3 py-1 text-[11px] text-ink-muted">
          <Lock className="h-3 w-3 text-success" aria-hidden="true" />
          <span>Local-Only · Zero-Cloud</span>
        </div>
      </section>
    </div>
  );
}
