/**
 * Osmat — Resilient React Error Boundary with 1-Shot Auto-Recovery (`OsmatErrorBoundary.tsx`).
 * Prevents transient runtime/render glitches during reconnect or background resume from
 * leaving a dead blank white screen on Android WebView or desktop browsers.
 * Provides bilingual (`zh`/`en`) recovery UI, container-matched variants, sanitized diagnostic
 * capture (`error.stack` + `componentStack`), and one-click report copy with selectable fallback.
 * Author: Tanner
 */
import { Component, createRef, type ErrorInfo, type ReactNode } from 'react';
import { MESSAGES, type OsmatLocale } from '../i18n/messages';
import { IconCheck, IconChevronDown, IconChevronRight, IconCopy } from './Icons';
import {
  formatDiagnosticReport,
  readSafeErrorFields,
  readSafeUserAgent,
  resolveErrorBoundaryLocale,
  sanitizeDiagnosticText,
  type DiagnosticReportInput,
} from './errorBoundaryDiagnostics';

export {
  formatDiagnosticReport,
  resolveErrorBoundaryLocale,
  sanitizeDiagnosticText,
  type DiagnosticReportInput,
};
export const resolveBoundaryLocale = resolveErrorBoundaryLocale;

export type ErrorBoundaryVariant = 'stage' | 'sidebar' | 'modal';
export type DiagnosticCopyStatus = 'idle' | 'copied' | 'fallback';

export interface OsmatErrorBoundaryProps {
  children: ReactNode;
  scope?: string;
  locale?: OsmatLocale;
  onDismiss?: () => void;
  dismissLabel?: string;
  variant?: ErrorBoundaryVariant;
  resetKey?: string | number | null;
}

export interface OsmatErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  errorStack: string;
  componentStack: string;
  occurredAt: string;
  autoRetryCount: number;
  detailsOpen: boolean;
  copyStatus: DiagnosticCopyStatus;
}

const COPY_FEEDBACK_RESET_MS = 2200;

const INITIAL_STATE: OsmatErrorBoundaryState = {
  hasError: false,
  errorMessage: '',
  errorStack: '',
  componentStack: '',
  occurredAt: '',
  autoRetryCount: 0,
  detailsOpen: false,
  copyStatus: 'idle',
};

export class OsmatErrorBoundary extends Component<OsmatErrorBoundaryProps, OsmatErrorBoundaryState> {
  private retryTimer: number | null = null;
  private copyResetTimer: number | null = null;
  private isUnmounted = false;
  private detailsTextareaRef = createRef<HTMLTextAreaElement>();

  constructor(props: OsmatErrorBoundaryProps) {
    super(props);
    this.state = { ...INITIAL_STATE };
  }

  static getDerivedStateFromError(error: Error): Partial<OsmatErrorBoundaryState> {
    const { message, stack } = readSafeErrorFields(error);
    return {
      hasError: true,
      errorMessage: message,
      errorStack: stack,
      occurredAt: new Date().toISOString(),
      copyStatus: 'idle',
    };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    const { message, stack } = readSafeErrorFields(error);
    const componentStack = sanitizeDiagnosticText(info?.componentStack);
    this.setState((prev) => ({
      errorMessage: prev.errorMessage || message,
      errorStack: prev.errorStack || stack,
      componentStack: componentStack || prev.componentStack,
    }));

    // Attempt one automatic silent recovery for transient background-resume/reconnect glitches.
    if (this.state.autoRetryCount === 0 && typeof window !== 'undefined') {
      this.retryTimer = window.setTimeout(() => {
        this.retryTimer = null;
        if (this.isUnmounted) return;
        this.setState((prev) => ({
          ...INITIAL_STATE,
          autoRetryCount: prev.autoRetryCount + 1,
        }));
      }, 220);
    }
  }

  override componentDidUpdate(prevProps: OsmatErrorBoundaryProps): void {
    if ((this.state.hasError || this.state.autoRetryCount > 0) && prevProps.resetKey !== this.props.resetKey) {
      this.clearTimers();
      this.setState({ ...INITIAL_STATE });
    }
  }

  override componentWillUnmount(): void {
    this.isUnmounted = true;
    this.clearTimers();
  }

