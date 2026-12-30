import { Archive, CheckCircle2, Info, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import {
  exportDiagnosticsZip,
  normalizeDesktopApiError,
  type DiagnosticsExportResult,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';

/**
 * 设置中心「诊断与关于」分栏：
 * 展示应用版本、操作系统/CPU 架构、四域标识与密钥环运行模式，
 * 并提供一键导出脱敏诊断排障包（`.zip`）入口。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export function DiagnosticsAboutPanel() {
  const appVersion = useShellStore((s) => s.appVersion);
  const platform = useShellStore((s) => s.platform);
  const arch = useShellStore((s) => s.arch);
  const urlScheme = useShellStore((s) => s.urlScheme);
  const keyringMode = useShellStore((s) => s.keyringMode);
  const runtimeMode = useShellStore((s) => s.runtimeMode);

  const [exporting, setExporting] = useState(false);
  const [lastExport, setLastExport] = useState<DiagnosticsExportResult | null>(null);

  const handleExportDiagnostics = async () => {
    setExporting(true);
    try {
      const result = await exportDiagnosticsZip();
      if (result) {
        setLastExport(result);
        toast.success(`已导出脱敏诊断包（含 ${result.includedLogFiles} 份日志文件）`);
      }
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-ink">
            <Archive className="h-4 w-4 text-brand" aria-hidden="true" />
            <span>一键导出脱敏诊断排障包 (.zip)</span>
          </div>
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={exporting || runtimeMode === 'browser'}
            onClick={() => void handleExportDiagnostics()}
          >
            <Archive className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{exporting ? '正在打包脱敏…' : '一键导出脱敏诊断包'}</span>
          </Button>
        </div>

        <p className="text-[11px] leading-relaxed text-ink-secondary">
          自动汇总最近滚动日志与当前环境/扩展摘要，经 Rust 强正则脱敏管道剥离{' '}
          <code>satoken-admin</code>、<code>Bearer</code>、<code>Cookie</code>、密码、提取码、MFA 密钥与签名后另存为标准 ZIP。
        </p>

        {lastExport ? (
          <div
            data-testid="diagnostics-export-result"
            className="mt-3 flex items-center gap-2 rounded-[var(--solid-desktop-radius-md)] border border-success/30 bg-subtle px-3 py-2 text-xs text-ink"
          >
            <CheckCircle2 className="h-4 w-4 shrink-0 text-success" aria-hidden="true" />
            <span className="truncate">
              已导出：{lastExport.filePath}（日志 {lastExport.includedLogFiles} 份，
              {lastExport.archiveBytes} B）
            </span>
          </div>
        ) : null}
      </section>

      <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
        <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-ink">
          <Info className="h-4 w-4 text-brand" aria-hidden="true" />
          <span>版本、运行平台与工程四域标识</span>
        </div>

        <dl className="grid grid-cols-1 gap-2.5 text-xs sm:grid-cols-2">
          <div className="flex items-center justify-between rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2">
            <dt className="text-ink-muted">应用版本</dt>
            <dd className="font-mono font-medium text-ink">v{appVersion}</dd>
          </div>
          <div className="flex items-center justify-between rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2">
            <dt className="text-ink-muted">平台 / 架构</dt>
            <dd className="font-mono font-medium text-ink">
              {platform} / {arch}
            </dd>
          </div>
          <div className="flex items-center justify-between rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2">
            <dt className="text-ink-muted">Bundle Identifier</dt>
            <dd className="font-mono font-medium text-ink">{BRAND_CONFIG.identifier}</dd>
          </div>
          <div className="flex items-center justify-between rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2">
            <dt className="text-ink-muted">Deep Link Scheme</dt>
            <dd className="font-mono font-medium text-ink">{urlScheme}://</dd>
          </div>
          <div className="flex items-center justify-between rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2">
            <dt className="text-ink-muted">Storage Prefix</dt>
            <dd className="font-mono font-medium text-ink">{BRAND_CONFIG.storagePrefix}</dd>
          </div>
          <div className="flex items-center justify-between rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2">
            <dt className="text-ink-muted">Keyring 模式</dt>
            <dd className="inline-flex items-center gap-1 font-mono font-medium text-ink">
              <ShieldCheck className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
              <span>{keyringMode}</span>
            </dd>
          </div>
        </dl>
      </section>
    </div>
  );
}
