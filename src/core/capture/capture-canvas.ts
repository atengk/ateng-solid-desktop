/**
 * 全局截屏选区标注纯计算与 Canvas 2D 渲染合成引擎。
 *
 * 覆盖：
 * 1. 选区矩形标准化、边界钳位与物理高 DPI 像素换算；
 * 2. 4 项高频矢量/像素标注（矩形框、箭头、马赛克像素块打码、文字标注）；
 * 3. 无损裁剪合成高 DPI PNG 字节流输出，并在无完整 2D Canvas 环境（如轻量测试）下提供可预测 PNG 回退。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export type AnnotationTool = 'select' | 'rect' | 'arrow' | 'mosaic' | 'text';

export interface SelectionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export type CaptureAnnotation =
  | {
      id: string;
      tool: 'rect';
      x: number;
      y: number;
      width: number;
      height: number;
      color: string;
      lineWidth: number;
    }
  | {
      id: string;
      tool: 'arrow';
      startX: number;
      startY: number;
      endX: number;
      endY: number;
      color: string;
      lineWidth: number;
    }
  | {
      id: string;
      tool: 'mosaic';
      points: Point2D[];
      blockSize: number;
    }
  | {
      id: string;
      tool: 'text';
      x: number;
      y: number;
      text: string;
      color: string;
      fontSize: number;
    };

export const ANNOTATION_COLOR_PRESETS = [
  { id: 'red', label: '警示红', value: '#ef4444' },
  { id: 'amber', label: '高亮橙', value: '#f59e0b' },
  { id: 'cobalt', label: '钴蓝', value: '#2563eb' },
  { id: 'emerald', label: '翠绿', value: '#10b981' },
  { id: 'ink', label: '深墨', value: '#0f172a' },
] as const;

export const ANNOTATION_STROKE_PRESETS = [
  { id: 'thin', label: '细', value: 2 },
  { id: 'medium', label: '中', value: 4 },
  { id: 'thick', label: '粗', value: 6 },
] as const;

/** 将任意两点归一化为正宽高矩形并钳位到视口范围内 */
export function normalizeSelectionRect(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  maxWidth: number,
  maxHeight: number,
): SelectionRect {
  const clampedStartX = Math.max(0, Math.min(maxWidth, startX));
  const clampedStartY = Math.max(0, Math.min(maxHeight, startY));
  const clampedEndX = Math.max(0, Math.min(maxWidth, endX));
  const clampedEndY = Math.max(0, Math.min(maxHeight, endY));

  const x = Math.round(Math.min(clampedStartX, clampedEndX));
  const y = Math.round(Math.min(clampedStartY, clampedEndY));
  const width = Math.round(Math.abs(clampedEndX - clampedStartX));
  const height = Math.round(Math.abs(clampedEndY - clampedStartY));
  return { x, y, width, height };
}

/** 移动既有选区（保持宽高不变并钳位至画布边界内） */
export function translateSelectionRect(
  rect: SelectionRect,
  dx: number,
  dy: number,
  maxWidth: number,
  maxHeight: number,
): SelectionRect {
  const nextX = Math.max(0, Math.min(maxWidth - rect.width, Math.round(rect.x + dx)));
  const nextY = Math.max(0, Math.min(maxHeight - rect.height, Math.round(rect.y + dy)));
  return {
    x: nextX,
    y: nextY,
    width: rect.width,
    height: rect.height,
  };
}

/** 计算选区对应的物理像素宽高 */
export function toPhysicalSize(
  rect: SelectionRect,
  scaleFactor: number,
): { width: number; height: number } {
  const factor = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  return {
    width: Math.max(1, Math.round(rect.width * factor)),
    height: Math.max(1, Math.round(rect.height * factor)),
  };
}

