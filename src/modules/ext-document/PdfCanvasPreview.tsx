import { ChevronLeft, ChevronRight, FileText, ZoomIn, ZoomOut } from 'lucide-react';
import { GlobalWorkerOptions, getDocument, type PDFDocumentProxy } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { useEffect, useRef, useState } from 'react';

/**
 * 基于 `pdfjs-dist` 的零凭据高清分页 PDF Canvas 预览组件（归属 `ext-document` 切片）。
 *
 * 架构边界：
 * - Worker 通过 Vite 静态 `?url` 离线打包，严禁引用外部 CDN；
 * - 接收由 Rust `tauri::ipc::Response`（或浏览器同源代理）获取的原始 `Uint8Array` 二进制流渲染，
 *   全链路零 Base64 膨胀、零认证令牌入 WebView。
 *
 * @author Ateng
 * @since 2026-12-30
 */

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface PdfCanvasPreviewProps {
  pdfBytes: Uint8Array | null;
  filename?: string | null;
  loading?: boolean;
  errorMessage?: string | null;
}

const ZOOM_STEPS = [0.75, 1, 1.25, 1.5] as const;

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function PdfCanvasPreview({
  pdfBytes,
  filename,
  loading = false,
  errorMessage = null,
}: PdfCanvasPreviewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [zoomIndex, setZoomIndex] = useState(1);
  const [renderFallbackNote, setRenderFallbackNote] = useState<string | null>(null);

  const scale = ZOOM_STEPS[zoomIndex] ?? 1;

  // 1. 解析原始 PDF 二进制流为 PDFDocumentProxy（传拷贝切片避免 Worker 转移底层缓冲区）
  useEffect(() => {
    if (!pdfBytes || pdfBytes.byteLength === 0) {
      return;
    }

    let cancelled = false;
    let loadedDoc: PDFDocumentProxy | null = null;
    const task = getDocument({ data: pdfBytes.slice() });

    void task.promise
      .then((doc) => {
        if (cancelled) {
          void doc.cleanup();
          return;
        }
        loadedDoc = doc;
        setPdfDoc(doc);
        setNumPages(doc.numPages);
        setPageNumber(1);
        setRenderFallbackNote(null);
      })
      .catch(() => {
        if (!cancelled) {
          setPdfDoc(null);
          setNumPages(0);
          setRenderFallbackNote(
            '已安全加载零凭据 PDF 二进制流，但当前渲染环境不支持 Canvas 离屏解析；您可直接点击上方「本机直打」或「系统阅读器打开」。',
          );
        }
      });

    return () => {
      cancelled = true;
      if (loadedDoc) {
        void loadedDoc.cleanup();
      }
      void task.destroy();
    };
  }, [pdfBytes]);

  // 2. 将当前页高清绘制至 Canvas（适配设备 DPR）
  useEffect(() => {
    if (!pdfDoc || numPages <= 0) {
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }

    let cancelled = false;
    let activeRenderTask: { cancel: () => void; promise: Promise<void> } | null = null;

    void pdfDoc
      .getPage(Math.max(1, Math.min(pageNumber, numPages)))
      .then((page) => {
        if (cancelled) return;
        const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
        const viewport = page.getViewport({ scale: scale * dpr });
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;

        const renderTask = page.render({
          canvas,
          viewport,
        });
        activeRenderTask = renderTask;
        return renderTask.promise;
      })
      .catch(() => {
        if (!cancelled) {
          setRenderFallbackNote(
            'Canvas 渲染当前页面受限，您仍可直接使用本机直打或系统默认阅读器查看。',
          );
        }
      });

    return () => {
      cancelled = true;
      if (activeRenderTask) {
        try {
          activeRenderTask.cancel();
        } catch {
          // ignore cancellation errors
        }
      }
    };
  }, [pdfDoc, pageNumber, numPages, scale]);

  if (loading) {
    return (
      <div
        data-testid="ext-doc-pdf-loading"
        className="flex h-full min-h-[280px] flex-col items-center justify-center gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-canvas text-xs text-ink-secondary"
      >
        <FileText className="h-6 w-6 animate-pulse text-brand" aria-hidden="true" />
        <span>正在通过 Rust 安全网关拉取零凭据 PDF 预览流…</span>
      </div>
    );
  }

  if (errorMessage) {
    return (
      <div
        data-testid="ext-doc-pdf-error"
        className="flex h-full min-h-[280px] flex-col items-center justify-center gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-danger/30 bg-danger-soft/30 px-6 text-center text-xs text-danger"
      >
        <FileText className="h-6 w-6" aria-hidden="true" />
        <p className="font-medium">无法预览该文档</p>
        <p className="max-w-md text-[11px] leading-relaxed">{errorMessage}</p>
      </div>
    );
  }

  if (!pdfBytes || pdfBytes.byteLength === 0) {
    return (
      <div
        data-testid="ext-doc-pdf-empty"
        className="flex h-full min-h-[280px] flex-col items-center justify-center gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-dashed border-border bg-canvas/60 text-xs text-ink-secondary"
      >
        <FileText className="h-7 w-7 text-ink-tertiary" aria-hidden="true" />
        <span>请在左侧选择一条归档记录查看零凭据高清 PDF 预览</span>
      </div>
    );
  }

  return (
    <div
      data-testid="ext-doc-pdf-preview-ready"
      className="flex h-full min-h-[320px] flex-col overflow-hidden rounded-[var(--solid-desktop-radius-lg)] border border-border bg-canvas"
    >
      {/* 预览分页与缩放工具条 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-3 py-2 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-ink" title={filename || 'document.pdf'}>
            {filename || 'document.pdf'}
          </span>
          <span className="shrink-0 rounded bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-ink-secondary tabular-nums">
            {formatByteSize(pdfBytes.byteLength)}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {numPages > 0 ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label="上一页"
                disabled={pageNumber <= 1}
                onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded border border-border bg-canvas text-ink-secondary hover:bg-subtle disabled:opacity-40"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <span
                data-testid="ext-doc-pdf-page-indicator"
                className="min-w-[54px] text-center font-mono text-[11px] text-ink tabular-nums"
              >
                {pageNumber} / {numPages}
              </span>
              <button
                type="button"
                aria-label="下一页"
                disabled={pageNumber >= numPages}
                onClick={() => setPageNumber((p) => Math.min(numPages, p + 1))}
                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded border border-border bg-canvas text-ink-secondary hover:bg-subtle disabled:opacity-40"
              >
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          ) : null}

          <div className="flex items-center gap-1">
            <button
              type="button"
              aria-label="缩小预览"
              disabled={zoomIndex <= 0}
              onClick={() => setZoomIndex((idx) => Math.max(0, idx - 1))}
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded border border-border bg-canvas text-ink-secondary hover:bg-subtle disabled:opacity-40"
            >
              <ZoomOut className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <span className="min-w-[40px] text-center font-mono text-[11px] text-ink-secondary tabular-nums">
              {Math.round(scale * 100)}%
            </span>
            <button
              type="button"
              aria-label="放大预览"
              disabled={zoomIndex >= ZOOM_STEPS.length - 1}
              onClick={() => setZoomIndex((idx) => Math.min(ZOOM_STEPS.length - 1, idx + 1))}
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded border border-border bg-canvas text-ink-secondary hover:bg-subtle disabled:opacity-40"
            >
              <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>

      {/* Canvas 画布区 */}
      <div className="flex min-h-0 flex-1 items-start justify-center overflow-auto bg-subtle/40 p-4">
        {renderFallbackNote ? (
          <div
            data-testid="ext-doc-pdf-fallback-card"
            className="my-auto flex max-w-md flex-col items-center gap-2 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-5 text-center"
          >
            <FileText className="h-7 w-7 text-brand" aria-hidden="true" />
            <p className="text-xs font-semibold text-ink">
              {filename || 'document.pdf'}（{formatByteSize(pdfBytes.byteLength)}）
            </p>
            <p className="text-[11px] leading-relaxed text-ink-secondary">{renderFallbackNote}</p>
          </div>
        ) : (
          <canvas
            ref={canvasRef}
            data-testid="ext-doc-pdf-canvas"
            className="rounded border border-border bg-white shadow-sm"
          />
        )}
      </div>
    </div>
  );
}
