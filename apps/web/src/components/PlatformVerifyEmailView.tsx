/**
 * Osmat Cloud Platform Gateway Auth Top Bar & Email Verification View (`PlatformVerifyEmailView.tsx`).
 * Scrubs URL hash/query tokens on mount to avoid referer/history leaks, classifies permanent token
 * rejections (400/404/410) vs transient errors, and provides safe retry for transient failures.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  confirmPlatformEmailVerification,
  confirmPlatformPasswordReset,
  isPermanentVerificationTokenError,
  platformAccountErrorMessage,
  readUrlHashToken,
  scrubUrlHashToken,
} from '../lib/platformGateway';
import { resolveOsmatTheme, type OsmatThemeMode } from './Primitives';
import { BrandLogo } from './BrandLogo';
import { IconEye, IconEyeOff, IconGlobe, IconMoon, IconRefresh, IconSun } from './Icons';
import { resolveGatewayDocumentTitle, useDocumentMetadata } from '../utils/useDocumentMetadata';

export function AuthTopBar({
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

type VerifyEmailState =
  | { status: 'checking'; retrying: boolean }
  | { status: 'verified'; email: string }
  | { status: 'invalid'; error?: unknown }
  | { status: 'failed'; error: unknown };

export function VerifyEmailView({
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
  const [token] = useState(() => readUrlHashToken());
  const validToken = /^[A-Za-z0-9_-]{43}$/.test(token);
  const [state, setState] = useState<VerifyEmailState>(
    validToken ? { status: 'checking', retrying: false } : { status: 'invalid' },
  );
  const inFlightRef = useRef(false);
  const reqIdRef = useRef(0);
  const mountedRef = useRef(true);

  useDocumentMetadata({ locale, title: resolveGatewayDocumentTitle('verify-email', locale) });

  useEffect(() => {
    scrubUrlHashToken();
  }, []);

  const runVerification = useCallback((retrying: boolean) => {
    if (!validToken || inFlightRef.current) return;
    inFlightRef.current = true;
    const reqId = ++reqIdRef.current;
    setState({ status: 'checking', retrying });
    void confirmPlatformEmailVerification(token)
      .then((acc) => {
        if (!mountedRef.current || reqIdRef.current !== reqId) return;
        setState({ status: 'verified', email: acc.user.email });
      })
      .catch((err) => {
        if (!mountedRef.current || reqIdRef.current !== reqId) return;
        if (isPermanentVerificationTokenError(err)) {
          setState({ status: 'invalid', error: err });
        } else {
          setState({ status: 'failed', error: err });
        }
      })
      .finally(() => {
        if (reqIdRef.current === reqId) {
          inFlightRef.current = false;
        }
      });
  }, [token, validToken]);

  useEffect(() => {
    mountedRef.current = true;
    if (validToken) runVerification(false);
    return () => {
      mountedRef.current = false;
      reqIdRef.current += 1;
      inFlightRef.current = false;
    };
  }, [runVerification, validToken]);

  const showRetryActions = state.status === 'failed' || (state.status === 'checking' && state.retrying);

  return (
    <div className="osmat-auth-page">
      <AuthTopBar locale={locale} onToggleLocale={onToggleLocale} themeMode={themeMode} onToggleTheme={onToggleTheme} />
      <main className="osmat-auth-main">
        <section className="osmat-auth-card" aria-live={state.status === 'failed' ? undefined : 'polite'}>
          <div className="osmat-auth-head">
            <BrandLogo size={42} variant="badge" />
            <h1>
              {state.status === 'checking'
                ? (isEn ? 'Verifying email' : '正在验证邮箱')
                : state.status === 'verified'
                  ? (isEn ? 'Email verified' : '邮箱已验证')
                  : (isEn ? 'Verification failed' : '无法确认该链接')}
            </h1>
            {state.status !== 'failed' ? (
              <p className="osmat-auth-sub">
                {state.status === 'checking'
                  ? (isEn ? 'Checking the verification link…' : '正在核验链接有效性…')
                  : state.status === 'verified'
                    ? (isEn ? `${state.email} is verified and ready to bind workstations.` : `${state.email} 已完成验证，可以绑定电脑工作站并开始使用。`)
                    : state.error
                      ? platformAccountErrorMessage(state.error, isEn)
                      : (isEn ? 'Verification link is invalid or incomplete.' : '验证链接无效或不完整。')}
              </p>
            ) : null}
          </div>

          {showRetryActions ? (
            <div className="osmat-auth-form">
              {state.status === 'failed' ? (
                <p className="osmat-auth-alert is-error" role="alert">
                  {platformAccountErrorMessage(state.error, isEn)}
                </p>
              ) : null}
              <button
                type="button"
                className="osmat-auth-submit"
                disabled={state.status === 'checking'}
                onClick={() => runVerification(true)}
              >
                <IconRefresh size={16} />
                <span>{state.status === 'checking' ? (isEn ? 'Retrying…' : '正在重试…') : (isEn ? 'Retry' : '重试')}</span>
              </button>
              <div style={{ textAlign: 'center' }}>
                <a className="osmat-auth-link-btn" href="/">
                  {isEn ? 'Open Osmat' : '返回 Osmat 控制台'}
                </a>
              </div>
            </div>
          ) : state.status !== 'checking' ? (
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
  const [token] = useState(() => readUrlHashToken());
  const validToken = /^[A-Za-z0-9_-]{43}$/.test(token);
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [phase, setPhase] = useState<'ready' | 'saving' | 'changed' | 'invalid'>(validToken ? 'ready' : 'invalid');
  const [error, setError] = useState('');
  const pwRef = useRef<HTMLInputElement | null>(null);

  useDocumentMetadata({ locale, title: resolveGatewayDocumentTitle('reset-password', locale) });

  useEffect(() => {
    scrubUrlHashToken();
  }, []);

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
