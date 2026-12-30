import { Printer } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { hasRequiredPermissions } from '@/app/extension-wiring';
import { BRAND_CONFIG } from '@/core/config/brand';
import { useShellStore } from '@/core/state/shell-store';
import { ExtDocumentGovernTab } from './ExtDocumentGovernTab';
import { ExtDocumentRecordsTab } from './ExtDocumentRecordsTab';
import { ExtDocumentRenderTab } from './ExtDocumentRenderTab';

/**
 * `ext-document` 独立主导航工作台视图（`/main/document` · 「文档与打印」）。
 *
 * RBAC 精细子页签门控（零 `403`）：
 * - 「生成记录与打印」：`ext:document:record:query`
 * - 「模板套打」：`ext:document:template:render`
 * - 「快速 PDF 处理」：`ext:document:govern:execute`
 *
 * @author Ateng
 * @since 2026-12-30
 */

type DocTabId = 'records' | 'render' | 'govern';

export function ExtDocumentWorkbenchView() {
  const [searchParams, setSearchParams] = useSearchParams();
  const userPermissions = useShellStore((s) => s.userPermissions);
  const profiles = useShellStore((s) => s.profiles);
  const activeProfileId = useShellStore((s) => s.activeProfileId);

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;
  const webAdminUrl = (activeProfile?.webAdminUrl || BRAND_CONFIG.defaultWebAdminUrl || '').trim();

  const canQueryRecords = hasRequiredPermissions(userPermissions, ['ext:document:record:query']);
  const canRenderTemplates = hasRequiredPermissions(userPermissions, [
    'ext:document:template:render',
  ]);
  const canGovernPdf = hasRequiredPermissions(userPermissions, ['ext:document:govern:execute']);

  const visibleTabs = useMemo(() => {
    const list: Array<{ id: DocTabId; label: string }> = [];
    if (canQueryRecords) list.push({ id: 'records', label: '生成记录与打印' });
    if (canRenderTemplates) list.push({ id: 'render', label: '模板套打' });
    if (canGovernPdf) list.push({ id: 'govern', label: '快速 PDF 处理' });
    return list;
  }, [canQueryRecords, canRenderTemplates, canGovernPdf]);

  const requestedTab = searchParams.get('tab') as DocTabId | null;
  const activeTab: DocTabId | null =
    visibleTabs.find((t) => t.id === requestedTab)?.id ?? visibleTabs[0]?.id ?? null;

  const queryRecordId = searchParams.get('recordId');
  const [governSourceRecordId, setGovernSourceRecordId] = useState<string | null>(null);

  const switchTab = (nextTab: DocTabId, recordId?: string | null) => {
    const nextParams: Record<string, string> = { tab: nextTab };
    if (recordId) {
      nextParams.recordId = recordId;
    }
    setSearchParams(nextParams, { replace: true });
  };

  if (!activeTab) {
    return (
      <div
        data-testid="ext-doc-no-permission"
        className="flex h-full items-center justify-center p-6 text-xs text-ink-secondary"
      >
        当前账号未授权文档与打印相关权限
      </div>
    );
  }

  return (
    <section
      data-testid="ext-document-workbench"
      className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-5"
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-[var(--solid-desktop-radius-md)] bg-brand-soft text-brand">
            <Printer className="h-4.5 w-4.5" aria-hidden="true" />
          </div>
          <div>
            <h1 className="text-base font-semibold text-ink">文档与打印</h1>
            <p className="text-xs text-ink-secondary">
              单条模板套打、零凭据高清分页预览、轻量水印盖章与零外挂本机原生直打
            </p>
          </div>
        </div>

        <div
          role="tablist"
          aria-label="文档与打印功能页签"
          className="inline-flex rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas p-0.5"
        >
          {visibleTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              data-testid={`ext-doc-tab-${tab.id}`}
              onClick={() => switchTab(tab.id)}
              className={`cursor-pointer rounded px-3 py-1 text-xs font-medium transition-colors ${
                activeTab === tab.id
                  ? 'bg-brand text-brand-ink'
                  : 'text-ink-secondary hover:text-ink'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </header>

      {activeTab === 'records' && canQueryRecords ? (
        <ExtDocumentRecordsTab
          initialRecordId={queryRecordId}
          canGovern={canGovernPdf}
          onJumpToGovernRecord={(recId) => {
            setGovernSourceRecordId(recId);
            switchTab('govern');
          }}
        />
      ) : null}

      {activeTab === 'render' && canRenderTemplates ? (
        <ExtDocumentRenderTab
          webAdminUrl={webAdminUrl}
          canQueryRecords={canQueryRecords}
          onRenderedRecord={(result) => {
            if (canQueryRecords) {
              switchTab('records', result.recordId);
            }
          }}
        />
      ) : null}

      {activeTab === 'govern' && canGovernPdf ? (
        <ExtDocumentGovernTab
          webAdminUrl={webAdminUrl}
          initialSourceRecordId={governSourceRecordId}
          canQueryRecords={canQueryRecords}
          onGovernedRecord={(result) => {
            if (canQueryRecords) {
              switchTab('records', result.recordId);
            }
          }}
        />
      ) : null}
    </section>
  );
}
