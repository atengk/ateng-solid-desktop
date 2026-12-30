import {
  AlertTriangle,
  Laptop,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useId, useState } from 'react';
import { toast } from 'sonner';
import {
  listMyDesktopDevices,
  normalizeDesktopApiError,
  wipeMyDesktopDevice,
  type DesktopDeviceVO,
} from '@/bridge';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';

/**
 * 嵌入设置中心「账号与设备」页的 `ext-desktop` 历史桌面终端与遗失自助擦除面板。
 *
 * 严格对齐后端契约：
 * - `GET /admin/ext/desktop/devices/my`：拉取本人在归属租户下的全部历史登记桌面终端（含离线设备）；
 * - `POST /admin/ext/desktop/devices/my/{id}/wipe`：对遗失的其他设备发起自助远程擦除，
 *   严格禁用 `currentDevice === true` 的本机行与已 `WIPED` 终态行防止误擦。
 *
 * @author Ateng
 * @since 2026-12-30
 */

function renderTrustStatusBadge(status: string) {
  switch (status) {
    case 'ACTIVE':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-brand-soft px-2 py-0.5 text-[10px] font-medium text-brand">
          <ShieldCheck className="h-3 w-3" aria-hidden="true" />
          <span>受信任</span>
        </span>
      );
    case 'REVOKED':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-[10px] font-medium text-warning">
          <ShieldAlert className="h-3 w-3" aria-hidden="true" />
          <span>已吊销</span>
        </span>
      );
    case 'WIPE_PENDING':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-danger-soft px-2 py-0.5 text-[10px] font-medium text-danger">
          <AlertTriangle className="h-3 w-3" aria-hidden="true" />
          <span>待擦除</span>
        </span>
      );
    case 'WIPED':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-2 py-0.5 text-[10px] font-medium text-ink-muted">
          <ShieldX className="h-3 w-3" aria-hidden="true" />
          <span>已擦除</span>
        </span>
      );
    default:
      return <span className="font-mono text-[10px] text-ink-muted">{status}</span>;
  }
}