  private clearTimers(): void {
    if (typeof window === 'undefined') return;
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.copyResetTimer !== null) {
      window.clearTimeout(this.copyResetTimer);
      this.copyResetTimer = null;
    }
  }

  private buildDiagnosticReport(): string {
    return formatDiagnosticReport({
      scope: this.props.scope,
      timestamp: this.state.occurredAt || new Date().toISOString(),
      userAgent: readSafeUserAgent(),
      errorMessage: this.state.errorMessage,
      errorStack: this.state.errorStack,
      componentStack: this.state.componentStack,
    });
  }

  private handleRecover = (): void => {
    this.clearTimers();
    this.setState({ ...INITIAL_STATE });
  };

  private handleDismiss = (): void => {
    this.clearTimers();
    this.setState({ ...INITIAL_STATE });
    this.props.onDismiss?.();
  };

  private handleReload = (): void => {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  private handleToggleDetails = (): void => {
    this.setState((prev) => ({ detailsOpen: !prev.detailsOpen }));
  };

  private handleCopyReport = async (): Promise<void> => {
    const report = this.buildDiagnosticReport();
    if (this.copyResetTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.copyResetTimer);
      this.copyResetTimer = null;
    }
    try {
      if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(report);
      if (this.isUnmounted) return;
      this.setState({ copyStatus: 'copied' });
      if (typeof window !== 'undefined') {
        this.copyResetTimer = window.setTimeout(() => {
          this.copyResetTimer = null;
          if (!this.isUnmounted) {
            this.setState({ copyStatus: 'idle' });
          }
        }, COPY_FEEDBACK_RESET_MS);
      }
    } catch {
      if (this.isUnmounted) return;
      this.setState({ copyStatus: 'fallback', detailsOpen: true }, () => {
        try {
          this.detailsTextareaRef.current?.focus();
          this.detailsTextareaRef.current?.select();
        } catch {
          /* ignore focus/select errors in non-DOM environments */
        }
      });
    }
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
    const msg = MESSAGES[resolveErrorBoundaryLocale(this.props.locale)];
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

    const scopeSlug = (this.props.scope || 'default').replace(/[^a-z0-9_-]/gi, '-');
    const detailsId = `osmat-error-details-${scopeSlug}`;
    const isCopied = this.state.copyStatus === 'copied';
    const diagnosticReport = this.state.detailsOpen ? this.buildDiagnosticReport() : '';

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
          <button type="button" className="btn btn-compact btn-subtle" onClick={this.handleReload}>
            {msg.errorBoundaryReload}
          </button>
          <button
            type="button"
            className="btn btn-compact btn-subtle osmat-error-btn-icon"
            onClick={() => {
              void this.handleCopyReport();
            }}
          >
            {isCopied ? <IconCheck size={14} /> : <IconCopy size={14} />}
            <span>{isCopied ? msg.errorBoundaryCopied : msg.errorBoundaryCopyReport}</span>
          </button>
        </div>

        <div className="osmat-error-details-wrap">
          <button
            type="button"
            className="btn btn-compact btn-subtle osmat-error-btn-icon"
            aria-expanded={this.state.detailsOpen}
            aria-controls={detailsId}
            onClick={this.handleToggleDetails}
          >
            {this.state.detailsOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
            <span>{this.state.detailsOpen ? msg.errorBoundaryHideDetails : msg.errorBoundaryTechnicalDetails}</span>
          </button>

          {this.state.detailsOpen ? (
            <div id={detailsId} className="osmat-error-details-panel">
              {this.state.copyStatus === 'fallback' ? (
                <p role="status" aria-live="polite" className="osmat-error-copy-hint">
                  {msg.errorBoundaryCopyFallbackHint}
                </p>
              ) : null}
              <textarea
                ref={this.detailsTextareaRef}
                readOnly
                className="osmat-error-details-textarea"
                aria-label={msg.errorBoundaryDetailsAriaLabel}
                value={diagnosticReport}
                rows={8}
                onFocus={(event) => {
                  try {
                    event.currentTarget.select();
                  } catch {
                    /* ignore */
                  }
                }}
              />
            </div>
          ) : null}
        </div>
      </div>,
    );
  }
}
