import { FileCheck2, Printer } from 'lucide-react';
import { useNavigate } from 'react-router';
import { hasRequiredPermissions } from '@/app/extension-wiring';
import { useShellStore } from '@/core/state/shell-store';

/**
 * 挂载于今日聚焦首页的 `ext-document` 快捷摘要卡（受 `ext:document:{record:query,template:render,govern:execute}` 门控）。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export function ExtDocumentFocusCard() {
  const navigate = useNavigate();
  const userPermissions = useShellStore((s) => s.userPermissions);

  const canQuery = hasRequiredPermissions(userPermissions, ['ext:document:record:query']);
  const canRender = hasRequiredPermissions(userPermissions, ['ext:document:template:render']);

  return (
    <div
      data-testid="ext-document-focus-card"
      className="flex flex-col justify-between rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4"
    >
      <div className="flex items-center gap-2">
        <div className="flex h-8 w-8 items-center justify-center rounded-[var(--solid-desktop-radius-md)] bg-brand-soft text-brand">
          <Printer className="h-4 w-4" aria-hidden="true" />
        </div>
        <div>
          <h3 className="text-xs font-semibold text-ink">文档与打印</h3>
          <p className="text-[11px] text-ink-secondary">套打预览、水印盖章与本机原生直打</p>
        </div>
      </div>

      <p className="my-3 text-[11px] leading-relaxed text-ink-secondary">
        支持模板单条套打、零凭据 PDF 分页预览，以及前置额度防重准入的零外挂本机直打。
      </p>

      <div className="flex items-center gap-2">
        {canQuery ? (
          <button
            type="button"
            onClick={() => void navigate('/main/document?tab=records')}
            className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-brand hover:underline"
          >
            <FileCheck2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>记录与直打</span>
          </button>
        ) : null}
        {canRender ? (
          <button
            type="button"
            onClick={() => void navigate('/main/document?tab=render')}
            className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-canvas px-2 py-1 text-[11px] font-medium text-ink-secondary hover:bg-subtle hover:text-ink"
          >
            <span>立即套打</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
