import { Globe, Info, Monitor, Moon, Sun } from 'lucide-react';
import type { ExtensionSettingsSectionSlot } from '@/app/extension-wiring';
import { BRAND_CONFIG } from '@/core/config/brand';
import { translate, type LocaleMode } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';
import type { ThemeMode } from '@/core/theme/theme';
import { Button } from '@/core/ui/Button';

/**
 * 纯内核常驻「系统设置」视图。
 * 提供三态主题（跟随系统时动态标示当前浅色/深色）、三态双语（system/zh-CN/en-US）切换、
 * 工程四域标识展示及扩展设置分组槽位渲染。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface CoreSettingsViewProps {
  settingsSections: readonly ExtensionSettingsSectionSlot[];
}

export function CoreSettingsView({ settingsSections }: CoreSettingsViewProps) {
  const themeMode = useShellStore((s) => s.themeMode);
  const systemPrefersDark = useShellStore((s) => s.systemPrefersDark);
  const localeMode = useShellStore((s) => s.localeMode);
  const effectiveLocale = useShellStore((s) => s.effectiveLocale);
  const appVersion = useShellStore((s) => s.appVersion);
  const urlScheme = useShellStore((s) => s.urlScheme);
  const updateThemeMode = useShellStore((s) => s.updateThemeMode);
  const updateLocaleMode = useShellStore((s) => s.updateLocaleMode);

  const t = (key: Parameters<typeof translate>[1]) => translate(effectiveLocale, key);

  const systemThemeLabel = systemPrefersDark
    ? t('settings.themeSystemDark')
    : t('settings.themeSystemLight');

  const themeOptions: ReadonlyArray<{
    value: ThemeMode;
    label: string;
    icon: typeof Monitor;
  }> = [
    { value: 'system', label: systemThemeLabel, icon: Monitor },
    { value: 'light', label: t('settings.themeLight'), icon: Sun },
    { value: 'dark', label: t('settings.themeDark'), icon: Moon },
  ];

  const localeOptions: ReadonlyArray<{ value: LocaleMode; label: string }> = [
    { value: 'system', label: t('settings.localeSystem') },
    { value: 'zh-CN', label: t('settings.localeZh') },
    { value: 'en-US', label: t('settings.localeEn') },
  ];

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
      <header>
        <h1 className="text-lg font-semibold tracking-tight text-ink">{t('settings.title')}</h1>
        <p className="mt-1 text-xs text-ink-secondary">{t('settings.subtitle')}</p>
      </header>

      <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
        <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-ink">
          <Sun className="h-4 w-4 text-brand" aria-hidden="true" />
          <span>{t('settings.themeSection')}</span>
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label={t('settings.themeSection')}>
          {themeOptions.map((option) => {
            const Icon = option.icon;
            const active = themeMode === option.value;
            return (
              <Button
                key={option.value}
                variant={active ? 'primary' : 'secondary'}
                size="sm"
                aria-pressed={active}
                onClick={() => void updateThemeMode(option.value)}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{option.label}</span>
              </Button>
            );
          })}
        </div>
      </section>

      <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
        <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-ink">
          <Globe className="h-4 w-4 text-brand" aria-hidden="true" />
          <span>{t('settings.localeSection')}</span>
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label={t('settings.localeSection')}>
          {localeOptions.map((option) => {
            const active = localeMode === option.value;
            return (
              <Button
                key={option.value}
                variant={active ? 'primary' : 'secondary'}
                size="sm"
                aria-pressed={active}
                onClick={() => void updateLocaleMode(option.value)}
              >
                <span>{option.label}</span>
              </Button>
            );
          })}
        </div>
      </section>

      <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
        <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-ink">
          <Info className="h-4 w-4 text-brand" aria-hidden="true" />
          <span>{t('settings.versionSection')}</span>
        </div>
        <dl className="grid grid-cols-1 gap-2.5 text-xs sm:grid-cols-2">
          <div className="flex items-center justify-between rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2">
            <dt className="text-ink-muted">Version</dt>
            <dd className="font-mono font-medium text-ink">v{appVersion}</dd>
          </div>
          <div className="flex items-center justify-between rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2">
            <dt className="text-ink-muted">Identifier</dt>
            <dd className="font-mono font-medium text-ink">{BRAND_CONFIG.identifier}</dd>
          </div>
          <div className="flex items-center justify-between rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2">
            <dt className="text-ink-muted">Storage Prefix</dt>
            <dd className="font-mono font-medium text-ink">{BRAND_CONFIG.storagePrefix}</dd>
          </div>
          <div className="flex items-center justify-between rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2">
            <dt className="text-ink-muted">Deep Link</dt>
            <dd className="font-mono font-medium text-ink">{urlScheme}://</dd>
          </div>
        </dl>
      </section>

      {settingsSections.map((section) => {
        const SectionComp = section.component;
        return (
          <section
            key={section.id}
            className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs"
          >
            <h2 className="mb-3 text-xs font-semibold text-ink">{section.title}</h2>
            <SectionComp />
          </section>
        );
      })}
    </div>
  );
}
