/**
 * Osmat Cloud Platform Gateway Shell (`PlatformGatewayShell.tsx`).
 * Wraps `<App />` when built with `VITE_OSMAT_PLATFORM_MODE=gateway`:
 * - Handles `/verify-email` and `/reset-password` token flows natively in Osmat UI.
 * - Enforces same-origin cookie auth (`/v1/auth/me`, `/v1/auth/login`, `/v1/auth/setup`, `/v1/auth/password-resets`).
 * - Renders a geometry-matched Osmat bootstrap skeleton and clean sign-in gate with zero AgentHub branding.
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  PLATFORM_AUTH_EXPIRED_EVENT,
  PlatformGatewayContext,
  confirmPlatformEmailVerification,
  confirmPlatformPasswordReset,
  consumeUrlHashToken,
  fetchPlatformAccount,
  fetchPlatformAuthStatus,
  isPlatformGatewayBuild,
  loginPlatformAccount,
  logoutPlatformAccount,
  platformAccountErrorMessage,
  requestPlatformPasswordReset,
  setupPlatformAdmin,
  type PlatformAccountView,
} from '../lib/platformGateway';
import { clearPlatformTenantCaches } from '../lib/platformCacheReset';
import { disablePlatformWebPush } from '../lib/platformPush';
import { readStoredOsmatTheme, applyOsmatTheme, resolveOsmatTheme, type OsmatThemeMode } from './Primitives';
import { BrandLogo } from './BrandLogo';
import { IconExternalLink, IconEye, IconEyeOff, IconGlobe, IconMoon, IconRefresh, IconSun } from './Icons';
import {
  persistStoredLocale,
  readStoredLocale,
  resolveGatewayDocumentTitle,
  syncDocumentLanguage,
  useDocumentMetadata,
} from '../utils/useDocumentMetadata';

export async function performPlatformSignOut(): Promise<void> {
  await disablePlatformWebPush().catch(() => {});
  await logoutPlatformAccount().catch(() => {});
  clearPlatformTenantCaches();
}

export async function recheckPlatformAuthSession(): Promise<boolean> {
  const acc = await fetchPlatformAccount();
  if (acc) return false;
  await disablePlatformWebPush({ skipServerDelete: true }).catch(() => {});
  clearPlatformTenantCaches();
  return true;
}

const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateGatewayEmail(raw: string, isEn: boolean, forgot = false): string {
  const clean = raw.trim();
  if (!clean) {
    if (forgot) return isEn ? 'Enter your account email.' : '请输入账号邮箱';
    return isEn ? 'Enter your email address.' : '请输入邮箱地址';
  }
  if (!BASIC_EMAIL_RE.test(clean)) return isEn ? 'Enter a valid email address.' : '请输入有效的邮箱地址';
  return '';
}

function AuthTopBar({
  locale,
  onToggleLocale,
  themeMode,
  onToggleTheme,
}: {
  locale: 'zh' | 'en';
  onToggleLocale: () => void;
  themeMode: OsmatThemeMode;
  onToggleTheme: () => void;
}) {
  const isEn = locale === 'en';
  const resolved = resolveOsmatTheme(themeMode);
  return (
    <header className="osmat-auth-topbar">
      <a className="osmat-auth-brand-link" href="/">
        <BrandLogo size={28} variant="mark" />
        <span>Osmat</span>
      </a>
      <div className="osmat-auth-topbar-actions">
        <button
          type="button"
          className="osmat-auth-util-btn"
          onClick={onToggleLocale}
          aria-label={isEn ? '中文 · Switch to Chinese' : 'EN · 切换为英文'}
        >
          <IconGlobe size={15} />
          <span>{isEn ? '中文' : 'EN'}</span>
        </button>
        <button
          type="button"
          className="osmat-auth-util-btn"
          onClick={onToggleTheme}
          aria-label={resolved === 'dark' ? (isEn ? 'Switch to light theme' : '切换为浅色') : (isEn ? 'Switch to dark theme' : '切换为深色')}
        >
          {resolved === 'dark' ? <IconSun size={15} /> : <IconMoon size={15} />}
        </button>
      </div>
    </header>
  );
}

function VerifyEmailView({
  locale,
  onToggleLocale,
  themeMode,
  onToggleTheme,
}: {
  locale: 'zh' | 'en';
  onToggleLocale: () => void;
  themeMode: OsmatThemeMode;
  onToggleTheme: () => void;
}) {
  const isEn = locale === 'en';
  const [token] = useState(() => consumeUrlHashToken());
  const validToken = /^[A-Za-z0-9_-]{43}$/.test(token);
  const [state, setState] = useState<
    | { status: 'checking' }
    | { status: 'verified'; email: string }
    | { status: 'invalid' }
    | { status: 'failed'; error: unknown }
  >(validToken ? { status: 'checking' } : { status: 'invalid' });
  const submittedRef = useRef(false);

  useDocumentMetadata({ locale, title: resolveGatewayDocumentTitle('verify-email', locale) });

  useEffect(() => {
    if (!validToken || submittedRef.current) return;
    submittedRef.current = true;
    let cancelled = false;
    void confirmPlatformEmailVerification(token)
      .then((acc) => {
        if (!cancelled) setState({ status: 'verified', email: acc.user.email });
      })
      .catch((err) => {
        if (!cancelled) setState({ status: 'failed', error: err });
      });
    return () => { cancelled = true; };
  }, [token, validToken]);

  return (
    <div className="osmat-auth-page">
      <AuthTopBar locale={locale} onToggleLocale={onToggleLocale} themeMode={themeMode} onToggleTheme={onToggleTheme} />
      <main className="osmat-auth-main">
        <section className="osmat-auth-card" aria-live="polite">
          <div className="osmat-auth-head">
            <BrandLogo size={42} variant="badge" />
            <h1>
              {state.status === 'checking'
                ? (isEn ? 'Verifying email' : '正在验证邮箱')
                : state.status === 'verified'
                  ? (isEn ? 'Email verified' : '邮箱已验证')
                  : (isEn ? 'Verification failed' : '无法确认该链接')}
            </h1>
            <p className="osmat-auth-sub">
              {state.status === 'checking'
                ? (isEn ? 'Checking the verification link…' : '正在核验链接有效性…')
                : state.status === 'verified'
                  ? (isEn ? `${state.email} is verified and ready to bind workstations.` : `${state.email} 已完成验证，可以绑定电脑工作站并开始使用。`)
                  : state.status === 'invalid'
                    ? (isEn ? 'Verification link is invalid or incomplete.' : '验证链接无效或不完整。')
                    : platformAccountErrorMessage(state.error, isEn)}
            </p>
          </div>
          {state.status !== 'checking' ? (
            <a className="osmat-auth-submit" href="/">
              {isEn ? 'Open Osmat' : '返回 Osmat 控制台'}
            </a>
          ) : null}
        </section>
      </main>
    </div>
  );
}

export function ResetPasswordView({
  locale,
  onToggleLocale,
  themeMode,
  onToggleTheme,
}: {
  locale: 'zh' | 'en';
  onToggleLocale: () => void;
  themeMode: OsmatThemeMode;
  onToggleTheme: () => void;
}) {
  const isEn = locale === 'en';
  const [token] = useState(() => consumeUrlHashToken());
  const validToken = /^[A-Za-z0-9_-]{43}$/.test(token);
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [phase, setPhase] = useState<'ready' | 'saving' | 'changed' | 'invalid'>(validToken ? 'ready' : 'invalid');
  const [error, setError] = useState('');
  const pwRef = useRef<HTMLInputElement | null>(null);

  useDocumentMetadata({ locale, title: resolveGatewayDocumentTitle('reset-password', locale) });

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (phase === 'saving') return;
    setError('');
    if (password.length < 10) {
      setError(isEn ? 'Password must be at least 10 characters.' : '新密码至少需要 10 个字符');
      pwRef.current?.focus();
      return;
    }
    setPhase('saving');
    try {
      await confirmPlatformPasswordReset({ token, password });
      setPhase('changed');
    } catch (err) {
      setError(platformAccountErrorMessage(err, isEn));
      setPhase('ready');
    }
  };

  return (
    <div className="osmat-auth-page">
      <AuthTopBar locale={locale} onToggleLocale={onToggleLocale} themeMode={themeMode} onToggleTheme={onToggleTheme} />
      <main className="osmat-auth-main">
        <section
          className="osmat-auth-card"
          aria-live={phase === 'ready' || phase === 'saving' ? undefined : 'polite'}
        >
          <div className="osmat-auth-head">
            <BrandLogo size={42} variant="badge" />
            <h1>
              {phase === 'invalid'
                ? (isEn ? 'Link unavailable' : '重置链接无效')
                : phase === 'changed'
                  ? (isEn ? 'Password updated' : '密码已更新')
                  : (isEn ? 'Set a new password' : '设置新密码')}
            </h1>
            {phase === 'invalid' ? (
              <p className="osmat-auth-sub">{isEn ? 'This reset link is invalid or incomplete.' : '重置链接无效或不完整。'}</p>
            ) : phase === 'changed' ? (
              <p className="osmat-auth-sub">{isEn ? 'All existing web sessions have been signed out. Sign in with your new password.' : '已有网页会话已全部撤销，请使用新密码重新登录。'}</p>
            ) : null}
          </div>

          {phase === 'ready' || phase === 'saving' ? (
            <form className="osmat-auth-form" method="post" noValidate onSubmit={(e) => void onSubmit(e)}>
              <div className="osmat-auth-field">
                <label htmlFor="osmat-reset-pw">{isEn ? 'New password (10+ characters)' : '新密码（至少 10 位）'}</label>
                <div className="osmat-auth-pw-wrap">
                  <input
                    ref={pwRef}
                    id="osmat-reset-pw"
                    name="password"
                    type={showPw ? 'text' : 'password'}
                    className="osmat-auth-input"
                    autoComplete="new-password"
                    enterKeyHint="done"
                    minLength={10}
                    required
                    value={password}
                    onChange={(e) => { setPassword(e.target.value); if (error) setError(''); }}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? 'osmat-reset-pw-error' : undefined}
                  />
                  <button
                    type="button"
                    className="osmat-auth-pw-toggle"
                    aria-pressed={showPw}
                    aria-label={showPw ? (isEn ? 'Hide password' : '隐藏密码') : (isEn ? 'Show password' : '显示密码')}
                    onClick={() => setShowPw((v) => !v)}
                  >
                    {showPw ? <IconEyeOff size={17} /> : <IconEye size={17} />}
                  </button>
                </div>
              </div>
              {error ? <p id="osmat-reset-pw-error" className="osmat-auth-alert is-error" role="alert">{error}</p> : null}
              <button type="submit" className="osmat-auth-submit" disabled={phase === 'saving'}>
                {phase === 'saving' ? (isEn ? 'Updating…' : '正在更新…') : (isEn ? 'Update password' : '更新密码')}
              </button>
            </form>
          ) : (
            <a className="osmat-auth-submit" href="/">
              {isEn ? 'Back to sign in' : '返回登录'}
            </a>
          )}
        </section>
      </main>
    </div>
  );
}

function BootSkeleton({ locale }: { locale: 'zh' | 'en' }) {
  useDocumentMetadata({ locale, title: resolveGatewayDocumentTitle('boot', locale) });
  return (
    <div className="osmat-boot-shell" role="status" aria-label={locale === 'en' ? 'Connecting to Osmat' : '正在连接 Osmat'}>
      <aside className="osmat-boot-sidebar" aria-hidden="true">
        <div className="osmat-skeleton-card" style={{ height: 32, width: 120 }} />
        <div className="osmat-skeleton-card" style={{ height: 38 }} />
        <div className="osmat-skeleton-card" style={{ height: 34 }} />
        <div className="osmat-skeleton-card" style={{ height: 48 }} />
        <div className="osmat-skeleton-card" style={{ height: 48, opacity: 0.72 }} />
        <div className="osmat-skeleton-card" style={{ height: 48, opacity: 0.48 }} />
      </aside>
      <main className="osmat-boot-main" aria-hidden="true">
        <div className="osmat-boot-header">
          <div className="osmat-skeleton-card" style={{ height: 22, width: 180 }} />
        </div>
        <div className="osmat-boot-stage">
          <BrandLogo size={46} variant="badge" />
          <div className="osmat-skeleton-card" style={{ height: 26, width: 220 }} />
          <div className="osmat-skeleton-card" style={{ height: 96, width: 'min(680px, 100%)', borderRadius: 20 }} />
        </div>
      </main>
      <span className="visually-hidden">{locale === 'en' ? 'Connecting to Osmat…' : '正在连接 Osmat…'}</span>
    </div>
  );
}

export function AccountGateView({
  locale,
  onToggleLocale,
  themeMode,
  onToggleTheme,
  notice,
  onAuthenticated,
}: {
  locale: 'zh' | 'en';
  onToggleLocale: () => void;
  themeMode: OsmatThemeMode;
  onToggleTheme: () => void;
  notice?: string;
  onAuthenticated: (account: PlatformAccountView) => void;
}) {
  const isEn = locale === 'en';
  const [needsSetup, setNeedsSetup] = useState<boolean | null>(null);
  const [mode, setMode] = useState<'signin' | 'forgot'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [errorField, setErrorField] = useState<'email' | 'password' | 'form' | null>(null);
  const [resetSent, setResetSent] = useState('');
  const emailRef = useRef<HTMLInputElement | null>(null);
  const pwRef = useRef<HTMLInputElement | null>(null);

  const clearError = () => {
    setError('');
    setErrorField(null);
  };
  const loginEmailInvalid = mode === 'signin' && Boolean(error) && (errorField === 'email' || errorField === 'form');
  const loginPwInvalid = mode === 'signin' && Boolean(error) && (errorField === 'password' || errorField === 'form');

  useDocumentMetadata({
    locale,
    title: resolveGatewayDocumentTitle(mode === 'forgot' ? 'forgot-password' : needsSetup ? 'setup' : 'signin', locale),
  });

  useEffect(() => {
    let cancelled = false;
    void fetchPlatformAuthStatus()
      .then((res) => { if (!cancelled) setNeedsSetup(Boolean(res.needs_setup)); })
      .catch(() => { if (!cancelled) setNeedsSetup(false); });
    return () => { cancelled = true; };
  }, []);

  const submitSignIn = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    clearError();
    setResetSent('');
    const emailErr = validateGatewayEmail(email, isEn, false);
    if (emailErr) {
      setError(emailErr);
      setErrorField('email');
      emailRef.current?.focus();
      return;
    }
    const cleanEmail = email.trim();
    if (needsSetup && password.length < 10) {
      setError(isEn ? 'Password must be at least 10 characters.' : '密码至少需要 10 个字符');
      setErrorField('password');
      pwRef.current?.focus();
      return;
    }
    if (!needsSetup && !password) {
      setError(isEn ? 'Enter your password.' : '请输入密码');
      setErrorField('password');
      pwRef.current?.focus();
      return;
    }
    setBusy(true);
    try {
      const acc = needsSetup
        ? await setupPlatformAdmin({
            email: cleanEmail,
            password,
            ...(displayName.trim() ? { display_name: displayName.trim() } : {}),
          })
        : await loginPlatformAccount({ email: cleanEmail, password });
      onAuthenticated(acc);
    } catch (err) {
      setError(platformAccountErrorMessage(err, isEn));
      setErrorField('form');
    } finally {
      setBusy(false);
    }
  };

  const submitForgot = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    clearError();
    setResetSent('');
    const emailErr = validateGatewayEmail(email, isEn, true);
    if (emailErr) {
      setError(emailErr);
      setErrorField('email');
      emailRef.current?.focus();
      return;
    }
    setBusy(true);
    try {
      await requestPlatformPasswordReset(email.trim());
      setResetSent(isEn ? 'If this email exists, a reset link has been sent.' : '若该邮箱已注册，重置邮件已发送，请查收收件箱。');
    } catch (err) {
      setError(platformAccountErrorMessage(err, isEn));
      setErrorField('email');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="osmat-auth-page">
      <AuthTopBar locale={locale} onToggleLocale={onToggleLocale} themeMode={themeMode} onToggleTheme={onToggleTheme} />
      <main className="osmat-auth-main">
        <section className="osmat-auth-card" aria-labelledby="osmat-auth-heading">
          <div className="osmat-auth-head">
            <BrandLogo size={42} variant="badge" />
            <h1 id="osmat-auth-heading">
              {needsSetup === null
                ? 'Osmat'
                : mode === 'forgot'
                  ? (isEn ? 'Reset password' : '找回密码')
                  : needsSetup
                    ? (isEn ? 'Create administrator account' : '初始化管理员账号')
                    : (isEn ? 'Sign in to Osmat' : '登录 Osmat')}
            </h1>
          </div>

          {notice ? <p className="osmat-auth-alert is-notice" role="status">{notice}</p> : null}

          {needsSetup === null ? (
            <div className="osmat-auth-form" role="status" aria-busy="true">
              <div className="osmat-skeleton-card" style={{ height: 46 }} />
              <div className="osmat-skeleton-card" style={{ height: 46 }} />
              <div className="osmat-skeleton-card" style={{ height: 46 }} />
            </div>
          ) : mode === 'forgot' ? (
            <form className="osmat-auth-form" method="post" noValidate onSubmit={(e) => void submitForgot(e)}>
              <div className="osmat-auth-field">
                <label htmlFor="osmat-forgot-email">{isEn ? 'Email' : '邮箱'}</label>
                <input
                  ref={emailRef}
                  id="osmat-forgot-email"
                  name="email"
                  type="email"
                  className="osmat-auth-input"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="done"
                  required
                  value={email}
                  onChange={(e) => { setEmail(e.target.value); if (error) clearError(); }}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? 'osmat-forgot-email-error' : undefined}
                />
              </div>
              {error ? <p id="osmat-forgot-email-error" className="osmat-auth-alert is-error" role="alert">{error}</p> : null}
              {resetSent ? <p className="osmat-auth-alert is-ok" role="status">{resetSent}</p> : null}
              <button type="submit" className="osmat-auth-submit" disabled={busy}>
                {busy ? (isEn ? 'Sending…' : '正在发送…') : (isEn ? 'Send reset link' : '发送重置邮件')}
              </button>
              <div style={{ textAlign: 'center' }}>
                <button
                  type="button"
                  className="osmat-auth-link-btn"
                  onClick={() => { setMode('signin'); clearError(); setResetSent(''); }}
                >
                  {isEn ? 'Back to sign in' : '返回登录'}
                </button>
              </div>
            </form>
          ) : (
            <form className="osmat-auth-form" method="post" noValidate onSubmit={(e) => void submitSignIn(e)}>
              {needsSetup ? (
                <div className="osmat-auth-field">
                  <label htmlFor="osmat-setup-name">{isEn ? 'Display name' : '显示名称'}</label>
                  <input
                    id="osmat-setup-name"
                    name="display_name"
                    type="text"
                    className="osmat-auth-input"
                    autoComplete="name"
                    enterKeyHint="next"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                  />
                </div>
              ) : null}

              <div className="osmat-auth-field">
                <label htmlFor="osmat-login-email">{isEn ? 'Email' : '邮箱'}</label>
                <input
                  ref={emailRef}
                  id="osmat-login-email"
                  name="email"
                  type="email"
                  className="osmat-auth-input"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="next"
                  required
                  value={email}
                  onChange={(e) => { setEmail(e.target.value); if (error && (errorField === 'email' || errorField === 'form')) clearError(); }}
                  aria-invalid={loginEmailInvalid || undefined}
                  aria-describedby={loginEmailInvalid ? 'osmat-login-error' : undefined}
                />
              </div>

              <div className="osmat-auth-field">
                <div className="osmat-auth-label-row">
                  <label htmlFor="osmat-login-password">
                    {needsSetup ? (isEn ? 'Password (10+ characters)' : '密码（至少 10 位）') : (isEn ? 'Password' : '密码')}
                  </label>
                  {!needsSetup ? (
                    <button
                      type="button"
                      className="osmat-auth-link-btn"
                      onClick={() => { setMode('forgot'); clearError(); setResetSent(''); }}
                    >
                      {isEn ? 'Forgot password?' : '忘记密码？'}
                    </button>
                  ) : null}
                </div>
                <div className="osmat-auth-pw-wrap">
                  <input
                    ref={pwRef}
                    id="osmat-login-password"
                    name="password"
                    type={showPw ? 'text' : 'password'}
                    className="osmat-auth-input"
                    autoComplete={needsSetup ? 'new-password' : 'current-password'}
                    enterKeyHint="done"
                    minLength={needsSetup ? 10 : undefined}
                    required
                    value={password}
                    onChange={(e) => { setPassword(e.target.value); if (error && (errorField === 'password' || errorField === 'form')) clearError(); }}
                    aria-invalid={loginPwInvalid || undefined}
                    aria-describedby={loginPwInvalid ? 'osmat-login-error' : undefined}
                  />
                  <button
                    type="button"
                    className="osmat-auth-pw-toggle"
                    aria-pressed={showPw}
                    aria-label={showPw ? (isEn ? 'Hide password' : '隐藏密码') : (isEn ? 'Show password' : '显示密码')}
                    onClick={() => setShowPw((v) => !v)}
                  >
                    {showPw ? <IconEyeOff size={17} /> : <IconEye size={17} />}
                  </button>
                </div>
              </div>

              {error ? <p id="osmat-login-error" className="osmat-auth-alert is-error" role="alert">{error}</p> : null}

              <button type="submit" className="osmat-auth-submit" disabled={busy}>
                {busy
                  ? (needsSetup ? (isEn ? 'Creating…' : '正在创建…') : (isEn ? 'Signing in…' : '正在登录…'))
                  : (needsSetup ? (isEn ? 'Create account' : '创建管理员账号') : (isEn ? 'Sign in' : '登录 Osmat'))}
              </button>
            </form>
          )}

          <footer className="osmat-auth-footer">
            <span>{isEn ? 'Osmat Cloud Workbench' : 'Osmat 云端工作台'}</span>
            <a href="https://github.com/xiaoran7/Osmat/releases" target="_blank" rel="noopener noreferrer">
              <span>{isEn ? 'Download Desktop & Android' : '下载桌面端与手机端'}</span>
              <IconExternalLink size={13} />
            </a>
          </footer>
        </section>
      </main>
    </div>
  );
}

export function PlatformGatewayShell({ children }: { children: ReactNode }) {
  const enabled = isPlatformGatewayBuild();
  const [locale, setLocaleState] = useState<'zh' | 'en'>(readStoredLocale);
  const [themeMode, setThemeMode] = useState<OsmatThemeMode>(readStoredOsmatTheme);
  const [account, setAccount] = useState<PlatformAccountView | null | undefined>(enabled ? undefined : null);
  const [bootError, setBootError] = useState<unknown>(null);
  const [authNoticeKey, setAuthNoticeKey] = useState<'' | 'expired'>('');
  const recheckingRef = useRef(false);

  const toggleLocale = useCallback(() => {
    setLocaleState((prev) => {
      const next = prev === 'en' ? 'zh' : 'en';
      persistStoredLocale(next);
      syncDocumentLanguage(next);
      return next;
    });
  }, []);

  const toggleTheme = useCallback(() => {
    setThemeMode((prev) => {
      const next: OsmatThemeMode = resolveOsmatTheme(prev) === 'dark' ? 'light' : 'dark';
      applyOsmatTheme(next);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!enabled) return;
    applyOsmatTheme(themeMode);
  }, [enabled, themeMode]);

  const pathname = typeof window !== 'undefined' ? window.location.pathname : '/';
  const isVerifyEmailRoute = enabled && (pathname === '/verify-email' || pathname.startsWith('/verify-email/'));
  const isResetPasswordRoute = enabled && (pathname === '/reset-password' || pathname.startsWith('/reset-password/'));
  const isGatewayErrorView = enabled && !isVerifyEmailRoute && !isResetPasswordRoute && bootError !== null && !account;

  useDocumentMetadata({
    locale,
    title: resolveGatewayDocumentTitle('gateway-error', locale),
    enabled: isGatewayErrorView,
  });

  const refreshAccount = useCallback(async (): Promise<PlatformAccountView | null> => {
    setBootError(null);
    try {
      const next = await fetchPlatformAccount();
      setAccount(next);
      return next;
    } catch (err) {
      setBootError(err);
      return null;
    }
  }, []);

  useEffect(() => {
    if (!enabled || isVerifyEmailRoute || isResetPasswordRoute) return;
    void refreshAccount();
  }, [enabled, isResetPasswordRoute, isVerifyEmailRoute, refreshAccount]);

  const signOut = useCallback(async () => {
    await performPlatformSignOut();
    setLocaleState(readStoredLocale());
    setAuthNoticeKey('');
    setAccount(null);
  }, []);

  const notifyAuthExpired = useCallback(() => {
    if (recheckingRef.current) return;
    recheckingRef.current = true;
    void recheckPlatformAuthSession()
      .then((expired) => {
        if (expired) {
          setLocaleState(readStoredLocale());
          setAuthNoticeKey('expired');
          setAccount(null);
        }
      })
      .catch(() => { /* keep active view on transient network glitch */ })
      .finally(() => { recheckingRef.current = false; });
  }, []);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    const onExpired = () => notifyAuthExpired();
    window.addEventListener(PLATFORM_AUTH_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(PLATFORM_AUTH_EXPIRED_EVENT, onExpired);
  }, [enabled, notifyAuthExpired]);

  const ctxValue = useMemo(
    () => ({
      enabled,
      account: account ?? null,
      setAccount: (next: PlatformAccountView | null) => setAccount(next),
      refreshAccount,
      signOut,
      notifyAuthExpired,
    }),
    [account, enabled, notifyAuthExpired, refreshAccount, signOut],
  );

  if (!enabled) return <>{children}</>;

  if (isVerifyEmailRoute) {
    return (
      <VerifyEmailView
        locale={locale}
        onToggleLocale={toggleLocale}
        themeMode={themeMode}
        onToggleTheme={toggleTheme}
      />
    );
  }

  if (isResetPasswordRoute) {
    return (
      <ResetPasswordView
        locale={locale}
        onToggleLocale={toggleLocale}
        themeMode={themeMode}
        onToggleTheme={toggleTheme}
      />
    );
  }

  if (bootError !== null && !account) {
    const isEn = locale === 'en';
    return (
      <div className="osmat-auth-page">
        <AuthTopBar locale={locale} onToggleLocale={toggleLocale} themeMode={themeMode} onToggleTheme={toggleTheme} />
        <main className="osmat-auth-main">
          <section className="osmat-auth-card" role="alert">
            <div className="osmat-auth-head">
              <BrandLogo size={42} variant="badge" />
              <h1>{isEn ? 'Unable to reach Osmat Gateway' : '暂时无法连接 Osmat 网关'}</h1>
              <p className="osmat-auth-sub">{platformAccountErrorMessage(bootError, isEn)}</p>
            </div>
            <button type="button" className="osmat-auth-submit" onClick={() => void refreshAccount()}>
              <IconRefresh size={16} />
              <span>{isEn ? 'Retry' : '重新连接'}</span>
            </button>
          </section>
        </main>
      </div>
    );
  }

  if (account === undefined) {
    return <BootSkeleton locale={locale} />;
  }

  if (account === null) {
    const authNotice = authNoticeKey === 'expired'
      ? (locale === 'en' ? 'Your session expired. Sign in again.' : '登录状态已过期，请重新登录。')
      : undefined;
    return (
      <AccountGateView
        locale={locale}
        onToggleLocale={toggleLocale}
        themeMode={themeMode}
        onToggleTheme={toggleTheme}
        notice={authNotice}
        onAuthenticated={(signedIn) => {
          setAuthNoticeKey('');
          setAccount(signedIn);
        }}
      />
    );
  }

  return (
    <PlatformGatewayContext.Provider value={ctxValue}>
      {children}
    </PlatformGatewayContext.Provider>
  );
}
