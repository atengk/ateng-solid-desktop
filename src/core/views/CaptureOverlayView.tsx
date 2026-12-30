import {
  ArrowUpRight,
  Check,
  Download,
  Grid2x2,
  MousePointer2,
  Redo2,
  Square,
  Type,
  Undo2,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useSearchParams } from 'react-router';
import type { ExtensionCaptureActionSlot } from '@/app/extension-wiring';
import { BRAND_CONFIG } from '@/core/config/brand';
import {
  SOLID_EVENTS,
  cancelScreenCapture,
  copyCapturedPngToClipboard,
  fetchCaptureFrameBytes,
  getActiveCaptureSession,
  normalizeCaptureError,
  saveCapturedPngWithDialog,
  useTauriEvent,
  type CaptureSessionMeta,
  type ShellSnapshot,
} from '@/bridge';
import {
  ANNOTATION_COLOR_PRESETS,
  ANNOTATION_STROKE_PRESETS,
  drawAnnotation,
  exportAnnotatedSelectionPng,
  normalizeSelectionRect,
  toPhysicalSize,
  translateSelectionRect,
  type AnnotationTool,
  type CaptureAnnotation,
  type SelectionRect,
} from '@/core/capture/capture-canvas';
import { useShellStore } from '@/core/state/shell-store';

