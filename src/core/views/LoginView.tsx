import {
  AlertTriangle,
  Eye,
  EyeOff,
  KeyRound,
  Mail,
  Radio,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import {
  fetchCaptcha,
  fetchLoginConfig,
  initMfaSetup,
  isInsecureLanHttpUrl,
  normalizeDesktopApiError,
  probeConnectionProfile,
  sendOtpCode,
  submitDesktopLogin,
  type AdminLoginRequest,
  type CaptchaVO,
  type LoginConfigVO,
  type LoginLockDetailVO,
  type MfaSetupInitVO,
  type OtpCooldownDetailVO,
} from '@/bridge';
import { OfflineQrCode } from '@/core/components/OfflineQrCode';
import { SolidBrandMark } from '@/core/components/SolidBrandMark';
import { BRAND_CONFIG } from '@/core/config/brand';
import { translate } from '@/core/i18n';
import { useShellStore } from '@/core/state/shell-store';
import { Button } from '@/core/ui/Button';

/**
 * 桌面工作台多态企业登录视图（1:1 对齐 `/admin/auth/**`、`ext-auth-otp` 与 `ext-auth-mfa` 后端契约）。
 *
 * 阶段覆盖：
 * 1. 无环境配置首启态：展示首次连接配置引导卡（输入基址 ➔ 探活 `/admin/auth/login-config` ➔ 保存进入登录）；
 * 2. 一阶段动态主登录：依据 `enabledGrantTypes` 自动装配账密（含图形验证码与 `101004` 锁定倒计时）
 *    与 `ext-auth-otp`（短信/邮箱发码、脱敏目标展示与 `112005` 重发冷却倒计时），零伪 SSO 按钮；
 * 3. 二阶段 MFA 挑战：平滑承接已绑定核验（6 位 TOTP / 一次性恢复码）与强制首绑（离线本地 SVG 二维码与手工密钥），
 *    全程锁定同一桌面终端请求头并交由 Rust 截留 `satoken-admin`。
 *
 * @author Ateng
 * @since 2026-12-30
 */

type PrimaryTab = 'password' | 'sms' | 'email';

interface MfaChallengeState {
  stage: 'verify' | 'setup';
  challengeToken: string;
  methods: string[];
  setupInfo: MfaSetupInitVO | null;
}

const DEFAULT_LOGIN_CONFIG: LoginConfigVO = {
  tenantEnabled: false,
  captchaEnabled: false,
  enabledGrantTypes: ['password'],
  loginExtensions: [],
};

export function LoginView() {
  const locale = useShellStore((s) => s.effectiveLocale);
  const authStatus = useShellStore((s) => s.authStatus);
  const profiles = useShellStore((s) => s.profiles);
  const activeProfileId = useShellStore((s) => s.activeProfileId);
  const keyringMode = useShellStore((s) => s.keyringMode);
  const keyringDegradedReason = useShellStore((s) => s.keyringDegradedReason);
  const setProfileModalOpen = useShellStore((s) => s.setProfileModalOpen);
  const saveProfile = useShellStore((s) => s.saveProfile);
  const completeLoginAndHydrate = useShellStore((s) => s.completeLoginAndHydrate);
  const resetDeviceId = useShellStore((s) => s.resetDeviceId);
  const deviceFingerprintResetSuggested = useShellStore((s) => s.deviceFingerprintResetSuggested);
  const setDeviceFingerprintResetSuggested = useShellStore(
    (s) => s.setDeviceFingerprintResetSuggested,
  );

  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);

  // 首次无环境引导表单状态（生产打包注入默认地址时自动预填，非回环 HTTP 同步预勾允许项并保留顶栏警示）
  const defaultApiUrl = BRAND_CONFIG.defaultApiBaseUrl.trim();
  const defaultWebUrl = BRAND_CONFIG.defaultWebAdminUrl.trim();
  const [onboardName, setOnboardName] = useState('企业环境');
  const [onboardApiUrl, setOnboardApiUrl] = useState(defaultApiUrl);
  const [onboardWebUrl, setOnboardWebUrl] = useState(defaultWebUrl);
  const [onboardAllowHttp, setOnboardAllowHttp] = useState(() =>
    defaultApiUrl ? isInsecureLanHttpUrl(defaultApiUrl) : false,
  );
  const [onboardBusy, setOnboardBusy] = useState(false);

  // 登录配置与图形验证码
  const [loginConfig, setLoginConfig] = useState<LoginConfigVO>(DEFAULT_LOGIN_CONFIG);
  const [configLoading, setConfigLoading] = useState(false);
  const [captcha, setCaptcha] = useState<CaptchaVO | null>(null);

  // 主登录表单状态
  const [activeTab, setActiveTab] = useState<PrimaryTab>('password');
  const [tenantCode, setTenantCode] = useState(activeProfile?.defaultTenantCode ?? '');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [captchaCode, setCaptchaCode] = useState('');
  const [otpTarget, setOtpTarget] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpMaskedTarget, setOtpMaskedTarget] = useState<string | null>(null);
  const [otpCooldown, setOtpCooldown] = useState(0);
  const [sendingOtp, setSendingOtp] = useState(false);

  // 二阶段 MFA 状态
  const [mfaChallenge, setMfaChallenge] = useState<MfaChallengeState | null>(null);
  const [mfaMethod, setMfaMethod] = useState<'totp' | 'recovery_code'>('totp');
  const [mfaCode, setMfaCode] = useState('');

  // 提交、错误与 101004 / 129011 状态
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lockNotice, setLockNotice] = useState<{ lockType: string; remainSeconds: number } | null>(
    null,
  );
  const [showDeviceResetEscape, setShowDeviceResetEscape] = useState(false);

  const loadCaptcha = useCallback(async () => {
    try {
      const next = await fetchCaptcha();
      setCaptcha(next);
    } catch {
      // 验证码拉取失败时保留当前错误提示
    }
  }, []);

  useEffect(() => {
    if (authStatus === 'unconfigured' || !activeProfile) {
      return;
    }
    let cancelled = false;
    void fetchLoginConfig()
      .then(async (cfg) => {
        if (cancelled) return;
        const grants = cfg.enabledGrantTypes.length > 0 ? cfg.enabledGrantTypes : ['password'];
        setLoginConfig({ ...cfg, enabledGrantTypes: grants });
        setErrorMessage(null);
        if (cfg.captchaEnabled) {
          const nextCaptcha = await fetchCaptcha().catch(() => null);
          if (!cancelled && nextCaptcha) {
            setCaptcha(nextCaptcha);
          }
        } else {
          setCaptcha(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setErrorMessage(normalizeDesktopApiError(err).msg);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setConfigLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [authStatus, activeProfile]);

  // 101004 锁定秒级倒计时
  useEffect(() => {
    if (!lockNotice || lockNotice.remainSeconds <= 0) {
      return;
    }
    const timer = window.setInterval(() => {
      setLockNotice((prev) => {
        if (!prev || prev.remainSeconds <= 1) {
          return null;
        }
        return { ...prev, remainSeconds: prev.remainSeconds - 1 };
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [lockNotice]);

  // 112005 OTP 重发冷却秒级倒计时
  useEffect(() => {
    if (otpCooldown <= 0) {
      return;
    }
    const timer = window.setInterval(() => {
      setOtpCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [otpCooldown]);

  const handleApiError = (err: unknown) => {
    const apiErr = normalizeDesktopApiError(err);
    setErrorMessage(apiErr.msg);

    if (apiErr.code === 101004 && typeof apiErr.details === 'object' && apiErr.details !== null) {
      const detail = apiErr.details as Partial<LoginLockDetailVO>;
      const secs = Number(detail.remainSeconds ?? 0);
      if (secs > 0) {
        setLockNotice({
          lockType: detail.lockType === 'IP' ? 'IP' : 'ACCOUNT',
          remainSeconds: secs,
        });
      }
    }

    if (apiErr.code === 112005 && typeof apiErr.details === 'object' && apiErr.details !== null) {
      const detail = apiErr.details as Partial<OtpCooldownDetailVO>;
      const retry = Number(detail.retryAfterSeconds ?? 0);
      if (retry > 0) {
        setOtpCooldown(retry);
      }
    }

    if (apiErr.code === 129011) {
      setShowDeviceResetEscape(true);
      setDeviceFingerprintResetSuggested(true);
    }
  };

  const handleOnboardingSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMessage(null);
    setOnboardBusy(true);
    try {
      await probeConnectionProfile(onboardApiUrl.trim(), onboardAllowHttp);
      await saveProfile({
        name: onboardName.trim() || '企业环境',
        apiBaseUrl: onboardApiUrl.trim(),
        webAdminUrl: onboardWebUrl.trim() || null,
        defaultTenantCode: null,
        allowInsecureHttp: onboardAllowHttp,
      });
      toast.success('连接环境探活并保存成功');
    } catch (err) {
      handleApiError(err);
    } finally {
      setOnboardBusy(false);
    }
  };

  const handleSendOtp = async () => {
    if (activeTab !== 'sms' && activeTab !== 'email') return;
    setErrorMessage(null);
    if (!otpTarget.trim()) {
      setErrorMessage(activeTab === 'sms' ? '请输入手机号码' : '请输入电子邮箱');
      return;
    }
    setSendingOtp(true);
    try {
      const resp = await sendOtpCode({
        channel: activeTab,
        target: otpTarget.trim(),
        tenantCode: loginConfig.tenantEnabled ? tenantCode.trim() || undefined : undefined,
        captchaKey: loginConfig.captchaEnabled ? captcha?.captchaKey : undefined,
        captchaCode: loginConfig.captchaEnabled ? captchaCode.trim() : undefined,
      });
      setOtpMaskedTarget(resp.maskedTarget);
      setOtpCooldown(Math.max(1, resp.resendCooldownSeconds || 60));
      toast.success(`验证码已发送至 ${resp.maskedTarget}`);
    } catch (err) {
      handleApiError(err);
      if (loginConfig.captchaEnabled) {
        void loadCaptcha();
      }
    } finally {
      setSendingOtp(false);
    }
  };

  const handlePrimaryLogin = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMessage(null);
    setSubmitting(true);
    try {
      const request: AdminLoginRequest = {
        grantType: activeTab,
        tenantCode: loginConfig.tenantEnabled ? tenantCode.trim() || undefined : undefined,
      };
      if (activeTab === 'password') {
        request.username = username.trim();
        request.password = password;
        if (loginConfig.captchaEnabled) {
          request.captchaKey = captcha?.captchaKey;
          request.captchaCode = captchaCode.trim();
        }
      } else {
        request.extras = {
          target: otpTarget.trim(),
          code: otpCode.trim(),
        };
      }

      const result = await submitDesktopLogin(request);
      if (result.mfaSetupRequired && result.mfaChallengeToken) {
        const setupInfo = await initMfaSetup(result.mfaChallengeToken);
        setMfaChallenge({
          stage: 'setup',
          challengeToken: result.mfaChallengeToken,
          methods: ['totp'],
          setupInfo,
        });
        setMfaMethod('totp');
        setMfaCode('');
        return;
      }

      if (result.mfaRequired && result.mfaChallengeToken) {
        const methods = result.mfaMethods.length > 0 ? result.mfaMethods : ['totp'];
        setMfaChallenge({
          stage: 'verify',
          challengeToken: result.mfaChallengeToken,
          methods,
          setupInfo: null,
        });
        setMfaMethod(methods.includes('totp') ? 'totp' : 'recovery_code');
        setMfaCode('');
        return;
      }

      if (result.authenticated) {
        await completeLoginAndHydrate(result.mfaRecoveryCodes);
        toast.success('登录成功，已建立安全桌面会话');
      }
    } catch (err) {
      handleApiError(err);
      if (loginConfig.captchaEnabled && activeTab === 'password') {
        void loadCaptcha();
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleMfaSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!mfaChallenge) return;
    setErrorMessage(null);
    setSubmitting(true);
    try {
      const result = await submitDesktopLogin({
        grantType: 'mfa',
        extras: {
          challengeToken: mfaChallenge.challengeToken,
          method: mfaChallenge.stage === 'setup' ? 'totp' : mfaMethod,
          code: mfaCode.trim(),
        },
      });
      if (result.authenticated) {
        await completeLoginAndHydrate(result.mfaRecoveryCodes);
        toast.success('MFA 验证通过，已进入桌面工作台');
      }
    } catch (err) {
      handleApiError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetDeviceId = async () => {
    try {
      await resetDeviceId();
      setShowDeviceResetEscape(false);
      toast.success('已重置本机终端指纹，请重新尝试登录');
    } catch (err) {
      toast.error(normalizeDesktopApiError(err).msg);
    }
  };

  const availableTabs: PrimaryTab[] = (['password', 'sms', 'email'] as const).filter(
    (grant) => grant === 'password' || loginConfig.enabledGrantTypes.includes(grant),
  );
  const currentTab: PrimaryTab = availableTabs.includes(activeTab) ? activeTab : 'password';
  const insecureProfile = activeProfile ? isInsecureLanHttpUrl(activeProfile.apiBaseUrl) : false;

  // 未配置任何服务端环境：首次连接配置引导卡
  if (authStatus === 'unconfigured' || !activeProfile) {
    return (
      <div className="flex h-full w-full items-center justify-center overflow-y-auto p-6">
        <section className="w-full max-w-md rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-6 shadow-sm">
          <div className="mb-4 flex items-center gap-2.5">
            <SolidBrandMark size={26} />
            <div>
              <h1 className="text-base font-semibold text-ink">{t('login.onboardingTitle')}</h1>
              <p className="text-xs text-ink-secondary">{t('login.onboardingDesc')}</p>
            </div>
          </div>

          <form onSubmit={(e) => void handleOnboardingSubmit(e)} className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor="onboard-name" className="text-xs font-medium text-ink-secondary">
                {t('profile.nameLabel')}
              </label>
              <input
                id="onboard-name"
                name="onboardName"
                type="text"
                required
                value={onboardName}
                onChange={(e) => setOnboardName(e.target.value)}
                className="h-9 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 text-xs text-ink outline-none focus:border-brand"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="onboard-api" className="text-xs font-medium text-ink-secondary">
                {t('profile.apiBaseUrlLabel')}
              </label>
              <input
                id="onboard-api"
                name="onboardApiUrl"
                type="url"
                required
                spellCheck={false}
                placeholder="https://api.example.com"
                value={onboardApiUrl}
                onChange={(e) => setOnboardApiUrl(e.target.value)}
                className="h-9 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 font-mono text-xs text-ink outline-none focus:border-brand"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="onboard-web" className="text-xs font-medium text-ink-secondary">
                {t('profile.webAdminUrlLabel')}
              </label>
              <input
                id="onboard-web"
                name="onboardWebUrl"
                type="url"
                spellCheck={false}
                placeholder="https://admin.example.com"
                value={onboardWebUrl}
                onChange={(e) => setOnboardWebUrl(e.target.value)}
                className="h-9 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 font-mono text-xs text-ink outline-none focus:border-brand"
              />
            </div>

            <label className="flex cursor-pointer items-start gap-2 rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-2.5 py-2 text-[11px] text-ink-regular">
              <input
                type="checkbox"
                checked={onboardAllowHttp}
                onChange={(e) => setOnboardAllowHttp(e.target.checked)}
                className="mt-0.5"
              />
              <span>{t('profile.allowHttpLabel')}</span>
            </label>

            {errorMessage ? (
              <div
                role="alert"
                className="rounded-[var(--solid-desktop-radius-md)] border border-danger/40 bg-danger-soft px-3 py-2 text-xs text-danger"
              >
                {errorMessage}
              </div>
            ) : null}

            <Button type="submit" variant="primary" size="md" disabled={onboardBusy}>
              <Radio className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{onboardBusy ? '正在探活连接…' : '探活并进入登录'}</span>
            </Button>
          </form>
        </section>
      </div>
    );
  }

  return (
    <div className="flex h-full w-full items-center justify-center overflow-y-auto p-6">
      <section className="w-full max-w-[440px] rounded-[var(--solid-desktop-radius-lg)] border border-border bg-surface p-6 shadow-sm">
        {/* 顶部品牌与当前连接环境条 */}
        <div className="mb-4 flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <SolidBrandMark size={26} />
            <div>
              <h1 className="text-base font-semibold tracking-tight text-ink">
                {mfaChallenge
                  ? mfaChallenge.stage === 'setup'
                    ? t('login.mfaSetupTitle')
                    : t('login.mfaVerifyTitle')
                  : t('login.title')}
              </h1>
              <p className="mt-0.5 text-[11px] text-ink-secondary">{t('login.subtitle')}</p>
            </div>
          </div>
        </div>

        <div className="mb-4 flex items-center justify-between gap-2 rounded-[var(--solid-desktop-radius-md)] border border-border-muted bg-subtle px-3 py-2 text-xs">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 font-medium text-ink">
              <Server className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
              <span className="truncate">{activeProfile.name}</span>
              {insecureProfile ? (
                <span className="shrink-0 rounded bg-warning-soft px-1.5 py-0.5 text-[10px] font-medium text-warning">
                  {t('titlebar.insecureHttpBadge')}
                </span>
              ) : null}
            </div>
            <div className="mt-0.5 truncate font-mono text-[11px] text-ink-muted">
              {activeProfile.apiBaseUrl}
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setProfileModalOpen(true)}
          >
            切换
          </Button>
        </div>

        {keyringMode === 'memory_fallback' && keyringDegradedReason ? (
          <div
            role="status"
            className="mb-3 flex items-start gap-2 rounded-[var(--solid-desktop-radius-md)] border border-warning/40 bg-warning-soft px-3 py-2 text-[11px] text-ink"
          >
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
            <span>{keyringDegradedReason}</span>
          </div>
        ) : null}

        {lockNotice ? (
          <div
            role="alert"
            data-testid="login-lock-countdown"
            className="mb-3 flex items-start gap-2 rounded-[var(--solid-desktop-radius-md)] border border-danger/40 bg-danger-soft px-3 py-2 text-xs text-danger"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              防爆破锁定（{lockNotice.lockType === 'IP' ? '来源 IP' : '账号维度'}）：请于{' '}
              <strong className="tabular-nums">{lockNotice.remainSeconds}s</strong> 后重试。
            </span>
          </div>
        ) : null}

        {errorMessage ? (
          <div
            role="alert"
            className="mb-3 rounded-[var(--solid-desktop-radius-md)] border border-danger/40 bg-danger-soft px-3 py-2 text-xs text-danger"
          >
            {errorMessage}
          </div>
        ) : null}

        {/* 二阶段 MFA 核验 / 强制首绑 */}
        {mfaChallenge ? (
          <form onSubmit={(e) => void handleMfaSubmit(e)} className="flex flex-col gap-3">
            {mfaChallenge.stage === 'setup' && mfaChallenge.setupInfo ? (
              <div className="flex flex-col items-center gap-2.5 rounded-[var(--solid-desktop-radius-md)] border border-border bg-subtle p-3.5 text-center">
                <OfflineQrCode value={mfaChallenge.setupInfo.otpauthUri} />
                <div className="text-[11px] text-ink-secondary">
                  使用认证器 App 扫描上方离线二维码，或手动录入密钥：
                </div>
                <code
                  data-testid="mfa-setup-secret"
                  className="select-all rounded border border-border bg-surface px-2.5 py-1 font-mono text-xs font-semibold tracking-wider text-ink"
                >
                  {mfaChallenge.setupInfo.secret}
                </code>
                <div className="text-[10px] text-ink-muted">
                  {mfaChallenge.setupInfo.issuer} · {mfaChallenge.setupInfo.account} ·{' '}
                  {mfaChallenge.setupInfo.digits} 位 / {mfaChallenge.setupInfo.period}s
                </div>
              </div>
            ) : (
              <div className="flex gap-1.5" role="tablist" aria-label="MFA 核验方式">
                {mfaChallenge.methods.includes('totp') ? (
                  <Button
                    type="button"
                    variant={mfaMethod === 'totp' ? 'primary' : 'secondary'}
                    size="sm"
                    onClick={() => setMfaMethod('totp')}
                  >
                    <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t('login.mfaMethodTotp')}</span>
                  </Button>
                ) : null}
                {mfaChallenge.methods.includes('recovery_code') ? (
                  <Button
                    type="button"
                    variant={mfaMethod === 'recovery_code' ? 'primary' : 'secondary'}
                    size="sm"
                    onClick={() => setMfaMethod('recovery_code')}
                  >
                    <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t('login.mfaMethodRecovery')}</span>
                  </Button>
                ) : null}
              </div>
            )}

            <div className="flex flex-col gap-1">
              <label htmlFor="mfa-code" className="text-xs font-medium text-ink-secondary">
                {t('login.mfaCodeLabel')}
              </label>
              <input
                id="mfa-code"
                name="mfaCode"
                type="text"
                required
                autoFocus
                autoComplete="one-time-code"
                inputMode={mfaMethod === 'totp' ? 'numeric' : 'text'}
                spellCheck={false}
                placeholder={
                  mfaMethod === 'totp' ? '输入 6 位认证器动态口令' : '输入一次性紧急恢复码'
                }
                value={mfaCode}
                onChange={(e) => setMfaCode(e.target.value)}
                className="h-9 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 font-mono text-sm tracking-widest text-ink outline-none focus:border-brand"
              />
            </div>

            <div className="flex items-center justify-between gap-2 pt-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setMfaChallenge(null);
                  setErrorMessage(null);
                }}
              >
                {t('login.mfaBack')}
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="md"
                disabled={submitting || Boolean(lockNotice)}
              >
                {submitting ? t('login.submitting') : t('login.mfaVerifySubmit')}
              </Button>
            </div>
          </form>
        ) : (
          /* 一阶段多态登录表单（零伪 SSO/社交登录按钮） */
          <>
            {availableTabs.length > 1 ? (
              <div
                role="tablist"
                aria-label="登录方式"
                className="mb-3 grid grid-cols-3 gap-1 rounded-[var(--solid-desktop-radius-md)] bg-subtle p-1"
              >
                {availableTabs.map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    role="tab"
                    aria-selected={currentTab === tab}
                    onClick={() => {
                      setActiveTab(tab);
                      setErrorMessage(null);
                    }}
                    className={`flex cursor-pointer items-center justify-center gap-1 rounded-[4px] py-1.5 text-xs font-medium transition-colors ${
                      currentTab === tab
                        ? 'bg-surface text-brand shadow-xs'
                        : 'text-ink-secondary hover:text-ink'
                    }`}
                  >
                    {tab === 'password' ? <KeyRound className="h-3.5 w-3.5" aria-hidden="true" /> : null}
                    {tab === 'sms' ? <Smartphone className="h-3.5 w-3.5" aria-hidden="true" /> : null}
                    {tab === 'email' ? <Mail className="h-3.5 w-3.5" aria-hidden="true" /> : null}
                    <span>
                      {tab === 'password'
                        ? t('login.tabPassword')
                        : tab === 'sms'
                          ? t('login.tabSms')
                          : t('login.tabEmail')}
                    </span>
                  </button>
                ))}
              </div>
            ) : null}

            <form onSubmit={(e) => void handlePrimaryLogin(e)} className="flex flex-col gap-3">
              {loginConfig.tenantEnabled ? (
                <div className="flex flex-col gap-1">
                  <label htmlFor="login-tenant" className="text-xs font-medium text-ink-secondary">
                    {t('login.tenantLabel')}
                  </label>
                  <input
                    id="login-tenant"
                    name="tenantCode"
                    type="text"
                    maxLength={32}
                    spellCheck={false}
                    autoCapitalize="none"
                    placeholder="默认 000000"
                    value={tenantCode}
                    onChange={(e) => setTenantCode(e.target.value)}
                    className="h-9 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 font-mono text-xs text-ink outline-none focus:border-brand"
                  />
                </div>
              ) : null}

              {currentTab === 'password' ? (
                <>
                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor="login-username"
                      className="text-xs font-medium text-ink-secondary"
                    >
                      {t('login.usernameLabel')}
                    </label>
                    <input
                      id="login-username"
                      name="username"
                      type="text"
                      required
                      autoComplete="username"
                      spellCheck={false}
                      autoCapitalize="none"
                      autoCorrect="off"
                      enterKeyHint="next"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      className="h-9 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 text-xs text-ink outline-none focus:border-brand"
                    />
                  </div>

                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor="login-password"
                      className="text-xs font-medium text-ink-secondary"
                    >
                      {t('login.passwordLabel')}
                    </label>
                    <div className="relative flex items-center">
                      <input
                        id="login-password"
                        name="password"
                        type={showPassword ? 'text' : 'password'}
                        required
                        autoComplete="current-password"
                        enterKeyHint="done"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        className="h-9 w-full rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas pr-9 pl-3 text-xs text-ink outline-none focus:border-brand"
                      />
                      <button
                        type="button"
                        aria-label={
                          showPassword ? t('login.hidePassword') : t('login.showPassword')
                        }
                        onClick={() => setShowPassword((prev) => !prev)}
                        className="absolute right-2 cursor-pointer text-ink-muted hover:text-ink"
                      >
                        {showPassword ? (
                          <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor="login-otp-target"
                      className="text-xs font-medium text-ink-secondary"
                    >
                      {currentTab === 'sms' ? t('login.phoneLabel') : t('login.emailLabel')}
                    </label>
                    <input
                      id="login-otp-target"
                      name="otpTarget"
                      type={currentTab === 'sms' ? 'tel' : 'email'}
                      inputMode={currentTab === 'sms' ? 'tel' : 'email'}
                      required
                      spellCheck={false}
                      autoComplete={currentTab === 'sms' ? 'tel' : 'email'}
                      placeholder={
                        currentTab === 'sms' ? '请输入绑定的手机号' : '请输入绑定的企业邮箱'
                      }
                      value={otpTarget}
                      onChange={(e) => setOtpTarget(e.target.value)}
                      className="h-9 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 text-xs text-ink outline-none focus:border-brand"
                    />
                  </div>

                  {otpMaskedTarget ? (
                    <p className="text-[11px] text-success">
                      验证码已发送至 {otpMaskedTarget}，请在有效期内输入。
                    </p>
                  ) : null}
                </>
              )}

              {loginConfig.captchaEnabled ? (
                <div className="flex flex-col gap-1">
                  <label htmlFor="login-captcha" className="text-xs font-medium text-ink-secondary">
                    {t('login.captchaLabel')}
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="login-captcha"
                      name="captchaCode"
                      type="text"
                      required={currentTab === 'password'}
                      autoComplete="off"
                      spellCheck={false}
                      value={captchaCode}
                      onChange={(e) => setCaptchaCode(e.target.value)}
                      className="h-9 min-w-0 flex-1 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 font-mono text-xs text-ink outline-none focus:border-brand"
                    />
                    <button
                      type="button"
                      title={t('login.refreshCaptcha')}
                      aria-label={t('login.refreshCaptcha')}
                      onClick={() => void loadCaptcha()}
                      className="flex h-9 w-28 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-[var(--solid-desktop-radius-md)] border border-border bg-subtle"
                    >
                      {captcha?.imageBase64 ? (
                        <img
                          src={captcha.imageBase64}
                          alt={t('login.captchaLabel')}
                          className="h-full w-full object-contain"
                        />
                      ) : (
                        <RefreshCw className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>
              ) : null}

              {currentTab !== 'password' ? (
                <div className="flex flex-col gap-1">
                  <label htmlFor="login-otp-code" className="text-xs font-medium text-ink-secondary">
                    {t('login.otpCodeLabel')}
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="login-otp-code"
                      name="otpCode"
                      type="text"
                      required
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      spellCheck={false}
                      placeholder="6 位数字验证码"
                      value={otpCode}
                      onChange={(e) => setOtpCode(e.target.value)}
                      className="h-9 min-w-0 flex-1 rounded-[var(--solid-desktop-radius-md)] border border-border bg-canvas px-3 font-mono text-xs text-ink outline-none focus:border-brand"
                    />
                    <Button
                      type="button"
                      variant="secondary"
                      size="md"
                      disabled={sendingOtp || otpCooldown > 0}
                      onClick={() => void handleSendOtp()}
                    >
                      {otpCooldown > 0 ? `${otpCooldown}s 后重发` : t('login.sendOtp')}
                    </Button>
                  </div>
                </div>
              ) : null}

              <Button
                type="submit"
                variant="primary"
                size="md"
                disabled={submitting || configLoading || Boolean(lockNotice)}
                className="mt-1 h-9 w-full"
              >
                {submitting ? t('login.submitting') : t('login.submit')}
              </Button>
            </form>
          </>
        )}

        {showDeviceResetEscape || deviceFingerprintResetSuggested ? (
          <div
            data-testid="login-device-reset-escape"
            className="mt-3 flex items-center justify-between gap-2 rounded-[var(--solid-desktop-radius-md)] border border-danger/30 bg-danger-soft px-3 py-2 text-[11px] text-ink"
          >
            <span>当前终端处于已擦除状态 (129011)，可重置终端指纹后重新接入：</span>
            <Button
              type="button"
              variant="danger"
              size="sm"
              data-testid="login-reset-device-id-btn"
              onClick={() => void handleResetDeviceId()}
            >
              {t('login.resetDeviceId')}
            </Button>
          </div>
        ) : null}
      </section>
    </div>
  );
}
