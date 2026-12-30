import { useEffect } from 'react';
import { SOLID_EVENTS, useTauriEvent, type ShellSnapshot } from '@/bridge';
import { SolidBrandMark } from '@/core/components/SolidBrandMark';
import { translate, type MessageKey } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';

/**
 * 单前端 Bundle 多窗口（Hash 路由）辅助窗口预留骨架。
 * 为 `#/spotlight`、`#/tray-popover`、`#/capture-overlay` 提供 Rust 状态实时同步与最小安全渲染容器，
 * 供后续托盘、命令面板与截屏标注切片直接挂载完整交互。
 *
 * @author Ateng
 * @since 2026-12-30
 */

function AuxiliaryWindowFrame({ messageKey }: { messageKey: MessageKey }) {
  const effectiveLocale = useShellStore((s) => s.effectiveLocale);
  const hydrateFromHost = useShellStore((s) => s.hydrateFromHost);
  const applyHostSnapshot = useShellStore((s) => s.applyHostSnapshot);

  useEffect(() => {
    void hydrateFromHost();
  }, [hydrateFromHost]);

  useTauriEvent<ShellSnapshot>(SOLID_EVENTS.STATE_CHANGED, (snapshot) => {
    applyHostSnapshot(snapshot);
  });

  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-2.5 bg-surface p-4 text-center text-ink">
      <SolidBrandMark size={24} />
      <p className="text-xs font-medium text-ink-regular">
        {translate(effectiveLocale, messageKey)}
      </p>
    </div>
  );
}

export function SpotlightPlaceholderView() {
  return <AuxiliaryWindowFrame messageKey="window.spotlightPlaceholder" />;
}

export function TrayPopoverPlaceholderView() {
  return <AuxiliaryWindowFrame messageKey="window.trayPlaceholder" />;
}

export function CaptureOverlayPlaceholderView() {
  return <AuxiliaryWindowFrame messageKey="window.capturePlaceholder" />;
}
