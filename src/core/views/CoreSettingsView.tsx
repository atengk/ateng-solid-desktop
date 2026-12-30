import { Archive, Keyboard, Puzzle, ShieldCheck, Sliders, UserRound } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import type { ExtensionSettingsSectionSlot } from '@/app/extension-wiring';
import { translate } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';
import { AccountDeviceSettingsPanel } from './settings/AccountDeviceSettingsPanel';
import { DiagnosticsAboutPanel } from './settings/DiagnosticsAboutPanel';
import { GeneralSettingsPanel } from './settings/GeneralSettingsPanel';
import { SecurityLockSettingsPanel } from './settings/SecurityLockSettingsPanel';
import { ShortcutsSettingsPanel } from './settings/ShortcutsSettingsPanel';

/**
 * 纯内核常驻「系统设置」左侧分栏 + 右侧详情主视图。
 * 内置「常规与外观」「账号与设备」「安全与锁屏」「诊断与关于」4 组核心分栏，
 * 并动态挂载 `extension-wiring` 激活的扩展设置分组槽位。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface CoreSettingsViewProps {
  settingsSections: readonly ExtensionSettingsSectionSlot[];
  accountSettingsSections?: readonly ExtensionSettingsSectionSlot[];
}

type CoreTabId = 'general' | 'account' | 'security' | 'shortcuts' | 'diagnostics';

const CORE_TABS: ReadonlyArray<{
  id: CoreTabId;
  label: string;
  icon: typeof Sliders;
}> = [
  { id: 'general', label: '常规与外观', icon: Sliders },
  { id: 'account', label: '账号与设备', icon: UserRound },
  { id: 'security', label: '安全与锁屏', icon: ShieldCheck },
  { id: 'shortcuts', label: '全局快捷键', icon: Keyboard },
  { id: 'diagnostics', label: '诊断与关于', icon: Archive },
];

export function CoreSettingsView({
  settingsSections,
  accountSettingsSections = [],
}: CoreSettingsViewProps) {
  const effectiveLocale = useShellStore((s) => s.effectiveLocale);
  const [searchParams, setSearchParams] = useSearchParams();
  const initialTab = searchParams.get('tab') || 'general';
  const [selectedTab, setSelectedTab] = useState<string>(initialTab);

  const activeTab = searchParams.get('tab') || selectedTab;
  const activeExtSection = settingsSections.find((s) => `ext:${s.id}` === activeTab) ?? null;

  const handleSelectTab = (tabId: string) => {
    setSelectedTab(tabId);
    setSearchParams({ tab: tabId }, { replace: true });
  };

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4">
      <header>
        <h1 className="text-lg font-semibold tracking-tight text-ink">
          {translate(effectiveLocale, 'settings.title')}
        </h1>
        <p className="mt-1 text-xs text-ink-secondary">
          {translate(effectiveLocale, 'settings.subtitle')}
        </p>
      </header>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-12">
        <aside
          aria-label="设置分栏导航"
          className="flex flex-row gap-1 overflow-x-auto md:col-span-3 md:flex-col"
        >
          {CORE_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-testid={`settings-tab-${tab.id}`}
                aria-current={active ? 'page' : undefined}
                onClick={() => handleSelectTab(tab.id)}
                className={`flex shrink-0 cursor-pointer items-center gap-2 rounded-[var(--solid-desktop-radius-md)] px-3 py-2 text-left text-xs font-medium transition-colors ${
                  active
                    ? 'bg-brand-soft text-brand'
                    : 'text-ink-secondary hover:bg-subtle hover:text-ink'
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{tab.label}</span>
              </button>
            );
          })}

          {settingsSections.map((section) => {
            const tabKey = `ext:${section.id}`;
            const active = activeTab === tabKey;
            return (
              <button
                key={section.id}
                type="button"
                data-testid={`settings-tab-ext-${section.id}`}
                aria-current={active ? 'page' : undefined}
                onClick={() => handleSelectTab(tabKey)}
                className={`flex shrink-0 cursor-pointer items-center gap-2 rounded-[var(--solid-desktop-radius-md)] px-3 py-2 text-left text-xs font-medium transition-colors ${
                  active
                    ? 'bg-brand-soft text-brand'
                    : 'text-ink-secondary hover:bg-subtle hover:text-ink'
                }`}
              >
                <Puzzle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{section.title}</span>
              </button>
            );
          })}
        </aside>

        <div className="min-w-0 md:col-span-9">
          {activeTab === 'account' ? (
            <AccountDeviceSettingsPanel accountExtensions={accountSettingsSections} />
          ) : activeTab === 'security' ? (
            <SecurityLockSettingsPanel />
          ) : activeTab === 'shortcuts' ? (
            <ShortcutsSettingsPanel />
          ) : activeTab === 'diagnostics' ? (
            <DiagnosticsAboutPanel />
          ) : activeExtSection ? (
            <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
              <h2 className="mb-3 text-xs font-semibold text-ink">{activeExtSection.title}</h2>
              <activeExtSection.component />
            </section>
          ) : (
            <GeneralSettingsPanel />
          )}
        </div>
      </div>
    </div>
  );
}
