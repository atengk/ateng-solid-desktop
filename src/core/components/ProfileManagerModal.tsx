import { CheckCircle2, Plus, Radio, ShieldAlert, Trash2, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import {
  isInsecureLanHttpUrl,
  normalizeDesktopApiError,
  probeConnectionProfile,
  type ConnectionProfile,
  type LoginConfigVO,
} from '@/bridge';
import { translate } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';

/**
 * 多环境连接配置管理模态弹窗（基于原生 `<dialog>` + `showModal()`）。
 * 支持新增、编辑、删除、一键切换环境及基于 `GET /admin/auth/login-config` 的连通性探活，
 * 对非回环明文 HTTP 地址强制显式授权并展示安全警示。
 *
 * @author Ateng
 * @since 2026-12-30
 */

export interface ProfileManagerModalProps {
  open: boolean;
  onClose: () => void;
}

export function ProfileManagerModal({ open, onClose }: ProfileManagerModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const locale = useShellStore((s) => s.effectiveLocale);
  const profiles = useShellStore((s) => s.profiles);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const saveProfile = useShellStore((s) => s.saveProfile);
  const removeProfile = useShellStore((s) => s.removeProfile);
  const switchProfile = useShellStore((s) => s.switchProfile);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [apiBaseUrl, setApiBaseUrl] = useState('');
  const [webAdminUrl, setWebAdminUrl] = useState('');
  const [defaultTenantCode, setDefaultTenantCode] = useState('');
  const [allowInsecureHttp, setAllowInsecureHttp] = useState(false);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probeResult, setProbeResult] = useState<LoginConfigVO | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const startCreate = () => {
    setEditingId(null);
    setName('');
    setApiBaseUrl('');
    setWebAdminUrl('');
    setDefaultTenantCode('');
    setAllowInsecureHttp(false);
    setProbeResult(null);
    setErrorMessage(null);
  };

  const startEdit = (profile: ConnectionProfile) => {
    setEditingId(profile.id);
    setName(profile.name);
    setApiBaseUrl(profile.apiBaseUrl);
    setWebAdminUrl(profile.webAdminUrl ?? '');
    setDefaultTenantCode(profile.defaultTenantCode ?? '');
    setAllowInsecureHttp(profile.allowInsecureHttp);
    setProbeResult(null);
    setErrorMessage(null);
  };

  const handleProbe = async () => {
    setErrorMessage(null);
    setProbeResult(null);
    if (!apiBaseUrl.trim()) {
      setErrorMessage('请先填写后端接口基址');
      return;
    }
    setProbing(true);
    try {
      const config = await probeConnectionProfile(apiBaseUrl.trim(), allowInsecureHttp);
      setProbeResult(config);
      toast.success('服务端连通性探活成功');
    } catch (err) {
      setErrorMessage(normalizeDesktopApiError(err).msg);
    } finally {
      setProbing(false);
    }
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMessage(null);
    setSaving(true);
    try {
      await saveProfile({
        id: editingId,
        name: name.trim(),
        apiBaseUrl: apiBaseUrl.trim(),
        webAdminUrl: webAdminUrl.trim() || null,
        defaultTenantCode: defaultTenantCode.trim() || null,
        allowInsecureHttp,
      });
      toast.success('连接环境配置已保存');
      startCreate();
    } catch (err) {
      setErrorMessage(normalizeDesktopApiError(err).msg);
    } finally {
      setSaving(false);
    }
  };

  const handleSwitch = async (profileId: string) => {
    try {
      await switchProfile(profileId);
      toast.success('已切换服务端连接环境');
      onClose();
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const handleDelete = async (profileId: string) => {
    try {
      await removeProfile(profileId);
      if (editingId === profileId) {
        startCreate();
      }
      toast.success('已删除该连接配置并清理其本地会话槽位');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const showInsecureWarning = isInsecureLanHttpUrl(apiBaseUrl);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onClose={onClose}
      className="w-[min(720px,calc(100vw-32px))] max-h-[85vh] overflow-hidden"
    >
      <div className="flex max-h-[85vh] flex-col">
        <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
          <h1 id={titleId} className="text-sm font-semibold text-ink">
            {t('profile.modalTitle')}
          </h1>
          <button
            type="button"
            aria-label={t('profile.closeButton')}
            onClick={onClose}
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--solid-desktop-radius-md)] text-ink-secondary hover:bg-subtle hover:text-ink"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto md:grid-cols-12">
          {/* 左侧：已保存连接环境列表 */}
          <div className="border-b border-border p-4 md:col-span-5 md:border-r md:border-b-0">
            <div className="mb-3 flex items-center justify-between">
              <span className="text-xs font-medium text-ink-secondary">
                已配置环境 ({profiles.length})
              </span>
              <Button type="button" variant="ghost" size="sm" onClick={startCreate}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('profile.addNew')}</span>
              </Button>
            </div>

            <ul className="flex flex-col gap-2">
              {profiles.map((profile) => {
                const isActive = profile.id === activeProfileId;
                const insecure = isInsecureLanHttpUrl(profile.apiBaseUrl);
                return (
                  <li
                    key={profile.id}
                    className={`rounded-[var(--solid-desktop-radius-md)] border p-2.5 text-xs transition-colors ${
                      isActive
                        ? 'border-brand bg-brand-soft/60'
                        : 'border-border bg-canvas hover:bg-subtle'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => startEdit(profile)}
                        className="min-w-0 flex-1 cursor-pointer text-left"
                      >
                        <div className="flex items-center gap-1.5 font-medium text-ink">
                          <span className="truncate">{profile.name}</span>
                          {isActive ? (
                            <span className="shrink-0 rounded bg-brand px-1.5 py-0.5 text-[10px] text-brand-ink">
                              当前
                            </span>
                          ) : null}
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[11px] text-ink-muted">
                          {profile.apiBaseUrl}
                        </div>
                      </button>
                      <button
                        type="button"
                        aria-label={`${t('profile.deleteButton')} ${profile.name}`}
                        onClick={() => void handleDelete(profile.id)}
                        className="shrink-0 cursor-pointer rounded p-1 text-ink-muted hover:bg-danger-soft hover:text-danger"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>

                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                      {insecure ? (
                        <span className="inline-flex items-center gap-1 text-[10px] font-medium text-warning">
                          <ShieldAlert className="h-3 w-3" aria-hidden="true" />
                          {t('titlebar.insecureHttpBadge')}
                        </span>
                      ) : (
                        <span className="text-[10px] text-ink-muted">
                          {profile.lastLoginSummary
                            ? `上次登录: ${profile.lastLoginSummary.username}`
                            : '未缓存会话'}
                        </span>
                      )}

                      {!isActive ? (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() => void handleSwitch(profile.id)}
                        >
                          {t('profile.switchButton')}
                        </Button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>

          {/* 右侧：新增 / 编辑与探活表单 */}
          <form onSubmit={(e) => void handleSave(e)} className="flex flex-col gap-3 p-4 md:col-span-7">
            <div className="text-xs font-semibold text-ink">
              {editingId ? '编辑连接配置' : t('profile.addNew')}
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="profile-name" className="text-xs font-medium text-ink-secondary">
                {t('profile.nameLabel')}
              </label>
              <input
                id="profile-name"
                name="profileName"
                type="text"
                required
                maxLength={48}
                placeholder="例如：生产环境 / 预发环境"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 text-xs text-ink outline-none focus:border-brand"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="profile-api-url" className="text-xs font-medium text-ink-secondary">
                {t('profile.apiBaseUrlLabel')}
              </label>
              <input
                id="profile-api-url"
                name="apiBaseUrl"
                type="url"
                required
                spellCheck={false}
                placeholder="https://api.example.com"
                value={apiBaseUrl}
                onChange={(e) => setApiBaseUrl(e.target.value)}
                className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 font-mono text-xs text-ink outline-none focus:border-brand"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="profile-web-url" className="text-xs font-medium text-ink-secondary">
                {t('profile.webAdminUrlLabel')}
              </label>
              <input
                id="profile-web-url"
                name="webAdminUrl"
                type="url"
                spellCheck={false}
                placeholder="https://admin.example.com"
                value={webAdminUrl}
                onChange={(e) => setWebAdminUrl(e.target.value)}
                className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 font-mono text-xs text-ink outline-none focus:border-brand"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="profile-tenant" className="text-xs font-medium text-ink-secondary">
                {t('profile.tenantCodeLabel')}
              </label>
              <input
                id="profile-tenant"
                name="defaultTenantCode"
                type="text"
                maxLength={32}
                spellCheck={false}
                placeholder="例如：000000"
                value={defaultTenantCode}
                onChange={(e) => setDefaultTenantCode(e.target.value)}
                className="h-8 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-2.5 font-mono text-xs text-ink outline-none focus:border-brand"
              />
            </div>

            <label className="flex cursor-pointer items-start gap-2 rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-2.5 py-2 text-[11px] text-ink-regular">
              <input
                type="checkbox"
                checked={allowInsecureHttp}
                onChange={(e) => setAllowInsecureHttp(e.target.checked)}
                className="mt-0.5"
              />
              <span>{t('profile.allowHttpLabel')}</span>
            </label>

            {showInsecureWarning ? (
              <div
                role="status"
                className="flex items-start gap-2 rounded-[var(--solid-desktop-radius-md)] border border-warning/40 bg-warning-soft px-3 py-2 text-[11px] text-ink"
              >
                <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
                <span>
                  该基址为非回环明文 HTTP 地址；仅限受信公司内网联调使用，激活后顶栏将常驻安全警示。
                </span>
              </div>
            ) : null}

            {errorMessage ? (
              <div
                role="alert"
                className="rounded-[var(--solid-desktop-radius-md)] border border-danger/40 bg-danger-soft px-3 py-2 text-xs text-danger"
              >
                {errorMessage}
              </div>
            ) : null}

            {probeResult ? (
              <div
                data-testid="profile-probe-result"
                className="flex flex-col gap-1.5 rounded-[var(--solid-desktop-radius-md)] border border-success/30 bg-subtle px-3 py-2 text-[11px] text-ink"
              >
                <div className="flex items-center gap-1.5 font-medium text-success">
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>探测通过 (/admin/auth/login-config)</span>
                </div>
                <div className="flex flex-wrap gap-1.5 text-[10px]">
                  <span className="rounded bg-surface px-1.5 py-0.5 border border-border">
                    多租户: {probeResult.tenantEnabled ? '开启' : '关闭'}
                  </span>
                  <span className="rounded bg-surface px-1.5 py-0.5 border border-border">
                    验证码: {probeResult.captchaEnabled ? '开启' : '关闭'}
                  </span>
                  <span className="rounded bg-surface px-1.5 py-0.5 border border-border">
                    授权方式: {probeResult.enabledGrantTypes.join(', ') || 'password'}
                  </span>
                </div>
              </div>
            ) : null}

            <div className="mt-auto flex items-center justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={probing}
                onClick={() => void handleProbe()}
              >
                <Radio className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{probing ? '探测中…' : t('profile.probeButton')}</span>
              </Button>
              <Button type="submit" variant="primary" size="sm" disabled={saving}>
                <span>{saving ? '保存中…' : t('profile.saveButton')}</span>
              </Button>
            </div>
          </form>
        </div>
      </div>
    </dialog>
  );
}