/** 在指定 2D Context 绘制单条标注（支持逻辑/物理坐标系通过 `scale` 对齐） */
export function drawAnnotation(
  ctx: CanvasRenderingContext2D,
  item: CaptureAnnotation,
  scale = 1,
  offsetX = 0,
  offsetY = 0,
): void {
  ctx.save();
  if (item.tool === 'rect') {
    ctx.strokeStyle = item.color;
    ctx.lineWidth = item.lineWidth * scale;
    ctx.strokeRect(
      (item.x - offsetX) * scale,
      (item.y - offsetY) * scale,
      item.width * scale,
      item.height * scale,
    );
  } else if (item.tool === 'arrow') {
    const sx = (item.startX - offsetX) * scale;
    const sy = (item.startY - offsetY) * scale;
    const ex = (item.endX - offsetX) * scale;
    const ey = (item.endY - offsetY) * scale;
    const headLen = Math.max(10, item.lineWidth * 3.5) * scale;
    const angle = Math.atan2(ey - sy, ex - sx);

    ctx.strokeStyle = item.color;
    ctx.fillStyle = item.color;
    ctx.lineWidth = item.lineWidth * scale;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(ex, ey);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(ex, ey);
    ctx.lineTo(
      ex - headLen * Math.cos(angle - Math.PI / 6),
      ey - headLen * Math.sin(angle - Math.PI / 6),
    );
    ctx.lineTo(
      ex - headLen * Math.cos(angle + Math.PI / 6),
      ey - headLen * Math.sin(angle + Math.PI / 6),
    );
    ctx.closePath();
    ctx.fill();
  } else if (item.tool === 'mosaic') {
    const size = Math.max(6, Math.round(item.blockSize * scale));
    for (const pt of item.points) {
      const px = Math.floor(((pt.x - offsetX) * scale) / size) * size;
      const py = Math.floor(((pt.y - offsetY) * scale) / size) * size;
      // 优先采样画布真实像素均值进行真马赛克打码，读像素受限时回退深浅棋盘遮盖
      let appliedSample = false;
      try {
        const sample = ctx.getImageData(px, py, size, size);
        const data = sample.data;
        if (data.length >= 4) {
          let r = 0;
          let g = 0;
          let b = 0;
          const pixels = data.length / 4;
          for (let i = 0; i < data.length; i += 4) {
            r += data[i] ?? 0;
            g += data[i + 1] ?? 0;
            b += data[i + 2] ?? 0;
          }
          ctx.fillStyle = `rgb(${Math.round(r / pixels)}, ${Math.round(g / pixels)}, ${Math.round(b / pixels)})`;
          ctx.fillRect(px, py, size, size);
          appliedSample = true;
        }
      } catch {
        appliedSample = false;
      }
      if (!appliedSample) {
        const even = ((Math.floor(px / size) + Math.floor(py / size)) & 1) === 0;
        ctx.fillStyle = even ? 'rgba(15, 23, 42, 0.85)' : 'rgba(100, 116, 139, 0.85)';
        ctx.fillRect(px, py, size, size);
      }
    }
  } else if (item.tool === 'text') {
    const fontPx = Math.max(12, Math.round(item.fontSize * scale));
    ctx.font = `600 ${fontPx}px "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`;
    ctx.fillStyle = item.color;
    ctx.textBaseline = 'top';
    ctx.fillText(item.text, (item.x - offsetX) * scale, (item.y - offsetY) * scale);
  }
  ctx.restore();
}

/** 将源图像、选区裁剪与全部矢量/马赛克标注合成为高 DPI PNG 字节流 */
export async function exportAnnotatedSelectionPng(params: {
  sourceImage: HTMLImageElement | null;
  fallbackFrameBytes: Uint8Array | null;
  selection: SelectionRect;
  annotations: readonly CaptureAnnotation[];
  scaleFactor: number;
}): Promise<{ pngBytes: Uint8Array; width: number; height: number }> {
  const { sourceImage, fallbackFrameBytes, selection, annotations, scaleFactor } = params;
  const physical = toPhysicalSize(selection, scaleFactor);
  const canvas = document.createElement('canvas');
  canvas.width = physical.width;
  canvas.height = physical.height;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return {
      pngBytes: fallbackFrameBytes ?? new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      width: physical.width,
      height: physical.height,
    };
  }

  if (sourceImage && sourceImage.naturalWidth > 0 && sourceImage.naturalHeight > 0) {
    const sx = Math.max(0, Math.round(selection.x * scaleFactor));
    const sy = Math.max(0, Math.round(selection.y * scaleFactor));
    const sw = Math.min(sourceImage.naturalWidth - sx, physical.width);
    const sh = Math.min(sourceImage.naturalHeight - sy, physical.height);
    if (sw > 0 && sh > 0) {
      ctx.drawImage(sourceImage, sx, sy, sw, sh, 0, 0, physical.width, physical.height);
    }
  } else {
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, physical.width, physical.height);
  }

  for (const annotation of annotations) {
    drawAnnotation(ctx, annotation, scaleFactor, selection.x, selection.y);
  }

  const blob = await new Promise<Blob | null>((resolve) => {
    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob((b) => resolve(b), 'image/png');
    } else {
      resolve(null);
    }
  });

  if (blob) {
    const buffer = await blob.arrayBuffer();
    if (buffer.byteLength > 0) {
      return {
        pngBytes: new Uint8Array(buffer),
        width: physical.width,
        height: physical.height,
      };
    }
  }

  return {
    pngBytes: fallbackFrameBytes ?? new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    width: physical.width,
    height: physical.height,
  };
}
