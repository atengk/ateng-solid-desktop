import { Copy, Minus, Square, X } from 'lucide-react';
import {
  closeCurrentWindow,
  minimizeCurrentWindow,
  toggleMaximizeCurrentWindow,
} from '@/bridge';
import type { ExtensionTopBarWidgetSlot } from '@/app/extension-wiring';
import { SolidBrandMark } from '@/core/components/SolidBrandMark';
import { BRAND_CONFIG } from '@/core/config/brand';
import { translate } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';

/**
 * 42px 跨平台原生风格标题栏：
 * - macOS 启用原生 `titleBarStyle: "Overlay"`，左侧保留 76px 真交通灯安全距，严禁前端假绘圆点；
 * - Windows / Linux 采用无边框自定义标题栏并提供右侧最小化 / 最大化还原 / 关闭窗口控制键。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface TitleBarProps {
  topBarWidgets: readonly ExtensionTopBarWidgetSlot[];
  activeExtensionCount: number;
}

export function TitleBar({ topBarWidgets, activeExtensionCount }: TitleBarProps) {
  const platform = useShellStore((s) => s.platform);
  const runtimeMode = useShellStore((s) => s.runtimeMode);
  const isMaximized = useShellStore((s) => s.isMaximized);
  const setIsMaximized = useShellStore((s) => s.setIsMaximized);
  const locale = useShellStore((s) => s.effectiveLocale);

  const isMac = platform === 'macos';
  const showWindowControls = !isMac && runtimeMode === 'tauri';

  const handleToggleMaximize = async () => {
    const next = await toggleMaximizeCurrentWindow();
    setIsMaximized(next);
  };

  return (
    <header
      data-testid="desktop-titlebar"
      data-tauri-drag-region
      className="flex h-[42px] shrink-0 items-center justify-between border-b border-border bg-surface px-3 select-none"
    >
      {/* 左侧：macOS 真交通灯 76px 安全距 + 品牌主标与运行态徽章 */}
      <div
        data-tauri-drag-region
        className={`flex min-w-0 items-center gap-2.5 ${isMac && runtimeMode === 'tauri' ? 'pl-[76px]' : ''}`}
      >
        <div className="flex items-center gap-2 text-ink">
          <SolidBrandMark size={18} />
          <span className="truncate text-[13px] font-semibold tracking-tight">
            {BRAND_CONFIG.shortName}
          </span>
        </div>

        <span
          data-testid="runtime-mode-pill"
          className="inline-flex items-center rounded-full border border-border bg-canvas px-2 py-0.5 text-[11px] font-medium text-ink-secondary"
        >
          {runtimeMode === 'tauri'
            ? translate(locale, 'titlebar.tauriNative')
            : translate(locale, 'titlebar.browserPreview')}
        </span>

        <span
          data-testid="extension-mode-pill"
          className="inline-flex items-center rounded-full bg-brand-soft px-2 py-0.5 text-[11px] font-medium text-brand tabular-nums"
        >
          {activeExtensionCount === 0
            ? translate(locale, 'titlebar.pureKernelBadge')
            : `${translate(locale, 'titlebar.extensionsCount')} ${activeExtensionCount}`}
        </span>
      </div>

      {/* 右侧：扩展顶栏微标槽位 + Windows/Linux 原生窗口控制键 */}
      <div className="flex items-center gap-1">
        {topBarWidgets.map((widget) => {
          const WidgetComp = widget.component;
          return <WidgetComp key={widget.id} />;
        })}

        {showWindowControls && (
          <div
            data-testid="window-controls"
            className="ml-2 flex items-center border-l border-border-light pl-2"
          >
            <button
              type="button"
              aria-label={translate(locale, 'titlebar.minimize')}
              onClick={() => void minimizeCurrentWindow()}
              className="inline-flex h-7 w-8 cursor-pointer items-center justify-center rounded-[4px] text-ink-secondary transition-colors hover:bg-subtle hover:text-ink"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label={
                isMaximized
                  ? translate(locale, 'titlebar.restore')
                  : translate(locale, 'titlebar.maximize')
              }
              onClick={() => void handleToggleMaximize()}
              className="inline-flex h-7 w-8 cursor-pointer items-center justify-center rounded-[4px] text-ink-secondary transition-colors hover:bg-subtle hover:text-ink"
            >
              {isMaximized ? (
                <Copy className="h-3 w-3" />
              ) : (
                <Square className="h-3 w-3" />
              )}
            </button>
            <button
              type="button"
              aria-label={translate(locale, 'titlebar.close')}
              onClick={() => void closeCurrentWindow()}
              className="inline-flex h-7 w-8 cursor-pointer items-center justify-center rounded-[4px] text-ink-secondary transition-colors hover:bg-danger hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
