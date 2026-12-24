/**
 * Osmat — Error Boundary Locale & Sanitized Diagnostic Helpers (`errorBoundaryDiagnostics.ts`).
 * Safe locale resolution outside `I18nProvider`, idempotent secret redaction (including JSON fields),
 * and structured diagnostic report formatting for `OsmatErrorBoundary`.
 * Author: Tanner
 */
import { version as APP_VERSION } from '../../package.json';
import type { OsmatLocale } from '../i18n/messages';
import {
  LEGACY_GATEWAY_LOCALE_KEY,
  UI_PREFS_STORAGE_KEY,
  isPlainObject,
} from '../utils/useDocumentMetadata';

export interface DiagnosticReportInput {
  scope?: string;
  timestamp: string;
  appVersion?: string;
  userAgent?: string;
  errorMessage: string;
  errorStack?: string;
  componentStack?: string;
}

const MAX_DIAGNOSTIC_FIELD_CHARS = 4000;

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

export function resolveErrorBoundaryLocale(locale?: OsmatLocale): OsmatLocale {
  if (locale === 'en' || locale === 'zh') return locale;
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

export function readSafeUserAgent(): string {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' && navigator.userAgent.trim()) {
      return sanitizeDiagnosticText(navigator.userAgent, 400);
    }
  } catch {
    /* ignore */
  }
  return 'unavailable';
}

export function readSafeErrorFields(error: unknown): { message: string; stack: string } {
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
