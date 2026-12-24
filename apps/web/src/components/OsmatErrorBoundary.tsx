/**
 * Osmat — Resilient React Error Boundary with 1-Shot Auto-Recovery (`OsmatErrorBoundary.tsx`).
 * Prevents transient runtime/render glitches during reconnect or background resume from
 * leaving a dead blank white screen on Android WebView or desktop browsers.
 * Author: Tanner
 */
import { Component, type ContextType, type ErrorInfo, type ReactNode } from 'react';
import { I18nContext, MESSAGES, type OsmatLocale } from '../i18n/messages';
import { isPlainObject, LEGACY_GATEWAY_LOCALE_KEY, UI_PREFS_STORAGE_KEY } from '../utils/useDocumentMetadata';

interface OsmatErrorBoundaryProps {
  children: ReactNode;
  scope?: string;
}

interface OsmatErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  autoRetryCount: number;
}

function resolveFallbackLocale(): OsmatLocale {
  const storage =
    typeof window !== 'undefined' && window.localStorage
      ? window.localStorage
      : typeof localStorage !== 'undefined'
        ? localStorage
        : null;
  if (storage) {
    for (const key of [UI_PREFS_STORAGE_KEY, LEGACY_GATEWAY_LOCALE_KEY]) {
      try {
        const raw = storage.getItem(key);
        const parsed: unknown = raw ? JSON.parse(raw) : null;
        if (isPlainObject(parsed) && (parsed.locale === 'en' || parsed.locale === 'zh')) {
          return parsed.locale;
        }
      } catch { /* ignore */ }
    }
  }
  if (typeof document !== 'undefined') {
    const lang = (document.documentElement?.lang ?? '').trim();
    if (/^en\b/i.test(lang)) return 'en';
  }
  return 'zh';
}

export class OsmatErrorBoundary extends Component<OsmatErrorBoundaryProps, OsmatErrorBoundaryState> {
  static override contextType = I18nContext;
  declare context: ContextType<typeof I18nContext>;

  private retryTimer: number | null = null;

  constructor(props: OsmatErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, errorMessage: '', autoRetryCount: 0 };
  }

  static getDerivedStateFromError(error: Error): Partial<OsmatErrorBoundaryState> {
    return {
      hasError: true,
      errorMessage: error?.message || 'Unexpected rendering error',
    };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Attempt one automatic silent recovery for transient background-resume/reconnect glitches.
    if (this.state.autoRetryCount === 0 && typeof window !== 'undefined') {
      this.retryTimer = window.setTimeout(() => {
        this.retryTimer = null;
        this.setState((prev) => ({
          hasError: false,
          errorMessage: '',
          autoRetryCount: prev.autoRetryCount + 1,
        }));
      }, 220);
    }
  }

  override componentWillUnmount(): void {
    if (this.retryTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private handleRecover = (): void => {
    this.setState({ hasError: false, errorMessage: '', autoRetryCount: 0 });
  };

  override render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    const locale = this.context?.locale ?? resolveFallbackLocale();
    const t = this.context?.t ?? MESSAGES[locale];
    if (this.state.autoRetryCount === 0) {
      return (
        <div
          role="status"
          aria-live="polite"
          style={{
            display: 'flex',
            flex: 1,
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
            minHeight: 160,
            color: 'var(--remote-secondary, #475569)',
            fontSize: 14,
          }}
        >
          {t.errorBoundaryRecovering}
        </div>
      );
    }
    return (
      <div
        role="alert"
        style={{
          display: 'flex',
          flex: 1,
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 12,
          padding: 24,
          minHeight: 200,
          textAlign: 'center',
          color: 'var(--remote-ink, #16221c)',
        }}
      >
        <strong style={{ fontSize: 15, fontWeight: 600 }}>{t.errorBoundaryTitle}</strong>
        <p style={{ margin: 0, maxWidth: 360, fontSize: 13, color: 'var(--remote-muted, #64748b)' }}>
          {this.state.errorMessage}
        </p>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="btn btn-compact btn-primary" onClick={this.handleRecover}>
            {t.errorBoundaryRecoverNow}
          </button>
          <button
            type="button"
            className="btn btn-compact btn-subtle"
            onClick={() => {
              if (typeof window !== 'undefined') window.location.reload();
            }}
          >
            {t.errorBoundaryReloadPage}
          </button>
        </div>
      </div>
    );
  }
}