/**
 * 全局截屏选区标注覆盖窗（`#/capture-overlay`）。
 *
 * 核心能力：
 * 1. 通过 Tauri v2 `tauri::ipc::Response` 原始二进制字节流拉取冻结帧渲染 Canvas，零临时文件落盘；
 * 2. 支持鼠标拖拽框选、选区位置微调、暗色遮罩反显与实时物理像素尺寸气泡；
 * 3. 落地 4 项高频标注工具（矩形框、箭头、马赛克打码、文字标注）+ 颜色/线宽预设 + 撤销/重做栈；
 * 4. 底部工具栏支持复制进剪贴板（双击选区 / `Enter`）、另存 PNG、`Esc` 取消，并动态消费
 *    `extension-wiring` `captureActions` 声明槽位（空槽零假占位）。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface CaptureOverlayViewProps {
  captureActions: readonly ExtensionCaptureActionSlot[];
}

type DragInteraction =
  | { mode: 'selecting'; startX: number; startY: number }
  | { mode: 'moving'; originX: number; originY: number; initialRect: SelectionRect }
  | { mode: 'drawing'; startX: number; startY: number; draft: CaptureAnnotation };

export function CaptureOverlayView({ captureActions }: CaptureOverlayViewProps) {
  const [searchParams] = useSearchParams();
  const hydrateFromHost = useShellStore((s) => s.hydrateFromHost);
  const applyHostSnapshot = useShellStore((s) => s.applyHostSnapshot);

  const [sessionMeta, setSessionMeta] = useState<CaptureSessionMeta | null>(null);
  const [frameBytes, setFrameBytes] = useState<Uint8Array | null>(null);
  const [sourceImage, setSourceImage] = useState<HTMLImageElement | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [busy, setBusy] = useState(false);

  // 选区与标注历史栈（undo/redo）
  const [selection, setSelection] = useState<SelectionRect | null>(null);
  const [activeTool, setActiveTool] = useState<AnnotationTool>('select');
  const [strokeColor, setStrokeColor] = useState<string>(ANNOTATION_COLOR_PRESETS[0].value);
  const [lineWidth, setLineWidth] = useState<number>(ANNOTATION_STROKE_PRESETS[1].value);
  const [annotations, setAnnotations] = useState<CaptureAnnotation[]>([]);
  const [redoStack, setRedoStack] = useState<CaptureAnnotation[]>([]);
  const [draftAnnotation, setDraftAnnotation] = useState<CaptureAnnotation | null>(null);
  const [textInputPos, setTextInputPos] = useState<{ x: number; y: number } | null>(null);
  const [textDraft, setTextDraft] = useState('');

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragRef = useRef<DragInteraction | null>(null);

  const logicalWidth = sessionMeta?.monitor.logicalWidth ?? 1280;
  const logicalHeight = sessionMeta?.monitor.logicalHeight ?? 720;
  const scaleFactor = sessionMeta?.monitor.scaleFactor ?? 1;

  const queryCaptureId = searchParams.get('id');

  useEffect(() => {
    void hydrateFromHost();
  }, [hydrateFromHost]);

  useTauriEvent<ShellSnapshot>(SOLID_EVENTS.STATE_CHANGED, (snapshot) => {
    applyHostSnapshot(snapshot);
  });

  // 加载截屏会话元数据并通过二进制流直传冻结帧（零 Base64 JSON）
  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;

    void (async () => {
      try {
        const meta = await getActiveCaptureSession();
        if (cancelled) return;
        const targetId = queryCaptureId || meta?.captureId;
        if (!meta || !targetId) {
          setLoadError('未检测到活跃的截屏冻结帧，请按 Esc 关闭并重新发起截屏。');
          return;
        }
        setSessionMeta(meta);

        const bytes = await fetchCaptureFrameBytes(targetId);
        if (cancelled) return;
        setFrameBytes(bytes);

        const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
          type: 'image/png',
        });
        if (typeof URL.createObjectURL === 'function') {
          objectUrl = URL.createObjectURL(blob);
          const img = new Image();
          img.onload = () => {
            if (!cancelled) {
              setSourceImage(img);
            }
          };
          img.src = objectUrl;
        }
      } catch (err) {
        if (!cancelled) {
          setLoadError(normalizeCaptureError(err).message);
        }
      }
    })();

    return () => {
      cancelled = true;
      if (objectUrl && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [queryCaptureId]);

  // 绘制冻结帧背景、暗色遮罩、反显选区与全部标注
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, logicalWidth, logicalHeight);

    if (sourceImage && sourceImage.naturalWidth > 0) {
      ctx.drawImage(sourceImage, 0, 0, logicalWidth, logicalHeight);
    } else {
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, logicalWidth, logicalHeight);
    }

    // 暗色全屏遮罩
    ctx.fillStyle = 'rgba(15, 23, 42, 0.45)';
    ctx.fillRect(0, 0, logicalWidth, logicalHeight);

    if (selection && selection.width > 0 && selection.height > 0) {
      // 反显选区原图
      ctx.save();
      ctx.beginPath();
      ctx.rect(selection.x, selection.y, selection.width, selection.height);
      ctx.clip();
      if (sourceImage && sourceImage.naturalWidth > 0) {
        ctx.drawImage(sourceImage, 0, 0, logicalWidth, logicalHeight);
      } else {
        ctx.fillStyle = '#1e293b';
        ctx.fillRect(selection.x, selection.y, selection.width, selection.height);
      }

      for (const item of annotations) {
        drawAnnotation(ctx, item, 1, 0, 0);
      }
      if (draftAnnotation) {
        drawAnnotation(ctx, draftAnnotation, 1, 0, 0);
      }
      ctx.restore();

      // 品牌主色选区高亮边框与四角控制点
      ctx.strokeStyle = BRAND_CONFIG.primaryColorDark;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(selection.x + 0.5, selection.y + 0.5, selection.width, selection.height);
      const handles = [
        [selection.x, selection.y],
        [selection.x + selection.width, selection.y],
        [selection.x, selection.y + selection.height],
        [selection.x + selection.width, selection.y + selection.height],
      ];
      ctx.fillStyle = '#ffffff';
      for (const [hx, hy] of handles) {
        if (hx !== undefined && hy !== undefined) {
          ctx.fillRect(hx - 3, hy - 3, 6, 6);
          ctx.strokeRect(hx - 3, hy - 3, 6, 6);
        }
      }
    }
  }, [logicalWidth, logicalHeight, sourceImage, selection, annotations, draftAnnotation]);

  const activeCaptureId = queryCaptureId || sessionMeta?.captureId || null;

  const commitAnnotation = useCallback((item: CaptureAnnotation) => {
    setAnnotations((prev) => [...prev, item]);
    setRedoStack([]);
  }, []);

  const handleUndo = useCallback(() => {
    setAnnotations((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1]!;
      setRedoStack((redo) => [...redo, last]);
      return prev.slice(0, -1);
    });
    setStatusMessage('已撤销上一步标注');
  }, []);

  const handleRedo = useCallback(() => {
    setRedoStack((prev) => {
      if (prev.length === 0) return prev;
      const restored = prev[prev.length - 1]!;
      setAnnotations((list) => [...list, restored]);
      return prev.slice(0, -1);
    });
    setStatusMessage('已重做标注');
  }, []);

  const resolveEffectiveSelection = useCallback((): SelectionRect => {
    if (selection && selection.width >= 4 && selection.height >= 4) {
      return selection;
    }
    return { x: 0, y: 0, width: logicalWidth, height: logicalHeight };
  }, [selection, logicalWidth, logicalHeight]);

  const handleCopyToClipboard = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      const targetRect = resolveEffectiveSelection();
      const exported = await exportAnnotatedSelectionPng({
        sourceImage,
        fallbackFrameBytes: frameBytes,
        selection: targetRect,
        annotations,
        scaleFactor,
      });
      await copyCapturedPngToClipboard(exported.pngBytes, activeCaptureId);
      setStatusMessage('已复制到系统剪贴板');
    } catch (err) {
      setStatusMessage(normalizeCaptureError(err).message);
    } finally {
      setBusy(false);
    }
  }, [
    busy,
    resolveEffectiveSelection,
    sourceImage,
    frameBytes,
    annotations,
    scaleFactor,
    activeCaptureId,
  ]);

  const handleSaveAsPng = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      const targetRect = resolveEffectiveSelection();
      const exported = await exportAnnotatedSelectionPng({
        sourceImage,
        fallbackFrameBytes: frameBytes,
        selection: targetRect,
        annotations,
        scaleFactor,
      });
      const savedPath = await saveCapturedPngWithDialog(exported.pngBytes, activeCaptureId);
      if (savedPath) {
        setStatusMessage(`已另存为 ${savedPath}`);
      }
    } catch (err) {
      setStatusMessage(normalizeCaptureError(err).message);
    } finally {
      setBusy(false);
    }
  }, [
    busy,
    resolveEffectiveSelection,
    sourceImage,
    frameBytes,
    annotations,
    scaleFactor,
    activeCaptureId,
  ]);

  const handleRunExtensionAction = useCallback(
    async (slot: ExtensionCaptureActionSlot) => {
      if (busy) return;
      setBusy(true);
      try {
        const targetRect = resolveEffectiveSelection();
        const exported = await exportAnnotatedSelectionPng({
          sourceImage,
          fallbackFrameBytes: frameBytes,
          selection: targetRect,
          annotations,
          scaleFactor,
        });
        await slot.execute({
          pngBytes: exported.pngBytes,
          width: exported.width,
          height: exported.height,
        });
        await cancelScreenCapture(activeCaptureId);
        setStatusMessage(`已执行扩展动作：${slot.label}`);
      } catch (err) {
        setStatusMessage(normalizeCaptureError(err).message);
      } finally {
        setBusy(false);
      }
    },
    [
      busy,
      resolveEffectiveSelection,
      sourceImage,
      frameBytes,
      annotations,
      scaleFactor,
      activeCaptureId,
    ],
  );

  const handleCancel = useCallback(async () => {
    try {
      await cancelScreenCapture(activeCaptureId);
    } catch {
      // ignore close errors
    }
  }, [activeCaptureId]);

  const handleCommitTextAnnotation = useCallback(() => {
    if (!textInputPos) return;
    const content = textDraft.trim();
    if (content) {
      commitAnnotation({
        id: `text-${Date.now()}`,
        tool: 'text',
        x: textInputPos.x,
        y: textInputPos.y,
        text: content,
        color: strokeColor,
        fontSize: lineWidth === 2 ? 14 : lineWidth === 6 ? 22 : 18,
      });
    }
    setTextInputPos(null);
    setTextDraft('');
  }, [textInputPos, textDraft, commitAnnotation, strokeColor, lineWidth]);

  // Esc 取消、Enter 复制、Ctrl/Cmd+Z 撤销、Ctrl/Cmd+Shift+Z 重做
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (textInputPos) {
        if (event.key === 'Escape') {
          event.preventDefault();
          setTextInputPos(null);
          setTextDraft('');
        }
        return;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        void handleCancel();
        return;
      }

      if (event.key === 'Enter') {
        if (event.isComposing || event.keyCode === 229) {
          return;
        }
        if (selection && selection.width >= 4 && selection.height >= 4) {
          event.preventDefault();
          void handleCopyToClipboard();
        }
        return;
      }

      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) {
          handleRedo();
        } else {
          handleUndo();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [textInputPos, selection, handleCancel, handleCopyToClipboard, handleUndo, handleRedo]);

  const toCanvasPoint = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(logicalWidth, event.clientX - rect.left));
    const y = Math.max(0, Math.min(logicalHeight, event.clientY - rect.top));
    return { x, y };
  };

  const handleCanvasMouseDown = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    if (event.button !== 0) return;
    if (textInputPos) {
      handleCommitTextAnnotation();
    }
    const { x, y } = toCanvasPoint(event);

    if (!selection || activeTool === 'select') {
      if (
        selection &&
        x >= selection.x &&
        x <= selection.x + selection.width &&
        y >= selection.y &&
        y <= selection.y + selection.height
      ) {
        dragRef.current = { mode: 'moving', originX: x, originY: y, initialRect: selection };
      } else {
        dragRef.current = { mode: 'selecting', startX: x, startY: y };
        setSelection({ x: Math.round(x), y: Math.round(y), width: 0, height: 0 });
      }
      return;
    }

    if (activeTool === 'text') {
      setTextInputPos({ x: Math.round(x), y: Math.round(y) });
      setTextDraft('');
      return;
    }

    const id = `${activeTool}-${Date.now()}`;
    const draft: CaptureAnnotation =
      activeTool === 'rect'
        ? { id, tool: 'rect', x, y, width: 0, height: 0, color: strokeColor, lineWidth }
        : activeTool === 'arrow'
          ? {
              id,
              tool: 'arrow',
              startX: x,
              startY: y,
              endX: x,
              endY: y,
              color: strokeColor,
              lineWidth,
            }
          : {
              id,
              tool: 'mosaic',
              points: [{ x, y }],
              blockSize: lineWidth === 2 ? 10 : lineWidth === 6 ? 18 : 14,
            };

    dragRef.current = { mode: 'drawing', startX: x, startY: y, draft };
    setDraftAnnotation(draft);
  };

  const handleCanvasMouseMove = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const { x, y } = toCanvasPoint(event);

    if (drag.mode === 'selecting') {
      setSelection(normalizeSelectionRect(drag.startX, drag.startY, x, y, logicalWidth, logicalHeight));
      return;
    }

    if (drag.mode === 'moving') {
      setSelection(
        translateSelectionRect(
          drag.initialRect,
          x - drag.originX,
          y - drag.originY,
          logicalWidth,
          logicalHeight,
        ),
      );
      return;
    }

    let nextDraft: CaptureAnnotation;
    if (drag.draft.tool === 'rect') {
      const normalized = normalizeSelectionRect(drag.startX, drag.startY, x, y, logicalWidth, logicalHeight);
      nextDraft = {
        ...drag.draft,
        x: normalized.x,
        y: normalized.y,
        width: normalized.width,
        height: normalized.height,
      };
    } else if (drag.draft.tool === 'arrow') {
      nextDraft = { ...drag.draft, endX: x, endY: y };
    } else if (drag.draft.tool === 'mosaic') {
      nextDraft = { ...drag.draft, points: [...drag.draft.points, { x, y }] };
    } else {
      nextDraft = drag.draft;
    }
    drag.draft = nextDraft;
    setDraftAnnotation(nextDraft);
  };

  const handleCanvasMouseUp = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;

    if (drag.mode === 'drawing') {
      const draft = drag.draft;
      setDraftAnnotation(null);
      const valid =
        (draft.tool === 'rect' && (draft.width >= 2 || draft.height >= 2)) ||
        (draft.tool === 'arrow' &&
          (Math.abs(draft.endX - draft.startX) >= 2 || Math.abs(draft.endY - draft.startY) >= 2)) ||
        (draft.tool === 'mosaic' && draft.points.length >= 1);
      if (valid) {
        commitAnnotation(draft);
      }
    }
  };

  const handleCanvasDoubleClick = () => {
    if (selection && selection.width >= 4 && selection.height >= 4 && activeTool === 'select') {
      void handleCopyToClipboard();
    }
  };

  const handleToolbarKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('button[type="button"]'),
    );
    if (buttons.length === 0) return;
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (currentIndex < 0) return;

    let nextIndex = -1;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % buttons.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = buttons.length - 1;

    if (nextIndex >= 0) {
      event.preventDefault();
      buttons[nextIndex]?.focus();
    }
  };

  const physicalSize = useMemo(
    () => (selection ? toPhysicalSize(selection, scaleFactor) : null),
    [selection, scaleFactor],
  );

  const toolbarPos = useMemo(() => {
    if (!selection || selection.width < 4 || selection.height < 4) return null;
    const preferredTop = selection.y + selection.height + 10;
    const top = preferredTop + 48 <= logicalHeight ? preferredTop : Math.max(8, selection.y - 48);
    const left = Math.max(8, Math.min(logicalWidth - 520, selection.x));
    return { left, top };
  }, [selection, logicalWidth, logicalHeight]);

  if (loadError) {
    return (
      <div
        data-testid="capture-overlay-error"
        className="flex h-full w-full flex-col items-center justify-center gap-3 bg-canvas/95 p-6 text-center text-ink"
      >
        <p className="max-w-md text-xs leading-relaxed text-danger">{loadError}</p>
        <button
          type="button"
          onClick={() => void handleCancel()}
          className="cursor-pointer rounded-[var(--solid-desktop-radius-md)] border border-border bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:bg-subtle"
        >
          关闭覆盖窗 (Esc)
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="capture-overlay-root"
      className="relative h-full w-full overflow-hidden bg-slate-950 select-none"
    >
      <canvas
        ref={canvasRef}
        id="capture-annotation-canvas"
        data-testid="capture-canvas"
        width={logicalWidth}
        height={logicalHeight}
        onMouseDown={handleCanvasMouseDown}
        onMouseMove={handleCanvasMouseMove}
        onMouseUp={handleCanvasMouseUp}
        onDoubleClick={handleCanvasDoubleClick}
        className="block h-full w-full cursor-crosshair"
      />

      {/* 选区实时物理像素尺寸气泡 */}
      {selection && physicalSize && selection.width >= 4 && selection.height >= 4 ? (
        <div
          data-testid="capture-size-badge"
          style={{
            left: `${Math.max(8, selection.x)}px`,
            top: `${Math.max(8, selection.y - 28)}px`,
          }}
          className="pointer-events-none absolute rounded bg-slate-900/90 px-2 py-0.5 font-mono text-[11px] font-medium text-white shadow tabular-nums"
        >
          {physicalSize.width} × {physicalSize.height} px
          {scaleFactor > 1.01 ? ` (${Math.round(scaleFactor * 100)}%)` : ''}
        </div>
      ) : (
        <div className="pointer-events-none absolute top-4 left-1/2 -translate-x-1/2 rounded-full bg-slate-900/85 px-4 py-1.5 text-xs font-medium text-white shadow">
          拖拽框选截图区域 · 双击或按 Enter 复制 · 按 Esc 取消
        </div>
      )}

      {/* 文字标注原地输入框 */}
      {textInputPos ? (
        <input
          type="text"
          aria-label="输入文字标注内容"
          data-testid="capture-text-input"
          autoFocus
          value={textDraft}
          onChange={(e) => setTextDraft(e.target.value)}
          onBlur={handleCommitTextAnnotation}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (e.nativeEvent.isComposing || e.keyCode === 229) {
                return;
              }
              handleCommitTextAnnotation();
            }
          }}
          style={{
            left: `${textInputPos.x}px`,
            top: `${textInputPos.y}px`,
            color: strokeColor,
          }}
          placeholder="输入标注文字后回车…"
          className="absolute z-30 min-w-[160px] rounded border border-brand bg-white/95 px-2 py-1 text-xs font-semibold shadow outline-none"
        />
      ) : null}

      {/* 底部浮动标注与输出工具栏（遵循 Modern Web Guidance toolbar 语义规范） */}
      {toolbarPos ? (
        <div
          role="toolbar"
          aria-label="截屏标注与输出工具栏"
          aria-controls="capture-annotation-canvas"
          data-testid="capture-toolbar"
          onKeyDown={handleToolbarKeyDown}
          style={{ left: `${toolbarPos.left}px`, top: `${toolbarPos.top}px` }}
          className="absolute z-20 flex flex-wrap items-center gap-1 rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface/95 px-2 py-1.5 text-xs text-ink shadow-xl backdrop-blur-sm"
        >
          {/* 4 项标注工具 + 选区移动 */}
          <div role="group" aria-label="标注工具" className="flex items-center gap-0.5">
            {(
              [
                { id: 'select', label: '选区微调', icon: MousePointer2 },
                { id: 'rect', label: '矩形框', icon: Square },
                { id: 'arrow', label: '箭头', icon: ArrowUpRight },
                { id: 'mosaic', label: '马赛克', icon: Grid2x2 },
                { id: 'text', label: '文字标注', icon: Type },
              ] as const
            ).map((tool) => {
              const Icon = tool.icon;
              const pressed = activeTool === tool.id;
              return (
                <button
                  key={tool.id}
                  type="button"
                  data-testid={`capture-tool-${tool.id}`}
                  aria-label={tool.label}
                  aria-pressed={pressed}
                  title={tool.label}
                  onClick={() => setActiveTool(tool.id)}
                  className={`inline-flex min-h-7 min-w-7 cursor-pointer items-center justify-center rounded px-1.5 transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand ${
                    pressed ? 'bg-brand text-white' : 'text-ink-secondary hover:bg-subtle hover:text-ink'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              );
            })}
          </div>

          <span role="separator" aria-orientation="vertical" className="mx-0.5 h-5 border-l border-border" />

          {/* 颜色与线宽预设 */}
          <div role="group" aria-label="颜色与线宽" className="flex items-center gap-1">
            {ANNOTATION_COLOR_PRESETS.map((preset) => {
              const pressed = strokeColor === preset.value;
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`capture-color-${preset.id}`}
                  aria-label={`颜色 ${preset.label}`}
                  aria-pressed={pressed}
                  title={preset.label}
                  onClick={() => setStrokeColor(preset.value)}
                  className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border-2 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand ${
                    pressed ? 'border-brand' : 'border-transparent hover:border-border'
                  }`}
                >
                  <span
                    className="h-3.5 w-3.5 rounded-full"
                    style={{ backgroundColor: preset.value }}
                  />
                </button>
              );
            })}

            {ANNOTATION_STROKE_PRESETS.map((preset) => {
              const pressed = lineWidth === preset.value;
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`capture-stroke-${preset.id}`}
                  aria-label={`线宽 ${preset.label}`}
                  aria-pressed={pressed}
                  title={`线宽：${preset.label}`}
                  onClick={() => setLineWidth(preset.value)}
                  className={`min-h-6 min-w-6 cursor-pointer rounded px-1.5 text-[11px] font-medium focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand ${
                    pressed ? 'bg-brand-soft text-brand' : 'text-ink-secondary hover:bg-subtle'
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <span role="separator" aria-orientation="vertical" className="mx-0.5 h-5 border-l border-border" />

          {/* 撤销 / 重做 */}
          <div role="group" aria-label="历史编辑" className="flex items-center gap-0.5">
            <button
              type="button"
              data-testid="capture-undo-btn"
              aria-label="撤销标注"
              aria-disabled={annotations.length === 0}
              title="撤销 (Ctrl/Cmd+Z)"
              onClick={() => {
                if (annotations.length > 0) handleUndo();
              }}
              className="inline-flex min-h-7 min-w-7 cursor-pointer items-center justify-center rounded px-1.5 text-ink-secondary hover:bg-subtle hover:text-ink aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
            >
              <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid="capture-redo-btn"
              aria-label="重做标注"
              aria-disabled={redoStack.length === 0}
              title="重做 (Ctrl/Cmd+Shift+Z)"
              onClick={() => {
                if (redoStack.length > 0) handleRedo();
              }}
              className="inline-flex min-h-7 min-w-7 cursor-pointer items-center justify-center rounded px-1.5 text-ink-secondary hover:bg-subtle hover:text-ink aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
            >
              <Redo2 className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          {/* 扩展截屏动作声明槽位（Spec 13D ext-file 一键快传等零重构接入；空槽零假占位） */}
          {captureActions.length > 0 ? (
            <>
              <span
                role="separator"
                aria-orientation="vertical"
                className="mx-0.5 h-5 border-l border-border"
              />
              <div role="group" aria-label="扩展动作" className="flex items-center gap-1">
                {captureActions.map((slot) => (
                  <button
                    key={slot.id}
                    type="button"
                    data-testid={`capture-ext-action-${slot.id}`}
                    aria-disabled={busy}
                    onClick={() => {
                      if (!busy) void handleRunExtensionAction(slot);
                    }}
                    className="inline-flex min-h-7 cursor-pointer items-center gap-1 rounded bg-brand-soft px-2 text-xs font-medium text-brand hover:opacity-90"
                  >
                    <span>{slot.label}</span>
                  </button>
                ))}
              </div>
            </>
          ) : null}

          <span role="separator" aria-orientation="vertical" className="mx-0.5 h-5 border-l border-border" />

          {/* 原生输出操作：另存 PNG / 取消 / 复制进剪贴板 */}
          <div role="group" aria-label="输出操作" className="flex items-center gap-1">
            <button
              type="button"
              data-testid="capture-save-btn"
              aria-label="另存为 PNG"
              aria-disabled={busy}
              title="另存为 PNG 文件"
              onClick={() => {
                if (!busy) void handleSaveAsPng();
              }}
              className="inline-flex min-h-7 cursor-pointer items-center gap-1 rounded border border-border bg-canvas px-2 text-xs font-medium text-ink hover:bg-subtle"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>另存 PNG</span>
            </button>

            <button
              type="button"
              data-testid="capture-cancel-btn"
              aria-label="取消截屏"
              title="取消并释放帧内存 (Esc)"
              onClick={() => void handleCancel()}
              className="inline-flex min-h-7 min-w-7 cursor-pointer items-center justify-center rounded text-ink-secondary hover:bg-danger-soft hover:text-danger"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>

            <button
              type="button"
              data-testid="capture-copy-btn"
              aria-label="复制到剪贴板"
              aria-disabled={busy}
              title="复制到系统剪贴板 (Enter)"
              onClick={() => {
                if (!busy) void handleCopyToClipboard();
              }}
              className="inline-flex min-h-7 cursor-pointer items-center gap-1 rounded bg-brand px-2.5 text-xs font-medium text-white hover:opacity-95"
            >
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
              <span>复制</span>
            </button>
          </div>
        </div>
      ) : null}

      {/* 工具栏外部独立实时播报区（无障碍反馈） */}
      <p role="status" data-testid="capture-live-status" className="sr-only">
        {statusMessage}
      </p>
    </div>
  );
}
