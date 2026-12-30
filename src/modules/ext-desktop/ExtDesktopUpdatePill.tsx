import { ArrowUpCircle } from 'lucide-react';
import { useExtDesktopStore } from './ext-desktop-store';

/**
 * 顶栏低调克制的版本更新微标（仅在存在 `OPTIONAL` 可选新版本时展示，零打扰）。
 * 点击后唤起更新说明与下载/验签安装弹窗。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export function ExtDesktopUpdatePill() {
  const updatePolicy = useExtDesktopStore((s) => s.updatePolicy);
  const setUpdateModalOpen = useExtDesktopStore((s) => s.setUpdateModalOpen);

  if (!updatePolicy || updatePolicy.updateType !== 'OPTIONAL' || !updatePolicy.latestVersion) {
    return null;
  }

  return (
    <button
      type="button"
      data-testid="ext-desktop-update-pill"
      title={`发现新版本 v${updatePolicy.latestVersion}，点击查看更新详情`}
      onClick={() => setUpdateModalOpen(true)}
      className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-brand/30 bg-brand-soft px-2 text-[10px] font-semibold text-brand transition-opacity hover:opacity-90"
    >
      <ArrowUpCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="font-mono">v{updatePolicy.latestVersion}</span>
    </button>
  );
}
