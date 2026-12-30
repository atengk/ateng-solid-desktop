import { useState } from 'react';
import { BRAND_CONFIG, type BrandMarkMode } from '@/core/config/brand';
import { cn } from '@/core/utils/cn';

/**
 * 零外部图片依赖的品牌主标组件（三阶精密基座矢量图形）。
 * 完整支持 `default`（内置 SVG）/ `monogram`（首字母徽标）/ `custom`（自定义图，加载失败自动降级 monogram）三态。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface SolidBrandMarkProps {
  size?: number;
  mode?: BrandMarkMode;
  customLogoSrc?: string;
  shortName?: string;
  className?: string;
}

function resolveMonogram(shortName: string): string {
  const trimmed = shortName.trim();
  if (!trimmed) {
    return 'S';
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length >= 2) {
    return `${tokens[0]?.[0] ?? ''}${tokens[1]?.[0] ?? ''}`.toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}

export function SolidBrandMark({
  size = 20,
  mode = BRAND_CONFIG.markMode,
  customLogoSrc = BRAND_CONFIG.customLogoSrc,
  shortName = BRAND_CONFIG.shortName,
  className,
}: SolidBrandMarkProps) {
  const [imgError, setImgError] = useState(false);

  const effectiveMode: BrandMarkMode =
    mode === 'custom' && (!customLogoSrc || imgError) ? 'monogram' : mode;

  if (effectiveMode === 'custom') {
    return (
      <img
        src={customLogoSrc}
        alt={shortName}
        width={size}
        height={size}
        onError={() => setImgError(true)}
        className={cn('shrink-0 rounded-[4px] object-contain', className)}
      />
    );
  }

  if (effectiveMode === 'monogram') {
    return (
      <span
        data-testid="brand-mark-monogram"
        aria-hidden="true"
        style={{ width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.45)) }}
        className={cn(
          'inline-flex shrink-0 items-center justify-center rounded-[5px] bg-brand font-bold tracking-tight text-brand-ink',
          className,
        )}
      >
        {resolveMonogram(shortName)}
      </span>
    );
  }

  return (
    <svg
      data-testid="brand-mark-default"
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={cn('shrink-0 text-brand', className)}
    >
      <path d="M11 5H24L21 10H8L11 5Z" fill="currentColor" />
      <path d="M9 13.5H26L23 18.5H6L9 13.5Z" fill="currentColor" fillOpacity="0.8" />
      <path d="M7 22H28L25 27H4L7 22Z" fill="currentColor" fillOpacity="0.62" />
    </svg>
  );
}
