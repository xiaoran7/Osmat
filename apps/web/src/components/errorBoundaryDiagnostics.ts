/**
 * Osmat — Error Boundary Locale & Sanitized Diagnostic Helpers (`errorBoundaryDiagnostics.ts`).
 * Safe locale resolution outside `I18nProvider`, idempotent secret redaction (including JSON fields),
 * and structured diagnostic report formatting for `OsmatErrorBoundary`.
 * Author: Tanner
 */
import { redactDiagnosticSecrets } from '@osmat/protocol';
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

export function sanitizeDiagnosticText(raw: unknown, maxLength = MAX_DIAGNOSTIC_FIELD_CHARS): string {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(/\r\n?/g, '\n').trim();
  if (!text) return '';
  text = redactDiagnosticSecrets(text);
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
