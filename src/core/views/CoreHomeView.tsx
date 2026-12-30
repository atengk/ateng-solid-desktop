import { ExternalLink, Layers, Monitor, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import type { ExtensionFocusCardSlot } from '@/app/extension-wiring';
import { openSafeExternalUrl } from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { translate } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';

/**
 * 纯内核常驻「今日聚焦」首页视图。
 * 展示宿主运行基线、纯内核收敛态说明、浏览器 28003 预览降级提示与配套 Web 后台安全直达入口，
 * 并在底部动态渲染受双重门控激活的扩展聚焦卡片槽位。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface CoreHomeViewProps {
  focusCards: readonly ExtensionFocusCardSlot[];
  activeExtensionIds: readonly string[];
}

export function CoreHomeView({ focusCards, activeExtensionIds }: CoreHomeViewProps) {
  const runtimeMode = useShellStore((s) => s.runtimeMode);
  const platform = useShellStore((s) => s.platform);
  const appVersion = useShellStore((s) => s.appVersion);
  const urlScheme = useShellStore((s) => s.urlScheme);
  const effectiveLocale = useShellStore((s) => s.effectiveLocale);
  const profiles = useShellStore((s) => s.profiles);
  const activeProfileId = useShellStore((s) => s.activeProfileId);

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;
  const t = (key: Parameters<typeof translate>[1]) => translate(effectiveLocale, key);

  const handleOpenWebAdmin = async () => {
    const targetUrl = (activeProfile?.webAdminUrl || BRAND_CONFIG.defaultWebAdminUrl || '').trim();
    if (!targetUrl) {
      toast.info(t('home.openWebAdminNoUrl'));
      return;
    }
    try {
      await openSafeExternalUrl(targetUrl);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(message);
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-ink">{t('home.title')}</h1>
          <p className="mt-1 text-xs text-ink-secondary">{t('home.subtitle')}</p>
        </div>
        <Button variant="secondary" size="sm" onClick={() => void handleOpenWebAdmin()}>
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t('home.openWebAdmin')}</span>
        </Button>
      </header>

      {runtimeMode === 'browser' ? (
        <section
          role="status"
          className="rounded-[var(--solid-desktop-radius-lg)] border border-warning/30 bg-warning-soft px-3.5 py-2.5 text-xs text-ink"
        >
          {t('home.browserFallbackNotice')}
        </section>
      ) : null}

      {activeExtensionIds.length === 0 ? (
        <section className="flex items-start gap-2.5 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface px-4 py-3 shadow-xs">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-brand" aria-hidden="true" />
          <p className="text-xs leading-relaxed text-ink-regular">{t('home.pureKernelHint')}</p>
        </section>
      ) : null}

      <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
        <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-ink">
          <Monitor className="h-4 w-4 text-brand" aria-hidden="true" />
          <span>{t('home.runtimeCardTitle')}</span>
        </div>

        <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-3 py-2.5">
            <dt className="text-[11px] text-ink-muted">{t('home.runtimeModeLabel')}</dt>
            <dd className="mt-1 text-xs font-medium text-ink">
              {runtimeMode === 'tauri'
                ? t('titlebar.tauriNative')
                : t('titlebar.browserPreview')}
            </dd>
          </div>

          <div className="rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-3 py-2.5">
            <dt className="text-[11px] text-ink-muted">{t('home.platformLabel')}</dt>
            <dd className="mt-1 font-mono text-xs font-medium text-ink">{platform}</dd>
          </div>

          <div className="rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-3 py-2.5">
            <dt className="text-[11px] text-ink-muted">{t('home.schemeLabel')}</dt>
            <dd className="mt-1 font-mono text-xs font-medium text-ink">{urlScheme}://</dd>
          </div>

          <div className="rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-3 py-2.5">
            <dt className="text-[11px] text-ink-muted">{t('home.extensionsLabel')}</dt>
            <dd className="mt-1 flex items-center gap-1.5 text-xs font-medium text-ink">
              <Layers className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
              <span>
                {activeExtensionIds.length} / 7 · v{appVersion}
              </span>
            </dd>
          </div>
        </dl>
      </section>

      {focusCards.length > 0 ? (
        <section className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {focusCards.map((slot) => {
            const CardComponent = slot.component;
            return <CardComponent key={slot.id} />;
          })}
        </section>
      ) : null}
    </div>
  );
}
