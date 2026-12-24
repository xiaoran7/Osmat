/**
 * Osmat — Resilient React Error Boundary with 1-Shot Auto-Recovery (`OsmatErrorBoundary.tsx`).
 * Prevents transient runtime/render glitches during reconnect or background resume from
 * leaving a dead blank white screen on Android WebView or desktop browsers.
 * Provides bilingual (`zh`/`en`) recovery UI, sanitized diagnostic capture, and one-click report copy.
 * Author: Tanner
 */
import { Component, createRef, type ErrorInfo, type ReactNode } from 'react';
import { version as APP_VERSION } from '../../package.json';
import { IconCheck, IconChevronDown, IconChevronRight, IconCopy } from './Icons';
import {
  LEGACY_GATEWAY_LOCALE_KEY,
  UI_PREFS_STORAGE_KEY,
  isPlainObject,
  type DocumentLocale,
} from '../utils/useDocumentMetadata';

export interface OsmatErrorBoundaryProps {
  children: ReactNode;
  scope?: string;
  locale?: DocumentLocale;
}

export type DiagnosticCopyStatus = 'idle' | 'copied' | 'fallback';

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

export interface DiagnosticReportInput {
  scope?: string;
  timestamp: string;
  appVersion?: string;
  userAgent?: string;
  errorMessage: string;
  errorStack?: string;
  componentStack?: string;
}

interface ErrorBoundaryCopy {
  recovering: string;
  title: string;
  fallbackError: string;
  recover: string;
  reload: string;
  copyReport: string;
  copied: string;
  copyFallbackHint: string;
  showDetails: string;
  hideDetails: string;
  detailsAriaLabel: string;
}

const ERROR_BOUNDARY_COPY: Record<DocumentLocale, ErrorBoundaryCopy> = {
  zh: {
    recovering: '正在恢复界面…',
    title: '界面刚刚遇到渲染异常',
    fallbackError: '发生未知渲染异常',
    recover: '立即恢复',
    reload: '刷新页面',
    copyReport: '复制诊断报告',
    copied: '已复制报告',
    copyFallbackHint: '当前环境无法访问剪贴板，请手动全选下方诊断信息并复制。',
    showDetails: '技术详情',
    hideDetails: '收起技术详情',
    detailsAriaLabel: '诊断报告内容',
  },
  en: {
    recovering: 'Recovering interface…',
    title: 'Something went wrong while rendering',
    fallbackError: 'Unexpected rendering error',
    recover: 'Recover',
    reload: 'Reload',
    copyReport: 'Copy Diagnostic Report',
    copied: 'Copied',
    copyFallbackHint: 'Clipboard access is unavailable here. Select and copy the diagnostic report below.',
    showDetails: 'Technical Details',
    hideDetails: 'Hide Technical Details',
    detailsAriaLabel: 'Diagnostic report details',
  },
};

