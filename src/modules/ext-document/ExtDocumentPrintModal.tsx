import { AlertTriangle, ExternalLink, Printer, RefreshCw, ShieldAlert, X } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import {
  DOC_RESULT_CODE_ARTIFACT_CLEANED,
  DOC_RESULT_CODE_PRINT_LIMIT_EXCEEDED,
  executeNativeDocumentPrint,
  isTauriRuntime,
  listNativePrinters,
  normalizeDesktopApiError,
  openDocumentInSystemReader,
  openSafeExternalUrl,
  type DocPaperSize,
  type DocPrintOrientation,
  type DocRecordPageItemVO,
  type NativePrintOutcome,
  type NativePrinterInfo,
} from '@/bridge';

/**
 * 零外挂本机原生 PDF 直打配置与防重确认对话框。
 *
 * 合规时序不变量：
 * 1. 打开时自动带入模板 `printPreset`（`A4`/`A5`/`LETTER`/`THERMAL_80MM`、纵横向、毫米边距与份数）；
 * 2. 若 `record.printCount > 0`，强制展示醒目防重警示并要求用户显式勾选二次确认后才解锁确认按钮；
 * 3. 确认后由 Rust 先调用 `POST /admin/ext/document/records/{id}/print-audit` 原子校验并扣减额度
 *    （遇 `124024` 超限或 `124021` 已清理立即阻断不出纸），通过后再投递操作系统打印队列；
 * 4. 底部明确区隔提供「系统默认 PDF 阅读器打开」辅助入口（不走本机直打队列）。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface ExtDocumentPrintModalProps {
  record: DocRecordPageItemVO;
  onClose: () => void;
  onPrinted: (outcome: NativePrintOutcome) => void;
}

const PAPER_SIZE_OPTIONS: ReadonlyArray<{ value: DocPaperSize; label: string }> = [
  { value: 'A4', label: 'A4 (210 × 297 mm)' },
  { value: 'A5', label: 'A5 (148 × 210 mm)' },
  { value: 'LETTER', label: 'Letter (216 × 279 mm)' },
  { value: 'THERMAL_80MM', label: '80mm 热敏票据纸' },
];

export function ExtDocumentPrintModal({
  record,
  onClose,
  onPrinted,
}: ExtDocumentPrintModalProps) {
  const preset = record.printPreset;
  const tauriMode = isTauriRuntime();

  const [printers, setPrinters] = useState<NativePrinterInfo[]>([]);
  const [loadingPrinters, setLoadingPrinters] = useState(false);
  const [printerName, setPrinterName] = useState('');
  const [paperSize, setPaperSize] = useState<DocPaperSize>(preset?.paperSize || 'A4');
  const [orientation, setOrientation] = useState<DocPrintOrientation>(
    preset?.orientation || 'PORTRAIT',
  );
  const [marginTopMm, setMarginTopMm] = useState(preset?.marginTopMm ?? 10);
  const [marginRightMm, setMarginRightMm] = useState(preset?.marginRightMm ?? 10);
  const [marginBottomMm, setMarginBottomMm] = useState(preset?.marginBottomMm ?? 10);
  const [marginLeftMm, setMarginLeftMm] = useState(preset?.marginLeftMm ?? 10);
  const [copies, setCopies] = useState(preset?.defaultCopies ?? 1);
  const [reprintConfirmed, setReprintConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [openingReader, setOpeningReader] = useState(false);
  const [blockError, setBlockError] = useState<string | null>(null);

  const needsReprintConfirm = record.printCount > 0;
  const maxPrintCount = preset?.maxPrintCount ?? null;
  const projectedTotal = record.printCount + copies;
  const wouldExceedLimit = maxPrintCount !== null && projectedTotal > maxPrintCount;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  useEffect(() => {
    if (!tauriMode) {
      return;
    }
    let cancelled = false;
    void listNativePrinters()
      .then((list) => {
        if (cancelled) return;
        setPrinters(list);
        const preferred = list.find((p) => p.isDefault) ?? list[0];
        if (preferred) {
          setPrinterName(preferred.name);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          toast.error(normalizeDesktopApiError(err).msg);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [tauriMode]);

  const handleRefreshPrinters = async () => {
    if (!tauriMode) return;
    setLoadingPrinters(true);
    try {
      const list = await listNativePrinters();
      setPrinters(list);
      if (!printerName && list.length > 0) {
        setPrinterName((list.find((p) => p.isDefault) ?? list[0]!).name);
      }
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setLoadingPrinters(false);
    }
  };

  const handleOpenSystemReader = async () => {
    setOpeningReader(true);
    try {
      const res = await openDocumentInSystemReader(record.id);
      if (res.browserDownloadUrl) {
        await openSafeExternalUrl(res.browserDownloadUrl);
        toast.info('已在浏览器中打开该文档（辅助打开不走直打队列）');
      } else {
        toast.info('已调用系统默认 PDF 阅读器打开（不走直打队列，不计入直打审计）');
      }
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setOpeningReader(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setBlockError(null);

    if (!tauriMode) {
      setBlockError(
        '纯浏览器 28003 预览模式无法直连操作系统本机打印队列，请在 Tauri 原生客户端中执行零外挂直打。',
      );
      return;
    }
    if (!printerName.trim()) {
      setBlockError('请先选择一台可用的本机打印机');
      return;
    }
    if (needsReprintConfirm && !reprintConfirmed) {
      setBlockError('该单据存在历史打印记录，请先勾选防重二次确认后再发起直打');
      return;
    }

    setSubmitting(true);
    try {
      const outcome = await executeNativeDocumentPrint({
        recordId: record.id,
        printerName: printerName.trim(),
        paperSize,
        orientation,
        marginTopMm,
        marginRightMm,
        marginBottomMm,
        marginLeftMm,
        copies,
        jobTitle: record.artifactFilename || record.recordNo,
      });
      toast.success(
        `已通过本机直打投递至「${outcome.printerName}」（共 ${outcome.copies} 份，累计打印 ${outcome.audit.printCount} 次）`,
      );
      onPrinted(outcome);
      onClose();
    } catch (err) {
      const apiErr = normalizeDesktopApiError(err);
      if (apiErr.code === DOC_RESULT_CODE_PRINT_LIMIT_EXCEEDED) {
        setBlockError(`已拦截不出纸（错误码 124024）：${apiErr.msg}`);
      } else if (apiErr.code === DOC_RESULT_CODE_ARTIFACT_CLEANED) {
        setBlockError(`已拦截不出纸（错误码 124021）：${apiErr.msg}`);
      } else {
        setBlockError(apiErr.msg);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-testid="ext-doc-print-modal-backdrop"
      className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/35 p-4 backdrop-blur-[1px]"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="本机原生直打配置"
        data-testid="ext-doc-print-modal"
        className="w-full max-w-[520px] rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface shadow-2xl"
      >
        <header className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2 text-xs font-semibold text-ink">
            <Printer className="h-4 w-4 text-brand" aria-hidden="true" />
            <span>本机原生直打（零外挂）</span>
          </div>
          <button
            type="button"
            aria-label="关闭本机直打弹窗"
            onClick={onClose}
            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded text-ink-secondary hover:bg-subtle hover:text-ink"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </header>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5 p-4">
          {/* 单据摘要 */}
          <div className="rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 py-2 text-xs">
            <p className="truncate font-semibold text-ink">
              {record.artifactFilename || record.recordNo}
            </p>
            <p className="mt-0.5 text-[11px] text-ink-secondary tabular-nums">
              记录号：{record.recordNo} · 累计已打印 {record.printCount} 次
              {maxPrintCount !== null ? ` / 上限 ${maxPrintCount} 次` : '（不限次）'}
              {record.lastPrintedAt ? ` · 末次打印：${record.lastPrintedAt}` : ''}
            </p>
          </div>

          {/* 防重打印醒目警示与强制二次确认 */}
          {needsReprintConfirm ? (
            <div
              data-testid="ext-doc-reprint-warning"
              className="rounded-[var(--solid-desktop-radius-md)] border border-warning/40 bg-warning-soft/70 p-3 text-xs text-warning"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <div className="space-y-1.5">
                  <p className="font-semibold">
                    防重打印提醒：该归档单据此前已累计打印 {record.printCount} 次
                  </p>
                  <p className="text-[11px] leading-relaxed">
                    {record.lastPrintedAt
                      ? `末次打印时间 ${record.lastPrintedAt}${record.lastPrintedBy ? `（操作人：${record.lastPrintedBy}）` : ''}。`
                      : ''}
                    重复出纸可能引发财务或凭证重复流转风险，确认前将由服务端原子校验打印上限。
                  </p>
                  <label className="mt-1 inline-flex cursor-pointer items-center gap-2 font-medium text-ink">
                    <input
                      type="checkbox"
                      data-testid="ext-doc-reprint-confirm-checkbox"
                      checked={reprintConfirmed}
                      onChange={(e) => setReprintConfirmed(e.target.checked)}
                      className="h-3.5 w-3.5 accent-brand"
                    />
                    <span>我已核对单据编号，确认需要补打 / 重打</span>
                  </label>
                </div>
              </div>
            </div>
          ) : null}

          {!tauriMode ? (
            <div
              data-testid="ext-doc-print-browser-degraded"
              className="rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 py-2 text-[11px] leading-relaxed text-ink-secondary"
            >
              当前处于纯浏览器 28003 预览模式，无法枚举本机物理打印机。您可点击下方「辅助：浏览器/阅读器打开」，或在 Tauri 原生桌面客户端中完成零外挂直打。
            </div>
          ) : null}

          {/* 目标打印机选择 */}
          <div>
            <div className="mb-1 flex items-center justify-between">
              <label htmlFor="ext-doc-printer-select" className="text-xs font-medium text-ink">
                目标本机打印机
              </label>
              {tauriMode ? (
                <button
                  type="button"
                  disabled={loadingPrinters}
                  onClick={() => void handleRefreshPrinters()}
                  className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-brand hover:underline disabled:opacity-50"
                >
                  <RefreshCw
                    className={`h-3 w-3 ${loadingPrinters ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>刷新设备</span>
                </button>
              ) : null}
            </div>
            <select
              id="ext-doc-printer-select"
              data-testid="ext-doc-printer-select"
              value={printerName}
              onChange={(e) => setPrinterName(e.target.value)}
              disabled={!tauriMode}
              className="w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-1.5 text-xs text-ink outline-none focus:border-brand disabled:opacity-50"
            >
              {printers.length === 0 ? (
                <option value="">
                  {tauriMode ? '未检测到本机已安装打印机' : '仅 Tauri 原生客户端可用'}
                </option>
              ) : (
                printers.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name}
                    {p.isDefault ? '（系统默认）' : ''}
                  </option>
                ))
              )}
            </select>
          </div>

          {/* 纸张规格、方向与份数 */}
          <div className="grid grid-cols-3 gap-2.5">
            <div>
              <label htmlFor="ext-doc-paper-select" className="mb-1 block text-xs font-medium text-ink">
                纸张规格
              </label>
              <select
                id="ext-doc-paper-select"
                data-testid="ext-doc-paper-select"
                value={paperSize}
                onChange={(e) => setPaperSize(e.target.value)}
                className="w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2 py-1.5 text-xs text-ink outline-none focus:border-brand"
              >
                {PAPER_SIZE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="ext-doc-orientation-select"
                className="mb-1 block text-xs font-medium text-ink"
              >
                打印方向
              </label>
              <select
                id="ext-doc-orientation-select"
                data-testid="ext-doc-orientation-select"
                value={orientation}
                onChange={(e) => setOrientation(e.target.value)}
                className="w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2 py-1.5 text-xs text-ink outline-none focus:border-brand"
              >
                <option value="PORTRAIT">纵向 (Portrait)</option>
                <option value="LANDSCAPE">横向 (Landscape)</option>
              </select>
            </div>

            <div>
              <label htmlFor="ext-doc-copies-input" className="mb-1 block text-xs font-medium text-ink">
                打印份数 (1~99)
              </label>
              <input
                id="ext-doc-copies-input"
                data-testid="ext-doc-copies-input"
                type="number"
                min={1}
                max={99}
                value={copies}
                onChange={(e) => setCopies(Math.max(1, Math.min(99, Number(e.target.value) || 1)))}
                className="w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-ink outline-none focus:border-brand"
              />
            </div>
          </div>

          {/* 毫米边距（上/右/下/左） */}
          <div className="grid grid-cols-4 gap-2">
            {(
              [
                { label: '上边距(mm)', val: marginTopMm, set: setMarginTopMm },
                { label: '右边距(mm)', val: marginRightMm, set: setMarginRightMm },
                { label: '下边距(mm)', val: marginBottomMm, set: setMarginBottomMm },
                { label: '左边距(mm)', val: marginLeftMm, set: setMarginLeftMm },
              ] as const
            ).map((item) => (
              <div key={item.label}>
                <label className="mb-1 block text-[11px] text-ink-secondary">{item.label}</label>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={item.val}
                  onChange={(e) =>
                    item.set(Math.max(0, Math.min(100, Number(e.target.value) || 0)))
                  }
                  className="w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2 py-1 font-mono text-xs text-ink outline-none focus:border-brand"
                />
              </div>
            ))}
          </div>

          {wouldExceedLimit ? (
            <p className="text-[11px] text-warning">
              提示：本次提交 {copies} 份后累计将达 {projectedTotal} 次，超出模板设定的 {maxPrintCount}{' '}
              次硬上限，服务端前置校验将会拦截出纸。
            </p>
          ) : null}

          {blockError ? (
            <div
              data-testid="ext-doc-print-block-error"
              className="flex items-start gap-2 rounded-[var(--solid-desktop-radius-md)] border border-danger/40 bg-danger-soft/70 p-2.5 text-xs text-danger"
            >
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="leading-relaxed">{blockError}</span>
            </div>
          ) : null}

          {/* 底部按钮区：明确区隔「系统阅读器打开」辅助入口与「前置准入本机直打」 */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
            <button
              type="button"
              disabled={openingReader}
              data-testid="ext-doc-open-reader-btn"
              onClick={() => void handleOpenSystemReader()}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-1.5 text-[11px] font-medium text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-50"
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
              <span>系统默认阅读器打开（不走直打）</span>
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="cursor-pointer rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 py-1.5 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={
                  submitting || !tauriMode || (needsReprintConfirm && !reprintConfirmed)
                }
                data-testid="ext-doc-print-submit-btn"
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--solid-desktop-radius-md)] bg-brand px-3.5 py-1.5 text-xs font-medium text-brand-ink hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Printer className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{submitting ? '准入校验并投递中…' : '确认本机直打'}</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
