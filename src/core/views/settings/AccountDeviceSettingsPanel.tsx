import {
  AlertTriangle,
  ExternalLink,
  Fingerprint,
  KeyRound,
  Laptop,
  LogOut,
  MonitorSmartphone,
  RefreshCw,
  UserRound,
} from 'lucide-react';
import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import type { ExtensionSettingsSectionSlot } from '@/app/extension-wiring';
import {
  fetchPersonalProfile,
  kickoutPersonalSession,
  listPersonalSessions,
  normalizeDesktopApiError,
  openSafeExternalUrl,
  type OnlineSessionVO,
  type PersonalProfileVO,
} from '@/bridge';
import { BRAND_CONFIG } from '@/core/config/brand';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';

/**
 * 设置中心「账号与设备」分栏：
 * 1. 消费 `GET /admin/auth/profile` 展示个人姓名、账号、部门、岗位、角色与归属租户摘要（详细资料与头像跳 Web 后台）；
 * 2. 消费 `PUT /admin/auth/password` 支持自助改密与 `passwordNeedsChange` 提醒，成功后自动清令牌退回登录页；
 * 3. 消费 `GET /admin/auth/profile/sessions` 与 `DELETE /admin/auth/profile/sessions/{sessionId}` 展示个人活跃终端，
 *    精准下线其他设备并阻止自踢当前会话（兜底处理 `101007`）；
 * 4. 展示持久化 `X-Device-Id` 并提供遇 `129011` 时的手动重置逃生按钮。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface AccountDeviceSettingsPanelProps {
  accountExtensions?: readonly ExtensionSettingsSectionSlot[];
}

export function AccountDeviceSettingsPanel({
  accountExtensions = [],
}: AccountDeviceSettingsPanelProps) {
  const sessionsCaptionId = useId();
  const currentUser = useShellStore((s) => s.currentUser);
  const authStatus = useShellStore((s) => s.authStatus);
  const deviceId = useShellStore((s) => s.deviceId);
  const profiles = useShellStore((s) => s.profiles);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const changePassword = useShellStore((s) => s.changePassword);
  const resetDeviceId = useShellStore((s) => s.resetDeviceId);
  const logout = useShellStore((s) => s.logout);

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;

  const [profileDetail, setProfileDetail] = useState<PersonalProfileVO | null>(null);
  const [sessions, setSessions] = useState<OnlineSessionVO[]>([]);
  const [loading, setLoading] = useState(false);
  const [kickingId, setKickingId] = useState<string | null>(null);

  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [pwdBusy, setPwdBusy] = useState(false);
  const [pwdError, setPwdError] = useState<string | null>(null);

  const loadAccountData = useCallback(async () => {
    if (authStatus !== 'authenticated') {
      return;
    }
    setLoading(true);
    try {
      const [detail, sessionList] = await Promise.all([
        fetchPersonalProfile().catch(() => null),
        listPersonalSessions().catch(() => []),
      ]);
      if (detail) {
        setProfileDetail(detail);
      }
      setSessions(sessionList);
    } finally {
      setLoading(false);
    }
  }, [authStatus]);

  useEffect(() => {
    if (authStatus !== 'authenticated') {
      return;
    }
    let cancelled = false;
    void Promise.all([
      fetchPersonalProfile().catch(() => null),
      listPersonalSessions().catch(() => []),
    ]).then(([detail, sessionList]) => {
      if (cancelled) return;
      if (detail) {
        setProfileDetail(detail);
      }
      setSessions(sessionList);
    });
    return () => {
      cancelled = true;
    };
  }, [authStatus]);

  const handleOpenWebProfile = async () => {
    const base = (activeProfile?.webAdminUrl || BRAND_CONFIG.defaultWebAdminUrl || '').trim();
    if (!base) {
      toast.info('尚未配置配套 Web 后台地址，请在连接配置中补充。');
      return;
    }
    try {
      await openSafeExternalUrl(`${base.replace(/\/+$/, '')}/profile`);
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const handlePasswordSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setPwdError(null);
    if (newPassword.length < 8) {
      setPwdError('新密码长度至少为 8 位');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwdError('两次输入的新密码不一致');
      return;
    }
    setPwdBusy(true);
    try {
      await changePassword(oldPassword, newPassword);
      setOldPassword('');
      setNewPassword('');
      setConfirmPassword('');
      toast.success('密码修改成功，已清理本机会话，请使用新密码重新登录');
    } catch (err) {
      setPwdError(normalizeDesktopApiError(err).msg);
    } finally {
      setPwdBusy(false);
    }
  };

  const handleKickoutSession = async (session: OnlineSessionVO) => {
    if (session.currentSession) {
      toast.warning('当前会话正在使用中，无法强退自身设备（101007）');
      return;
    }
    setKickingId(session.sessionId);
    try {
      await kickoutPersonalSession(session.sessionId);
      setSessions((prev) => prev.filter((item) => item.sessionId !== session.sessionId));
      toast.success('已精准下线目标在线终端');
    } catch (err) {
      const apiErr = normalizeDesktopApiError(err);
      if (apiErr.code === 101007) {
        toast.warning('当前会话正在使用中，不可强退自身会话（101007）');
      } else {
        toast.error(apiErr.msg);
      }
    } finally {
      setKickingId(null);
    }
  };

  const handleResetDeviceId = async () => {
    try {
      await resetDeviceId();
      toast.success('已重新生成本机持久终端指纹 (X-Device-Id)');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const needsPasswordChange = Boolean(
    profileDetail?.passwordNeedsChange ?? currentUser?.passwordNeedsChange,
  );
  const displayName = profileDetail?.nickname || currentUser?.nickname || currentUser?.username || '-';
  const displayUsername = profileDetail?.username || currentUser?.username || '-';
  const displayTenant = profileDetail?.tenantName || currentUser?.tenantName || '默认租户';
  const displayRoles = profileDetail?.roles?.length
    ? profileDetail.roles
    : currentUser?.roles ?? [];

  return (
    <div className="flex flex-col gap-4">
      {needsPasswordChange ? (
        <div
          role="alert"
          data-testid="password-needs-change-banner"
          className="flex items-start gap-2.5 rounded-[var(--solid-desktop-radius-lg)] border border-warning/40 bg-warning-soft px-4 py-3 text-xs text-ink"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
          <span>
            您当前正在使用初始密码或管理员重置后的临时密码，请立即在下方完成自助修改密码（改密后本机将自动退回登录页）。
          </span>
        </div>
      ) : null}

      {/* 1. 个人资料摘要 */}
      <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-ink">
            <UserRound className="h-4 w-4 text-brand" aria-hidden="true" />
            <span>个人资料摘要</span>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void handleOpenWebProfile()}
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
              <span>在 Web 后台编辑资料与头像</span>
            </Button>
            <Button type="button" variant="danger" size="sm" onClick={() => void logout()}>
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              <span>退出登录</span>
            </Button>
          </div>
        </div>

        <dl className="grid grid-cols-1 gap-2.5 text-xs sm:grid-cols-2">
          <div className="flex items-center justify-between rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2">
            <dt className="text-ink-muted">姓名 / 昵称</dt>
            <dd className="font-medium text-ink">{displayName}</dd>
          </div>
          <div className="flex items-center justify-between rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2">
            <dt className="text-ink-muted">登录账号</dt>
            <dd className="font-mono font-medium text-ink">{displayUsername}</dd>
          </div>
          <div className="flex items-center justify-between rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2">
            <dt className="text-ink-muted">归属租户</dt>
            <dd className="font-medium text-ink">{displayTenant}</dd>
          </div>
          <div className="flex items-center justify-between rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2">
            <dt className="text-ink-muted">所属部门</dt>
            <dd className="font-medium text-ink">{profileDetail?.deptName || '-'}</dd>
          </div>
          <div className="flex items-center justify-between rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2">
            <dt className="text-ink-muted">岗位</dt>
            <dd className="font-medium text-ink">
              {profileDetail?.postNames?.length ? profileDetail.postNames.join(' / ') : '-'}
            </dd>
          </div>
          <div className="flex items-center justify-between rounded-[var(--solid-desktop-radius-md)] bg-subtle px-3 py-2">
            <dt className="text-ink-muted">角色</dt>
            <dd className="font-mono font-medium text-ink">
              {displayRoles.length > 0 ? displayRoles.join(', ') : '-'}
            </dd>
          </div>
        </dl>
      </section>

      {/* 2. 自助修改登录密码 */}
      <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
        <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-ink">
          <KeyRound className="h-4 w-4 text-brand" aria-hidden="true" />
          <span>自助修改登录密码</span>
        </div>

        <form onSubmit={(e) => void handlePasswordSubmit(e)} className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="pwd-old" className="text-[11px] font-medium text-ink-secondary">
              当前密码
            </label>
            <input
              id="pwd-old"
              name="oldPassword"
              type="password"
              required
              autoComplete="current-password"
              value={oldPassword}
              onChange={(e) => setOldPassword(e.target.value)}
              disabled={authStatus === 'offline'}
              className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 text-xs text-ink outline-none focus:border-brand disabled:opacity-50"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="pwd-new" className="text-[11px] font-medium text-ink-secondary">
              新密码（不少于 8 位）
            </label>
            <input
              id="pwd-new"
              name="newPassword"
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              disabled={authStatus === 'offline'}
              className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 text-xs text-ink outline-none focus:border-brand disabled:opacity-50"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="pwd-confirm" className="text-[11px] font-medium text-ink-secondary">
              确认新密码
            </label>
            <input
              id="pwd-confirm"
              name="confirmPassword"
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              disabled={authStatus === 'offline'}
              className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 text-xs text-ink outline-none focus:border-brand disabled:opacity-50"
            />
          </div>

          {pwdError ? (
            <div
              role="alert"
              className="rounded-[var(--solid-desktop-radius-md)] border border-danger/40 bg-danger-soft px-3 py-2 text-xs text-danger sm:col-span-3"
            >
              {pwdError}
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-2 sm:col-span-3">
            <span className="text-[11px] text-ink-muted">
              {authStatus === 'offline'
                ? '离线受控工作态下不可修改服务端密码，请联网后操作。'
                : '修改成功后全端会话立即失效，本机将自动清理令牌退回登录页。'}
            </span>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={pwdBusy || authStatus === 'offline'}
            >
              {pwdBusy ? '提交中…' : '确认修改密码'}
            </Button>
          </div>
        </form>
      </section>

      {/* 3. 本人在线终端自管 */}
      <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-ink">
            <MonitorSmartphone className="h-4 w-4 text-brand" aria-hidden="true" />
            <span>个人在线终端自管</span>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={loading || authStatus === 'offline'}
            onClick={() => void loadAccountData()}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>刷新</span>
          </Button>
        </div>

        <div
          tabIndex={0}
          role="region"
          aria-labelledby={sessionsCaptionId}
          className="overflow-x-auto rounded-[var(--solid-desktop-radius-md)] border border-border-muted"
        >
          <table className="w-full border-collapse text-left text-xs">
            <caption id={sessionsCaptionId} className="sr-only">
              当前账号活跃在线终端会话列表
            </caption>
            <thead className="sticky top-0 bg-subtle text-[11px] text-ink-secondary">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">
                  终端类型
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  设备指纹 / 掩码
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  来源 IP
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  登录时间
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  操作
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-muted bg-surface">
              {sessions.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-3 py-5 text-center text-ink-muted">
                    {authStatus === 'offline'
                      ? '离线模式下暂无法拉取云端在线终端列表'
                      : '暂无活跃终端数据'}
                  </td>
                </tr>
              ) : (
                sessions.map((session) => (
                  <tr key={session.sessionId} data-testid={`session-row-${session.sessionId}`}>
                    <th scope="row" className="px-3 py-2 font-medium text-ink">
                      <span className="inline-flex items-center gap-1.5">
                        <Laptop className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
                        <span>{session.loginDevice || 'WEB'}</span>
                        {session.currentSession ? (
                          <span className="rounded bg-brand-soft px-1.5 py-0.5 text-[10px] font-semibold text-brand">
                            当前设备
                          </span>
                        ) : null}
                      </span>
                    </th>
                    <td className="px-3 py-2 font-mono text-[11px] text-ink-secondary">
                      {session.deviceId || session.tokenMask}
                    </td>
                    <td className="px-3 py-2 font-mono text-[11px] text-ink-secondary">
                      {session.clientIp || '-'}
                    </td>
                    <td className="px-3 py-2 font-mono text-[11px] text-ink-muted">
                      {session.loginTime || '-'}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <Button
                        type="button"
                        variant={session.currentSession ? 'ghost' : 'danger'}
                        size="sm"
                        disabled={session.currentSession || kickingId === session.sessionId}
                        onClick={() => void handleKickoutSession(session)}
                      >
                        {session.currentSession
                          ? '本机在线'
                          : kickingId === session.sessionId
                            ? '下线中…'
                            : '下线设备'}
                      </Button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* 4. 本机持久终端指纹 */}
      <section className="rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-4 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold text-ink">
              <Fingerprint className="h-4 w-4 text-brand" aria-hidden="true" />
              <span>本机持久终端指纹 (X-Device-Id)</span>
            </div>
            <div className="mt-1 font-mono text-[11px] text-ink-secondary">{deviceId || '-'}</div>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void handleResetDeviceId()}
          >
            重置本机终端指纹
          </Button>
        </div>
      </section>
      {/* 5. 扩展挂载至「账号与设备」的专属区块（如 ext-desktop 历史桌面终端与遗失自助擦除） */}
      {accountExtensions.map((slot) => {
        const ExtSection = slot.component;
        return <ExtSection key={slot.id} />;
      })}
    </div>
  );
}
