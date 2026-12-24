/**
 * Osmat — Resilient React Error Boundary with 1-Shot Auto-Recovery (`OsmatErrorBoundary.tsx`).
 * Prevents transient runtime/render glitches during reconnect or background resume from
 * leaving a dead blank white screen on Android WebView or desktop browsers.
 * Author: Tanner
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';

interface OsmatErrorBoundaryProps {
  children: ReactNode;
  scope?: string;
}

interface OsmatErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  autoRetryCount: number;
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

  override render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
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
          正在恢复界面…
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
        <strong style={{ fontSize: 15, fontWeight: 600 }}>界面刚刚遇到渲染异常</strong>
        <p style={{ margin: 0, maxWidth: 360, fontSize: 13, color: 'var(--remote-muted, #64748b)' }}>
          {this.state.errorMessage}
        </p>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="btn btn-compact btn-primary" onClick={this.handleRecover}>
            立即恢复
          </button>
          <button
            type="button"
            className="btn btn-compact btn-subtle"
            onClick={() => {
              if (typeof window !== 'undefined') window.location.reload();
            }}
          >
            刷新页面
          </button>
        </div>
      </div>
    );
  }
}