const MAX_DIAGNOSTIC_FIELD_CHARS = 4000;
const COPY_FEEDBACK_RESET_MS = 2200;

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
const BASIC_AUTH_URL_RE = /((?:https?|wss?):\/\/)(?!\[REDACTED\]@)([^\s/:@]+:[^@\s/]+)@/gi;
const QUERY_SECRET_RE =
  /([?&#](?:osmat_token|loopback_token|access_token|refresh_token|id_token|client_secret|api_key|apikey|token|key|secret|password|passwd|auth|authorization|session|code|sig|signature)=)(?!\[REDACTED\])([^&#\s"'<>]+)/gi;
const AUTH_SCHEME_RE = /\b((?:Bearer|Basic)\s+)(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{6,}/gi;
const SECRET_KEY_PATTERN =
  '(?:[A-Za-z0-9_-]{0,32}(?:api[-_]?key|apikey|token|secret|password|passwd|passphrase|private[-_]?key)|(?:proxy[-_])?authorization|(?:set[-_])?cookie|pwd)';
const DOUBLE_QUOTED_SECRET_KV_RE = new RegExp(
  `(\\b${SECRET_KEY_PATTERN}\\b["']?\\s*[:=]\\s*")(?!\\[REDACTED\\]|(?:Bearer|Basic)\\s+\\[REDACTED\\])((?:\\\\.|[^"\\\\\\r\\n])+)(")`,
  'gi',
);
const SINGLE_QUOTED_SECRET_KV_RE = new RegExp(
  `(\\b${SECRET_KEY_PATTERN}\\b["']?\\s*[:=]\\s*')(?!\\[REDACTED\\]|(?:Bearer|Basic)\\s+\\[REDACTED\\])((?:\\\\.|[^'\\\\\\r\\n])+)(')`,
  'gi',
);
const ESCAPED_QUOTED_SECRET_KV_RE = new RegExp(
  `(\\b${SECRET_KEY_PATTERN}\\b\\\\"\\s*[:=]\\s*\\\\")(?!\\[REDACTED\\]|(?:Bearer|Basic)\\s+\\[REDACTED\\])([^"'\\\\\\r\\n]+)(\\\\")`,
  'gi',
);
const UNQUOTED_SECRET_KV_RE = new RegExp(
  `(\\b${SECRET_KEY_PATTERN}\\b\\s*[:=]\\s*)(?!\\[REDACTED\\]|(?:Bearer|Basic)\\s+|(?:null|true|false|undefined)\\b|["'\\\\])([^\\s"',;}\\]\\)&]{4,})`,
  'gi',
);
const KNOWN_TOKEN_RE =
  /\b(?:eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{8,}|sk_live_[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|gh[pousr]_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]+|tok_[A-Za-z0-9_-]{6,})\b/g;

export function sanitizeDiagnosticText(raw: unknown, maxLength = MAX_DIAGNOSTIC_FIELD_CHARS): string {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(/\r\n?/g, '\n').trim();
  if (!text) return '';
  text = text
    .replace(PEM_PRIVATE_KEY_RE, '[REDACTED]')
    .replace(BASIC_AUTH_URL_RE, '$1[REDACTED]@')
    .replace(QUERY_SECRET_RE, '$1[REDACTED]')
    .replace(AUTH_SCHEME_RE, '$1[REDACTED]')
    .replace(ESCAPED_QUOTED_SECRET_KV_RE, '$1[REDACTED]$3')
    .replace(DOUBLE_QUOTED_SECRET_KV_RE, '$1[REDACTED]$3')
    .replace(SINGLE_QUOTED_SECRET_KV_RE, '$1[REDACTED]$3')
    .replace(UNQUOTED_SECRET_KV_RE, '$1[REDACTED]')
    .replace(KNOWN_TOKEN_RE, '[REDACTED]');
  if (text.length > maxLength) {
    text = `${text.slice(0, maxLength)}\n…[truncated]`;
  }
  return text;
}

export function resolveErrorBoundaryLocale(): DocumentLocale {
  try {
    if (typeof window !== 'undefined') {
      try {
        const storage = window.localStorage;
        if (storage) {
          for (const key of [UI_PREFS_STORAGE_KEY, LEGACY_GATEWAY_LOCALE_KEY]) {
            try {
              const raw = storage.getItem(key);
              if (!raw) continue;
              const parsed: unknown = JSON.parse(raw);
              if (isPlainObject(parsed) && (parsed.locale === 'en' || parsed.locale === 'zh')) {
                return parsed.locale;
              }
            } catch {
              /* ignore malformed storage entry */
            }
          }
        }
      } catch {
        /* ignore restricted localStorage */
      }
    }
    if (typeof document !== 'undefined') {
      try {
        const docLang = document.documentElement?.lang?.trim().toLowerCase();
        if (docLang?.startsWith('en')) return 'en';
        if (docLang?.startsWith('zh')) return 'zh';
      } catch {
        /* ignore */
      }
    }
    if (typeof navigator !== 'undefined') {
      try {
        const navLang = (navigator.language || navigator.languages?.[0] || '').trim().toLowerCase();
        if (navLang.startsWith('zh')) return 'zh';
        if (navLang) return 'en';
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* never throw from error boundary locale lookup */
  }
  return 'zh';
}

function readSafeUserAgent(): string {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' && navigator.userAgent.trim()) {
      return sanitizeDiagnosticText(navigator.userAgent, 400);
    }
  } catch {
    /* ignore */
  }
  return 'unavailable';
}

function readSafeErrorFields(error: unknown): { message: string; stack: string } {
  try {
    if (typeof error === 'string') {
      return { message: sanitizeDiagnosticText(error, 1000), stack: '' };
    }
    if (error && typeof error === 'object') {
      const errObj = error as { message?: unknown; stack?: unknown };
      return {
        message: sanitizeDiagnosticText(errObj.message, 1000),
        stack: sanitizeDiagnosticText(errObj.stack),
      };
    }
  } catch {
    /* ignore */
  }
  return { message: '', stack: '' };
}

export function formatDiagnosticReport(input: DiagnosticReportInput): string {
  const scope = sanitizeDiagnosticText(input.scope || 'unknown', 120) || 'unknown';
  const timestamp = sanitizeDiagnosticText(input.timestamp || new Date().toISOString(), 64);
  const appVersion = sanitizeDiagnosticText(input.appVersion || APP_VERSION || 'unknown', 64) || 'unknown';
  const userAgent = sanitizeDiagnosticText(input.userAgent || readSafeUserAgent(), 400) || 'unavailable';
  const errorMessage = sanitizeDiagnosticText(input.errorMessage, 1000) || 'Unexpected rendering error';
  const errorStack = sanitizeDiagnosticText(input.errorStack);
  const componentStack = sanitizeDiagnosticText(input.componentStack);

  return [
    'Osmat Diagnostic Report',
    `Timestamp: ${timestamp}`,
    `Scope: ${scope}`,
    `App Version: ${appVersion}`,
    `User-Agent: ${userAgent}`,
    `Error: ${errorMessage}`,
    '',
    'Stack:',
    errorStack || '(unavailable)',
    '',
    'Component Stack:',
    componentStack || '(unavailable)',
  ].join('\n');
}

export class OsmatErrorBoundary extends Component<OsmatErrorBoundaryProps, OsmatErrorBoundaryState> {
  private retryTimer: number | null = null;
  private copyResetTimer: number | null = null;
  private isUnmounted = false;
  private detailsTextareaRef = createRef<HTMLTextAreaElement>();

  constructor(props: OsmatErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      errorMessage: '',
      errorStack: '',
      componentStack: '',
      occurredAt: '',
      autoRetryCount: 0,
      detailsOpen: false,
      copyStatus: 'idle',
    };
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
          hasError: false,
          errorMessage: '',
          errorStack: '',
          componentStack: '',
          occurredAt: '',
          detailsOpen: false,
          copyStatus: 'idle',
          autoRetryCount: prev.autoRetryCount + 1,
        }));
      }, 220);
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

  private resolveLocale(): DocumentLocale {
    if (this.props.locale === 'en' || this.props.locale === 'zh') {
      return this.props.locale;
    }
    return resolveErrorBoundaryLocale();
  }

  private buildDiagnosticReport(): string {
    return formatDiagnosticReport({
      scope: this.props.scope,
      timestamp: this.state.occurredAt || new Date().toISOString(),
      appVersion: APP_VERSION,
      userAgent: readSafeUserAgent(),
      errorMessage: this.state.errorMessage,
      errorStack: this.state.errorStack,
      componentStack: this.state.componentStack,
    });
  }

  private handleRecover = (): void => {
    this.clearTimers();
    this.setState({
      hasError: false,
      errorMessage: '',
      errorStack: '',
      componentStack: '',
      occurredAt: '',
      autoRetryCount: 0,
      detailsOpen: false,
      copyStatus: 'idle',
    });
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

  override render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    const locale = this.resolveLocale();
    const copy = ERROR_BOUNDARY_COPY[locale];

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
            color: 'var(--remote-secondary, #333e4f)',
            fontSize: 14,
            fontWeight: 500,
          }}
        >
          {copy.recovering}
        </div>
      );
    }

    const displayMessage = this.state.errorMessage || copy.fallbackError;
    const diagnosticReport = this.buildDiagnosticReport();
    const scopeSlug = (this.props.scope || 'default').replace(/[^a-z0-9_-]/gi, '-');
    const detailsId = `osmat-error-details-${scopeSlug}`;
    const isCopied = this.state.copyStatus === 'copied';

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
          minHeight: 220,
          width: '100%',
          boxSizing: 'border-box',
          textAlign: 'center',
          color: 'var(--remote-ink, #121821)',
        }}
      >
        <strong style={{ fontSize: 15, fontWeight: 600 }}>{copy.title}</strong>
        <p
          style={{
            margin: 0,
            maxWidth: 480,
            width: '100%',
            fontSize: 13,
            fontWeight: 400,
            lineHeight: 1.5,
            color: 'var(--remote-secondary, #333e4f)',
            overflowWrap: 'anywhere',
          }}
        >
          {displayMessage}
        </p>

        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
            maxWidth: 520,
          }}
        >
          <button type="button" className="btn btn-compact btn-primary" onClick={this.handleRecover}>
            {copy.recover}
          </button>
          <button type="button" className="btn btn-compact btn-subtle" onClick={this.handleReload}>
            {copy.reload}
          </button>
          <button
            type="button"
            className="btn btn-compact btn-subtle"
            onClick={() => {
              void this.handleCopyReport();
            }}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 500 }}
          >
            {isCopied ? <IconCheck size={14} /> : <IconCopy size={14} />}
            <span>{isCopied ? copy.copied : copy.copyReport}</span>
          </button>
        </div>

        <div style={{ width: '100%', maxWidth: 520, textAlign: 'left', marginTop: 4 }}>
          <button
            type="button"
            className="btn btn-compact btn-subtle"
            aria-expanded={this.state.detailsOpen}
            aria-controls={detailsId}
            onClick={this.handleToggleDetails}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 12.5,
              fontWeight: 500,
            }}
          >
            {this.state.detailsOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
            <span>{this.state.detailsOpen ? copy.hideDetails : copy.showDetails}</span>
          </button>

          {this.state.detailsOpen ? (
            <div id={detailsId} style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
              {this.state.copyStatus === 'fallback' ? (
                <p
                  role="status"
                  aria-live="polite"
                  style={{
                    margin: 0,
                    fontSize: 12,
                    fontWeight: 500,
                    lineHeight: 1.45,
                    color: 'var(--remote-secondary, #333e4f)',
                  }}
                >
                  {copy.copyFallbackHint}
                </p>
              ) : null}
              <textarea
                ref={this.detailsTextareaRef}
                readOnly
                aria-label={copy.detailsAriaLabel}
                value={diagnosticReport}
                rows={8}
                onFocus={(event) => {
                  try {
                    event.currentTarget.select();
                  } catch {
                    /* ignore */
                  }
                }}
                style={{
                  width: '100%',
                  boxSizing: 'border-box',
                  minHeight: 140,
                  maxHeight: 260,
                  padding: 10,
                  borderRadius: 8,
                  border: '1px solid var(--remote-line, #cbd5e1)',
                  background: 'var(--remote-surface-strong, #e8edf5)',
                  color: 'var(--remote-ink, #121821)',
                  fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace)',
                  fontSize: 12,
                  fontWeight: 400,
                  lineHeight: 1.5,
                  resize: 'vertical',
                  userSelect: 'text',
                  overscrollBehavior: 'contain',
                }}
              />
            </div>
          ) : null}
        </div>
      </div>
    );
  }
}