export function ExtDesktopMyDevicesPanel() {
  const captionId = useId();
  const authStatus = useShellStore((s) => s.authStatus);

  const [devices, setDevices] = useState<DesktopDeviceVO[]>([]);
  const [loading, setLoading] = useState(false);
  const [wipingId, setWipingId] = useState<string | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<DesktopDeviceVO | null>(null);
  const [wipeReason, setWipeReason] = useState('设备遗失，员工自助发起远程安全擦除');

  const fetchDevices = useCallback(async () => {
    if (authStatus !== 'authenticated') {
      return;
    }
    setLoading(true);
    try {
      const rows = await listMyDesktopDevices();
      setDevices(rows);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setLoading(false);
    }
  }, [authStatus]);

  useEffect(() => {
    if (authStatus !== 'authenticated') {
      return;
    }
    let cancelled = false;
    void listMyDesktopDevices()
      .then((rows) => {
        if (!cancelled) {
          setDevices(rows);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          toast.error(normalizeDesktopApiError(err).msg);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [authStatus]);

  const handleConfirmWipe = async () => {
    if (!confirmTarget) return;
    if (confirmTarget.currentDevice) {
      toast.warning('禁止对当前正在操作的本机设备发起远程擦除（129008）');
      setConfirmTarget(null);
      return;
    }
    setWipingId(confirmTarget.id);
    try {
      const updated = await wipeMyDesktopDevice(confirmTarget.id, wipeReason);
      setDevices((prev) =>
        prev.map((item) => (item.id === updated.id ? { ...item, ...updated } : item)),
      );
      toast.success(`已向设备「${confirmTarget.deviceName || confirmTarget.deviceId}」下发远程擦除指令`);
      setConfirmTarget(null);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    } finally {
      setWipingId(null);
    }
  };

  return (
    <section
      data-testid="ext-desktop-my-devices-section"
      className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold text-ink">
            <Laptop className="h-4 w-4 text-brand" aria-hidden="true" />
            <span>我的历史桌面终端与遗失自助擦除</span>
          </div>
          <p className="mt-0.5 text-[11px] text-ink-muted">
            覆盖本人历史登录过的全部桌面端（含当前离线设备）；如办公电脑遗失，可远程下发擦除指令粉碎离线隔离库。
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={loading || authStatus === 'offline'}
          onClick={() => void fetchDevices()}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>刷新台账</span>
        </Button>
      </div>

      {confirmTarget ? (
        <div
          role="alertdialog"
          aria-label="确认远程安全擦除"
          data-testid="ext-desktop-wipe-confirm-box"
          className="mb-3 rounded-[var(--solid-desktop-radius-md)] border border-danger/40 bg-danger-soft p-3 text-xs"
        >
          <div className="font-semibold text-danger">
            确认对设备「{confirmTarget.deviceName || confirmTarget.deviceId}」发起远程安全擦除？
          </div>
          <p className="mt-1 text-[11px] text-ink-regular">
            目标设备一旦联网或收到 401，将立即物理粉碎该账号的本地离线隔离库、PIN 与防伪凭据并自动退登。
          </p>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              type="text"
              aria-label="远程擦除原因"
              maxLength={200}
              value={wipeReason}
              onChange={(e) => setWipeReason(e.target.value)}
              className="h-8 min-w-0 flex-1 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 text-xs text-ink outline-none focus:border-danger"
            />
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setConfirmTarget(null)}
              >
                取消
              </Button>
              <Button
                type="button"
                variant="danger"
                size="sm"
                data-testid="ext-desktop-confirm-wipe-btn"
                disabled={wipingId === confirmTarget.id}
                onClick={() => void handleConfirmWipe()}
              >
                {wipingId === confirmTarget.id ? '下发中…' : '确认下发擦除'}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      <div
        tabIndex={0}
        role="region"
        aria-labelledby={captionId}
        className="overflow-x-auto rounded-[var(--solid-desktop-radius-md)] border border-border-muted"
      >
        <table className="w-full border-collapse text-left text-xs">
          <caption id={captionId} className="sr-only">
            员工本人历史登记桌面终端列表
          </caption>
          <thead className="bg-subtle text-[11px] text-ink-secondary">
            <tr>
              <th scope="col" className="px-3 py-2 font-medium">
                设备名称与系统
              </th>
              <th scope="col" className="px-3 py-2 font-medium">
                客户端版本
              </th>
              <th scope="col" className="px-3 py-2 font-medium">
                信任状态
              </th>
              <th scope="col" className="px-3 py-2 font-medium">
                最近心跳 / IP
              </th>
              <th scope="col" className="px-3 py-2 text-right font-medium">
                操作
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border-muted bg-surface">
            {devices.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-3 py-5 text-center text-ink-muted">
                  {authStatus === 'offline'
                    ? '离线模式下无法拉取云端历史桌面终端台账'
                    : loading
                      ? '正在加载历史桌面终端…'
                      : '暂无历史登记桌面终端记录'}
                </td>
              </tr>
            ) : (
              devices.map((device) => {
                const cannotWipe =
                  device.currentDevice ||
                  device.trustStatus === 'WIPED' ||
                  device.trustStatus === 'WIPE_PENDING' ||
                  authStatus === 'offline';
                return (
                  <tr key={device.id} data-testid={`desktop-device-row-${device.id}`}>
                    <th scope="row" className="px-3 py-2 font-medium text-ink">
                      <div className="flex items-center gap-1.5">
                        <span>{device.deviceName || device.deviceId}</span>
                        {device.currentDevice ? (
                          <span
                            data-testid={`desktop-device-current-badge-${device.id}`}
                            className="rounded bg-brand-soft px-1.5 py-0.5 text-[10px] font-semibold text-brand"
                          >
                            当前本机
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-0.5 font-mono text-[10px] font-normal text-ink-muted">
                        {device.osType}
                        {device.osVersion ? ` ${device.osVersion}` : ''} · {device.arch || '-'} ·{' '}
                        {device.deviceId}
                      </div>
                    </th>
                    <td className="px-3 py-2 font-mono text-[11px] text-ink-secondary">
                      v{device.appVersion || '-'}
                      {device.channel ? ` (${device.channel})` : ''}
                    </td>
                    <td className="px-3 py-2">{renderTrustStatusBadge(device.trustStatus)}</td>
                    <td className="px-3 py-2 font-mono text-[11px] text-ink-muted">
                      <div>{device.lastHeartbeatTime || '-'}</div>
                      {device.lastIp ? <div>{device.lastIp}</div> : null}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <Button
                        type="button"
                        variant={device.currentDevice ? 'ghost' : 'danger'}
                        size="sm"
                        data-testid={`desktop-device-wipe-btn-${device.id}`}
                        disabled={cannotWipe || wipingId === device.id}
                        title={
                          device.currentDevice
                            ? '禁止自擦当前正在操作的本机设备'
                            : device.trustStatus === 'WIPED'
                              ? '该设备已完成擦除'
                              : device.trustStatus === 'WIPE_PENDING'
                                ? '已下发擦除指令，等待终端回执'
                                : '下发远程安全擦除指令'
                        }
                        onClick={() => setConfirmTarget(device)}
                      >
                        <Trash2 className="h-3 w-3" aria-hidden="true" />
                        <span>
                          {device.currentDevice
                            ? '当前本机'
                            : device.trustStatus === 'WIPED'
                              ? '已擦除'
                              : device.trustStatus === 'WIPE_PENDING'
                                ? '待擦除'
                                : '远程擦除'}
                        </span>
                      </Button>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
