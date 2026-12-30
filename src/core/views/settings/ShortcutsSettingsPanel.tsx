import {
  AlertTriangle,
  CheckCircle2,
  Keyboard,
  RotateCcw,
  ShieldAlert,
} from 'lucide-react';
import { useEffect, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { toast } from 'sonner';
import {
  listGlobalShortcuts,
  normalizeDesktopApiError,
  rebindGlobalShortcut,
  resetGlobalShortcuts,
  type ShortcutAction,
  type ShortcutBindingVO,
} from '@/bridge';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';

/**
 * 设置中心「全局快捷键」分栏：
 * 可视化展示 3 组全局热键系统注册态（`registered | conflict | unsupported`），
 * 支持按键录制改绑、重复键/系统冲突预检、一键恢复默认，并附窗口内常用快捷键速查表。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const MODIFIER_KEYS = new Set(['Control', 'Alt', 'Shift', 'Meta']);

function formatRecordedAccelerator(event: ReactKeyboardEvent<HTMLButtonElement>): string | null {
  if (MODIFIER_KEYS.has(event.key)) {
    return null;
  }
  const parts: string[] = [];
  if (event.ctrlKey) parts.push('Ctrl');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  if (event.metaKey) parts.push('Super');
  if (parts.length === 0) {
    return null;
  }

  let mainKey: string;
  if (event.code === 'Space' || event.key === ' ') {
    mainKey = 'Space';
  } else if (/^Key([A-Z])$/.test(event.code)) {
    mainKey = event.code.slice(3);
  } else if (/^Digit([0-9])$/.test(event.code)) {
    mainKey = event.code.slice(5);
  } else if (/^F([1-9]|1[0-2])$/i.test(event.key)) {
    mainKey = event.key.toUpperCase();
  } else if (event.key.length === 1 && /^[a-zA-Z0-9]$/.test(event.key)) {
    mainKey = event.key.toUpperCase();
  } else {
    return null;
  }

  parts.push(mainKey);
  return parts.join('+');
}

export function ShortcutsSettingsPanel() {
  const runtimeMode = useShellStore((s) => s.runtimeMode);
  const [bindings, setBindings] = useState<ShortcutBindingVO[]>([]);
  const [recordingAction, setRecordingAction] = useState<ShortcutAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void listGlobalShortcuts()
      .then((rows) => {
        if (!cancelled) {
          setBindings(rows);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setErrorMsg(normalizeDesktopApiError(err).msg);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleRecordKeyDown = async (
    action: ShortcutAction,
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ) => {
    event.preventDefault();
    event.stopPropagation();

    if (event.key === 'Escape') {
      setRecordingAction(null);
      return;
    }

    const accelerator = formatRecordedAccelerator(event);
    if (!accelerator) {
      return;
    }

    setErrorMsg(null);
    setBusy(true);
    try {
      const updated = await rebindGlobalShortcut(action, accelerator);
      setBindings(updated);
      setRecordingAction(null);
      toast.success(`已改绑全局快捷键为 ${accelerator}`);
    } catch (err) {
      setErrorMsg(normalizeDesktopApiError(err).msg);
      setRecordingAction(null);
    } finally {
      setBusy(false);
    }
  };

  const handleResetDefaults = async () => {
    setErrorMsg(null);
    setBusy(true);
    try {
      const updated = await resetGlobalShortcuts();
      setBindings(updated);
      toast.success('已一键恢复全部默认全局快捷键');
    } catch (err) {
      setErrorMsg(normalizeDesktopApiError(err).msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-ink">
            <Keyboard className="h-4 w-4 text-brand" aria-hidden="true" />
            <span>3 组系统级全局快捷键</span>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="shortcuts-reset-btn"
            disabled={busy || runtimeMode !== 'tauri'}
            onClick={() => void handleResetDefaults()}
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>一键恢复默认</span>
          </Button>
        </div>

        <p className="mb-3 text-[11px] leading-relaxed text-ink-secondary">
          应用启动时逐条非阻断注册，单条热键冲突不会影响其余快捷键与工作台启动；点击右侧按键胶囊后直接按下新的组合键即可完成改绑（按 Esc 取消录制）。
        </p>

        {errorMsg ? (
          <div
            role="alert"
            data-testid="shortcuts-error-banner"
            className="mb-3 flex items-start gap-2 rounded-[var(--solid-desktop-radius-md)] border border-danger/40 bg-danger-soft px-3 py-2 text-xs text-danger"
          >
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        <div className="flex flex-col gap-2.5">
          {bindings.map((item) => {
            const recording = recordingAction === item.action;
            return (
              <div
                key={item.action}
                data-testid={`shortcut-row-${item.action}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-3 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-ink">
                    <span>{item.label}</span>
                    <span
                      data-testid={`shortcut-status-${item.action}`}
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                        item.status === 'registered'
                          ? 'bg-brand-soft text-brand'
                          : item.status === 'conflict'
                            ? 'bg-danger-soft text-danger'
                            : 'bg-warning-soft text-warning'
                      }`}
                    >
                      {item.status === 'registered' ? (
                        <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                      ) : (
                        <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                      )}
                      <span>
                        {item.status === 'registered'
                          ? '已注册'
                          : item.status === 'conflict'
                            ? '热键冲突'
                            : '当前环境不支持'}
                      </span>
                    </span>
                  </div>
                  {item.statusMessage ? (
                    <p className="mt-1 text-[11px] text-ink-secondary">{item.statusMessage}</p>
                  ) : (
                    <p className="mt-0.5 font-mono text-[10px] text-ink-muted">
                      默认：{item.defaultAccelerator}
                    </p>
                  )}
                </div>

                <button
                  type="button"
                  data-testid={`shortcut-record-${item.action}`}
                  disabled={busy || runtimeMode !== 'tauri'}
                  onClick={() => setRecordingAction(recording ? null : item.action)}
                  onKeyDown={(e) => {
                    if (recording) {
                      void handleRecordKeyDown(item.action, e);
                    }
                  }}
                  className={`min-w-[136px] cursor-pointer rounded-[var(--solid-desktop-radius-md)] border px-3 py-1.5 font-mono text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                    recording
                      ? 'border-brand bg-brand text-white'
                      : 'border-border bg-surface text-ink hover:border-brand'
                  }`}
                >
                  {recording ? '请按下新组合键…' : item.accelerator}
                </button>
              </div>
            );
          })}
        </div>
      </section>

      <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
        <h2 className="mb-2.5 text-xs font-semibold text-ink">主窗口内固定快捷键</h2>
        <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
          {[
            ['Cmd / Ctrl + K', '呼出 / 隐藏 Spotlight 命令面板'],
            ['Cmd / Ctrl + 1 ~ 7', '按左侧导航轨顺位瞬时切换视图'],
            ['Cmd / Ctrl + Shift + L', '立即锁定工作台（已启用 6 位 PIN）'],
            ['Cmd / Ctrl + ,', '直达系统设置中心'],
          ].map(([keys, desc]) => (
            <div
              key={keys}
              className="flex items-center justify-between gap-2 rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2"
            >
              <dt className="font-mono text-[11px] font-medium text-ink">{keys}</dt>
              <dd className="text-[11px] text-ink-secondary">{desc}</dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}
