import { Globe, Monitor, Moon, Power, Server, Sun, XCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  normalizeDesktopApiError,
  queryAutostartEnabled,
  toggleAutostartEnabled,
  type CloseBehavior,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { translate, type LocaleMode } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';
import type { ThemeMode } from '@/core/theme/theme';
import { Button } from '@/core/ui/Button';

/**
 * 设置中心「常规与外观」分栏：
 * 提供三态 Cobalt 主题、三态静态双语、开机自启（`tauri-plugin-autostart`）、
 * 主窗关闭行为（Win/macOS 默认最小化至托盘，Linux 默认直接退出）及环境切换入口。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export function GeneralSettingsPanel() {
  const themeMode = useShellStore((s) => s.themeMode);
  const systemPrefersDark = useShellStore((s) => s.systemPrefersDark);
  const localeMode = useShellStore((s) => s.localeMode);
  const effectiveLocale = useShellStore((s) => s.effectiveLocale);
  const closeBehavior = useShellStore((s) => s.closeBehavior);
  const platform = useShellStore((s) => s.platform);
  const runtimeMode = useShellStore((s) => s.runtimeMode);
  const profiles = useShellStore((s) => s.profiles);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const updateThemeMode = useShellStore((s) => s.updateThemeMode);
  const updateLocaleMode = useShellStore((s) => s.updateLocaleMode);
  const updateCloseBehavior = useShellStore((s) => s.updateCloseBehavior);
  const setProfileModalOpen = useShellStore((s) => s.setProfileModalOpen);

  const [autostartEnabled, setAutostartEnabled] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(false);

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;
  const t = (key: Parameters<typeof translate>[1]) => translate(effectiveLocale, key);

  useEffect(() => {
    let cancelled = false;
    void queryAutostartEnabled().then((enabled) => {
      if (!cancelled) {
        setAutostartEnabled(enabled);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleToggleAutostart = async () => {
    setAutostartBusy(true);
    try {
      const next = await toggleAutostartEnabled(!autostartEnabled);
      setAutostartEnabled(next);
      toast.success(next ? '已开启系统开机自启' : '已关闭系统开机自启');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setAutostartBusy(false);
    }
  };

  const handleCloseBehavior = async (next: CloseBehavior) => {
    try {
      await updateCloseBehavior(next);
      toast.success(
        next === 'minimize_to_tray'
          ? '已设为点击关闭最小化至系统托盘'
          : '已设为点击关闭直接退出应用',
      );
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const systemThemeLabel = systemPrefersDark
    ? t('settings.themeSystemDark')
    : t('settings.themeSystemLight');

  const themeOptions: ReadonlyArray<{ value: ThemeMode; label: string; icon: typeof Monitor }> = [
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
    <div className="flex flex-col gap-4">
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
          <Power className="h-4 w-4 text-brand" aria-hidden="true" />
          <span>启动与窗口关闭策略</span>
        </div>

        <div className="flex flex-col gap-3 text-xs">
          <div className="flex items-center justify-between gap-3 rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2.5">
            <div>
              <div className="font-medium text-ink">开机自动启动</div>
              <div className="mt-0.5 text-[11px] text-ink-muted">
                登录操作系统后自动启动 {BRAND_CONFIG.appTitle}
                {runtimeMode === 'browser' ? '（仅在 Tauri 桌面应用中可用）' : ''}
              </div>
            </div>
            <Button
              type="button"
              variant={autostartEnabled ? 'primary' : 'secondary'}
              size="sm"
              aria-pressed={autostartEnabled}
              disabled={autostartBusy || runtimeMode === 'browser'}
              onClick={() => void handleToggleAutostart()}
            >
              {autostartEnabled ? '已开启' : '未开启'}
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2.5">
            <div>
              <div className="flex items-center gap-1.5 font-medium text-ink">
                <XCircle className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
                <span>点击主窗关闭按钮时</span>
              </div>
              <div className="mt-0.5 text-[11px] text-ink-muted">
                {platform === 'linux'
                  ? 'Linux 端默认直接退出以防无托盘孤儿进程，可按桌面环境自行调整。'
                  : 'Windows 与 macOS 默认收起至系统托盘保持低功耗常驻。'}
              </div>
            </div>
            <div className="flex gap-1.5" role="group" aria-label="主窗关闭行为">
              <Button
                type="button"
                variant={closeBehavior === 'minimize_to_tray' ? 'primary' : 'secondary'}
                size="sm"
                aria-pressed={closeBehavior === 'minimize_to_tray'}
                onClick={() => void handleCloseBehavior('minimize_to_tray')}
              >
                最小化至托盘
              </Button>
              <Button
                type="button"
                variant={closeBehavior === 'quit' ? 'primary' : 'secondary'}
                size="sm"
                aria-pressed={closeBehavior === 'quit'}
                onClick={() => void handleCloseBehavior('quit')}
              >
                直接退出
              </Button>
            </div>
          </div>
        </div>
      </section>

      <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs font-semibold text-ink">
            <Server className="h-4 w-4 text-brand" aria-hidden="true" />
            <span>
              当前连接环境：
              {activeProfile ? `${activeProfile.name} (${activeProfile.apiBaseUrl})` : '未配置'}
            </span>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => setProfileModalOpen(true)}
          >
            {t('titlebar.manageProfiles')}
          </Button>
        </div>
      </section>
    </div>
  );
}
