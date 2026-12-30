import {
  ExternalLink,
  FileText,
  Printer,
  RefreshCw,
  Search,
  Stamp,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  fetchDocumentPreviewPdfBytes,
  normalizeDesktopApiError,
  openDocumentInSystemReader,
  openSafeExternalUrl,
  pageDocRecords,
  type DocRecordPageItemVO,
  type NativePrintOutcome,
} from '@/bridge';
import { ExtDocumentPrintModal } from './ExtDocumentPrintModal';
import { PdfCanvasPreview } from './PdfCanvasPreview';

/**
 * `ext-document` 子页签 1：「生成记录与打印」（受 `ext:document:record:query` 权限门控）。
 * 左栏归档台账分页 + 右栏 `pdfjs-dist` 零凭据高清预览 + 零外挂本机原生直打与系统默认阅读器辅助打开。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface ExtDocumentRecordsTabProps {
  initialRecordId?: string | null;
  canGovern: boolean;
  onJumpToGovernRecord?: (recordId: string) => void;
}

export function ExtDocumentRecordsTab({
  initialRecordId,
  canGovern,
  onJumpToGovernRecord,
}: ExtDocumentRecordsTabProps) {
  const [records, setRecords] = useState<DocRecordPageItemVO[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [keyword, setKeyword] = useState('');
  const [operationType, setOperationType] = useState('');
  const [loadingList, setLoadingList] = useState(false);

  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(initialRecordId ?? null);
  const [pdfBytes, setPdfBytes] = useState<Uint8Array | null>(null);
  const [loadingPdf, setLoadingPdf] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [printModalRecord, setPrintModalRecord] = useState<DocRecordPageItemVO | null>(null);

  const effectiveSelectedId =
    selectedRecordId ?? initialRecordId ?? records[0]?.id ?? null;
  const selectedRecord =
    records.find((r) => r.id === effectiveSelectedId) ?? null;

  const refreshRecords = useCallback(
    async (targetPage = page) => {
      setLoadingList(true);
      try {
        const res = await pageDocRecords({
          current: targetPage,
          size: 15,
          keyword: keyword.trim() || undefined,
          operationType: operationType || undefined,
        });
        setRecords(res.records);
        setTotal(res.total);
        setPage(res.current);
        setPages(res.pages);
      } catch (err) {
        toast.error(normalizeDesktopApiError(err).msg);
      } finally {
        setLoadingList(false);
      }
    },
    [page, keyword, operationType],
  );

  // 初始及筛选条件变化自动加载台账列表
  useEffect(() => {
    let cancelled = false;
    void pageDocRecords({
      current: 1,
      size: 15,
      keyword: keyword.trim() || undefined,
      operationType: operationType || undefined,
    })
      .then((res) => {
        if (cancelled) return;
        setRecords(res.records);
        setTotal(res.total);
        setPage(res.current);
        setPages(res.pages);
      })
      .catch((err) => {
        if (!cancelled) {
          toast.error(normalizeDesktopApiError(err).msg);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [keyword, operationType, initialRecordId]);

  // 选中记录变更时经 Rust 二进制流加载零凭据 PDF 预览
  useEffect(() => {
    if (!selectedRecord) {
      return;
    }
    if (selectedRecord.artifactCleaned) {
      return;
    }
    let cancelled = false;
    void fetchDocumentPreviewPdfBytes(selectedRecord.id)
      .then((bytes) => {
        if (cancelled) return;
        setPdfBytes(bytes);
        setPdfError(null);
        setLoadingPdf(false);
      })
      .catch((err) => {
        if (!cancelled) {
          setPdfBytes(null);
          setPdfError(normalizeDesktopApiError(err).msg);
          setLoadingPdf(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [selectedRecord]);

  const handleSelectRecord = (item: DocRecordPageItemVO) => {
    setSelectedRecordId(item.id);
    if (item.artifactCleaned) {
      setPdfBytes(null);
      setPdfError('该归档文档产物已过期并被系统清理，无法预览或打印');
      setLoadingPdf(false);
    } else {
      setPdfError(null);
      setLoadingPdf(true);
    }
  };

  const handleOpenInReader = async (record: DocRecordPageItemVO) => {
    try {
      const res = await openDocumentInSystemReader(record.id);
      if (res.browserDownloadUrl) {
        await openSafeExternalUrl(res.browserDownloadUrl);
        toast.info('已在浏览器中打开该文档（辅助打开不走直打队列）');
      } else {
        toast.info('已调系统默认 PDF 阅读器打开（不走直打队列）');
      }
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const handlePrinted = (outcome: NativePrintOutcome) => {
    setRecords((prev) =>
      prev.map((item) =>
        item.id === outcome.audit.recordId
          ? {
              ...item,
              printCount: outcome.audit.printCount,
              lastPrintedAt: outcome.audit.lastPrintedAt ?? item.lastPrintedAt,
              lastPrintedBy: outcome.audit.lastPrintedBy ?? item.lastPrintedBy,
            }
          : item,
      ),
    );
  };

  const isSelectedPdf =
    selectedRecord &&
    (!selectedRecord.artifactContentType ||
      selectedRecord.artifactContentType.toLowerCase().includes('pdf') ||
      (selectedRecord.artifactFilename ?? '').toLowerCase().endsWith('.pdf'));

  return (
    <div
      data-testid="ext-doc-records-tab"
      className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[340px_1fr]"
    >
      {/* 左栏：归档记录检索与列表 */}
      <div className="flex min-h-0 flex-col gap-2.5">
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-ink-tertiary"
              aria-hidden="true"
            />
            <input
              type="text"
              data-testid="ext-doc-records-search"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="搜索模板编码或文件名…"
              className="w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface py-1.5 pr-2.5 pl-8 text-xs text-ink outline-none focus:border-brand"
            />
          </div>

          <select
            aria-label="操作类型筛选"
            value={operationType}
            onChange={(e) => setOperationType(e.target.value)}
            className="rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface px-2 py-1.5 text-xs text-ink outline-none focus:border-brand"
          >
            <option value="">全部类型</option>
            <option value="TEMPLATE_RENDER">模板套打</option>
            <option value="PDF_GOVERN">PDF 治理</option>
            <option value="TEMPLATE_TRIAL">试渲染</option>
          </select>

          <button
            type="button"
            disabled={loadingList}
            aria-label="刷新归档记录"
            onClick={() => void refreshRecords(page)}
            className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingList ? 'animate-spin' : ''}`} aria-hidden="true" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1" data-testid="ext-doc-records-list">
          {records.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-1.5 rounded-[var(--solid-desktop-radius-lg)] border border-dashed border-border bg-surface py-10 text-center text-xs text-ink-secondary">
              <FileText className="h-6 w-6 text-ink-tertiary" aria-hidden="true" />
              <span>{loadingList ? '正在加载归档台账…' : '暂无可访问的文档归档记录'}</span>
            </div>
          ) : (
            records.map((item) => {
              const selected = selectedRecord?.id === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`ext-doc-record-item-${item.id}`}
                  onClick={() => handleSelectRecord(item)}
                  className={`w-full cursor-pointer rounded-[var(--solid-desktop-radius-lg)] border p-3 text-left transition-colors ${
                    selected
                      ? 'border-brand bg-brand-soft/45'
                      : 'border-border bg-surface hover:border-brand/40 hover:bg-canvas'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <p
                      className="truncate text-xs font-semibold text-ink"
                      title={item.artifactFilename || item.recordNo}
                    >
                      {item.artifactFilename || item.recordNo}
                    </p>
                    <span
                      className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                        item.artifactCleaned
                          ? 'bg-danger-soft text-danger'
                          : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      }`}
                    >
                      {item.artifactCleaned ? '已清理' : item.operationType}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] text-ink-secondary tabular-nums">
                    {item.templateName ? `${item.templateName} · ` : ''}
                    <span data-testid={`ext-doc-record-print-count-${item.id}`}>
                      已打印 {item.printCount} 次
                    </span>
                    {item.printPreset?.maxPrintCount ? ` / ${item.printPreset.maxPrintCount}` : ''}
                  </p>
                  {item.lastPrintedAt ? (
                    <p
                      data-testid={`ext-doc-record-last-printed-${item.id}`}
                      className="mt-0.5 text-[10px] text-ink-tertiary tabular-nums"
                    >
                      末次打印：{item.lastPrintedAt}
                    </p>
                  ) : null}
                </button>
              );
            })
          )}
        </div>

        {pages > 1 ? (
          <div className="flex items-center justify-between text-[11px] text-ink-secondary">
            <span className="tabular-nums">共 {total} 条</span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={page <= 1 || loadingList}
                onClick={() => void refreshRecords(page - 1)}
                className="cursor-pointer rounded border border-border bg-surface px-2 py-0.5 hover:bg-subtle disabled:opacity-40"
              >
                上一页
              </button>
              <span className="tabular-nums">
                {page}/{pages}
              </span>
              <button
                type="button"
                disabled={page >= pages || loadingList}
                onClick={() => void refreshRecords(page + 1)}
                className="cursor-pointer rounded border border-border bg-surface px-2 py-0.5 hover:bg-subtle disabled:opacity-40"
              >
                下一页
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {/* 右栏：动作栏 + pdfjs-dist 零凭据分页高清预览 */}
      <div className="flex min-h-0 flex-col gap-3">
        {selectedRecord ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface px-3.5 py-2.5">
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-semibold text-ink">
                {selectedRecord.artifactFilename || selectedRecord.recordNo}
              </p>
              <p className="mt-0.5 text-[11px] text-ink-secondary tabular-nums">
                记录号 {selectedRecord.recordNo} · 打印预设：
                {selectedRecord.printPreset
                  ? `${selectedRecord.printPreset.paperSize} / ${selectedRecord.printPreset.orientation} / 默认 ${selectedRecord.printPreset.defaultCopies} 份`
                  : '默认 A4 纵向'}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={selectedRecord.artifactCleaned || !isSelectedPdf}
                data-testid="ext-doc-open-print-modal-btn"
                onClick={() => setPrintModalRecord(selectedRecord)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--solid-desktop-radius-md)] bg-brand px-3 py-1.5 text-xs font-medium text-brand-ink hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Printer className="h-3.5 w-3.5" aria-hidden="true" />
                <span>本机直打</span>
              </button>

              <button
                type="button"
                disabled={selectedRecord.artifactCleaned}
                data-testid="ext-doc-preview-open-reader-btn"
                onClick={() => void handleOpenInReader(selectedRecord)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-subtle disabled:opacity-45"
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                <span>系统阅读器打开</span>
              </button>

              {canGovern && selectedRecord.canRegovern && !selectedRecord.artifactCleaned ? (
                <button
                  type="button"
                  data-testid="ext-doc-jump-govern-btn"
                  onClick={() => onJumpToGovernRecord?.(selectedRecord.id)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--solid-desktop-radius-md)] border border-brand/40 bg-brand-soft px-2.5 py-1.5 text-xs font-medium text-brand hover:opacity-90"
                >
                  <Stamp className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>水印 / 盖章</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        <div className="min-h-0 flex-1">
          <PdfCanvasPreview
            pdfBytes={selectedRecord?.artifactCleaned ? null : pdfBytes}
            filename={selectedRecord?.artifactFilename}
            loading={loadingPdf}
            errorMessage={
              selectedRecord?.artifactCleaned
                ? '该归档文档产物已过期并被系统清理（124021），请重新套打生成'
                : pdfError
            }
          />
        </div>
      </div>

      {printModalRecord ? (
        <ExtDocumentPrintModal
          record={printModalRecord}
          onClose={() => setPrintModalRecord(null)}
          onPrinted={handlePrinted}
        />
      ) : null}
    </div>
  );
}
