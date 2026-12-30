import { useMemo } from 'react';
import { encode } from 'uqr';

/**
 * 纯前端零外网、零 HTML 注入风险的离线 SVG 二维码组件（基于 `uqr` 矩阵直绘）。
 * 专用于 MFA 强制首绑本地离线渲染 `otpauth://totp/...` 二维码，严禁将密钥发往任何第三方二维码服务。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface OfflineQrCodeProps {
  value: string;
  size?: number;
  label?: string;
}

export function OfflineQrCode({
  value,
  size = 184,
  label = 'MFA 认证器绑定二维码',
}: OfflineQrCodeProps) {
  const matrix = useMemo(() => {
    if (!value) {
      return null;
    }
    return encode(value, { ecc: 'M', border: 2 });
  }, [value]);

  if (!matrix) {
    return null;
  }

  const pathCommands: string[] = [];
  for (let row = 0; row < matrix.size; row += 1) {
    const line = matrix.data[row];
    if (!line) continue;
    for (let col = 0; col < matrix.size; col += 1) {
      if (line[col]) {
        pathCommands.push(`M${col},${row}h1v1h-1z`);
      }
    }
  }

  return (
    <div className="inline-flex rounded-[var(--solid-desktop-radius-md)] border border-border bg-white p-2 shadow-xs">
      <svg
        data-testid="mfa-offline-qr"
        role="img"
        aria-label={label}
        width={size}
        height={size}
        viewBox={`0 0 ${matrix.size} ${matrix.size}`}
        shapeRendering="crispEdges"
      >
        <rect width={matrix.size} height={matrix.size} fill="#FFFFFF" />
        <path d={pathCommands.join('')} fill="#0F172A" />
      </svg>
    </div>
  );
}
