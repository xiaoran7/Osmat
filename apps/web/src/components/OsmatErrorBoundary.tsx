/**
 * Osmat — Resilient React Error Boundary with 1-Shot Auto-Recovery (`OsmatErrorBoundary.tsx`).
 * Prevents transient runtime/render glitches during reconnect or background resume from
 * leaving a dead blank white screen on Android WebView or desktop browsers.
 * Author: Tanner
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { MESSAGES, type OsmatLocale } from '../i18n/messages';

export type ErrorBoundaryVariant = 'stage' | 'sidebar' | 'modal';

export interface OsmatErrorBoundaryProps {
  children: ReactNode;
  scope?: string;
  locale?: OsmatLocale;
  onDismiss?: () => void;
  dismissLabel?: string;
  variant?: ErrorBoundaryVariant;
}

interface OsmatErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  autoRetryCount: number;
}

export function resolveBoundaryLocale(locale?: OsmatLocale): OsmatLocale {
  if (locale === 'en' || locale === 'zh') return locale;
  if (typeof document !== 'undefined') {
    const docLang = document.documentElement?.lang?.toLowerCase() ?? '';
    if (docLang.startsWith('en')) return 'en';
    if (docLang.startsWith('zh')) return 'zh';
  }
  if (typeof navigator !== 'undefined') {
    const navLang = navigator.language?.toLowerCase() ?? '';
    if (navLang.startsWith('en')) return 'en';
  }
  return 'zh';
}

export class OsmatErrorBoundary extends Component<OsmatErrorBoundaryProps, OsmatErrorBoundaryState> {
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

  private handleDismiss = (): void => {
    this.setState({ hasError: false, errorMessage: '', autoRetryCount: 0 });
    this.props.onDismiss?.();
  };

  private wrapForVariant(content: ReactNode): ReactNode {
    if (this.props.variant === 'sidebar') {
      return <aside className="osmat-context-sidebar osmat-error-sidebar">{content}</aside>;
    }
    if (this.props.variant === 'modal') {
      return (
        <div className="osmat-lazy-modal-backdrop">
          <div className="remote-modal-card osmat-error-modal-card">{content}</div>
        </div>
      );
    }
    return content;
  }

  override render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    const msg = MESSAGES[resolveBoundaryLocale(this.props.locale)];
    if (this.state.autoRetryCount === 0) {
      return this.wrapForVariant(
        <div
          className="osmat-error-boundary is-recovering"
          role="status"
          aria-live="polite"
          data-error-scope={this.props.scope}
        >
          <span className="osmat-text-shimmer is-inline">{msg.errorBoundaryRecovering}</span>
        </div>,
      );
    }
    return this.wrapForVariant(
      <div className="osmat-error-boundary" role="alert" data-error-scope={this.props.scope}>
        <strong className="osmat-error-title">{msg.errorBoundaryTitle}</strong>
        <p className="osmat-error-desc">{msg.errorBoundaryDesc}</p>
        <div className="osmat-error-actions">
          <button type="button" className="btn btn-compact btn-primary" onClick={this.handleRecover}>
            {msg.errorBoundaryRetry}
          </button>
          {this.props.onDismiss ? (
            <button type="button" className="btn btn-compact btn-subtle" onClick={this.handleDismiss}>
              {this.props.dismissLabel ?? msg.errorBoundaryBackToChat}
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-compact btn-subtle"
            onClick={() => {
              if (typeof window !== 'undefined') window.location.reload();
            }}
          >
            {msg.errorBoundaryReload}
          </button>
        </div>
        {this.state.errorMessage ? (
          <details className="osmat-error-details">
            <summary>{msg.errorBoundaryTechnicalDetails}</summary>
            <pre className="osmat-error-details-body">{this.state.errorMessage}</pre>
          </details>
        ) : null}
      </div>,
    );
  }
}
