import { Lock } from 'lucide-react';
import { useEffect } from 'react';
import { SOLID_EVENTS, useTauriEvent, type ShellSnapshot } from '@/bridge';
import { SolidBrandMark } from '@/core/components/SolidBrandMark';
import { translate, type MessageKey } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';

/**
 * 单前端 Bundle 多窗口（Hash 路由）辅助窗口预留骨架。
 * 为 `#/spotlight`、`#/tray-popover`、`#/capture-overlay` 提供 Rust 状态实时同步与锁屏防窥遮蔽。
 *
 * @author Ateng
 * @since 2026-12-30
 */

function AuxiliaryWindowFrame({ messageKey }: { messageKey: MessageKey }) {
  const effectiveLocale = useShellStore((s) => s.effectiveLocale);
  const pinLocked = useShellStore((s) => s.pinLocked);
  const hydrateFromHost = useShellStore((s) => s.hydrateFromHost);
  const applyHostSnapshot = useShellStore((s) => s.applyHostSnapshot);

  useEffect(() => {
    void hydrateFromHost();
  }, [hydrateFromHost]);

  useTauriEvent<ShellSnapshot>(SOLID_EVENTS.STATE_CHANGED, (snapshot) => {
    applyHostSnapshot(snapshot);
  });

  if (pinLocked) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-surface p-4 text-center text-ink">
        <Lock className="h-5 w-5 text-brand" aria-hidden="true" />
        <p className="text-xs font-medium text-ink-secondary">
          工作台处于锁屏保护状态，请在主窗口输入 6 位 PIN 解锁。
        </p>
      </div>
    );
  }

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
