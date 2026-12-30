/**
 * Behavioral unit tests for `OsmatErrorBoundary` (`osmat-error-boundary.test.ts`).
 * Verifies EN/ZH locale resolution & safe fallback, `componentStack` capture & secret sanitization
 * (including JSON fields, query params, URL credentials, private keys, and tokens),
 * diagnostic report formatting, clipboard copy & selectable fallback, and existing Recover/Reload/auto-retry behavior.
 * Author: Tanner
 */
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OsmatErrorBoundary,
  formatDiagnosticReport,
  resolveErrorBoundaryLocale,
  sanitizeDiagnosticText,
  type OsmatErrorBoundaryState,
} from '../src/components/OsmatErrorBoundary';
import { MESSAGES } from '../src/i18n/messages';
import { LEGACY_GATEWAY_LOCALE_KEY, UI_PREFS_STORAGE_KEY } from '../src/utils/useDocumentMetadata';

function createBoundaryInstance(props: { scope?: string; locale?: 'zh' | 'en' } = {}) {
  const boundary = new OsmatErrorBoundary({
    ...props,
    children: createElement('div', null, 'child-ok'),
  });
  boundary.setState = ((
    updater:
      | Partial<OsmatErrorBoundaryState>
      | ((prev: OsmatErrorBoundaryState) => Partial<OsmatErrorBoundaryState> | null)
      | null,
    cb?: () => void,
  ) => {
    const patch = typeof updater === 'function' ? updater(boundary.state) : updater;
    if (patch) {
      boundary.state = { ...boundary.state, ...patch };
    }
    cb?.();
  }) as typeof boundary.setState;
  return boundary;
}

function renderBoundary(boundary: OsmatErrorBoundary): string {
  return renderToStaticMarkup(boundary.render() as ReactElement);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('OsmatErrorBoundary locale resolution & sanitization', () => {
  it('resolves EN and ZH locale from storage, document lang, navigator, and never throws when storage is unavailable', () => {
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => (key === UI_PREFS_STORAGE_KEY ? JSON.stringify({ locale: 'en' }) : null),
      },
    });
    expect(resolveErrorBoundaryLocale()).toBe('en');

    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => (key === LEGACY_GATEWAY_LOCALE_KEY ? JSON.stringify({ locale: 'en' }) : null),
      },
    });
    expect(resolveErrorBoundaryLocale()).toBe('en');

    // Throwing localStorage falls back cleanly to documentElement.lang
    vi.stubGlobal('window', {
      get localStorage() {
        throw new Error('SecurityError: storage denied');
      },
    });
    vi.stubGlobal('document', { documentElement: { lang: 'en-US' } });
    expect(resolveErrorBoundaryLocale()).toBe('en');

    vi.stubGlobal('document', { documentElement: { lang: 'zh-CN' } });
    expect(resolveErrorBoundaryLocale()).toBe('zh');

    // Without document lang, falls back to navigator.language
    vi.stubGlobal('document', { documentElement: { lang: '' } });
    vi.stubGlobal('navigator', { language: 'en-GB' });
    expect(resolveErrorBoundaryLocale()).toBe('en');

    vi.stubGlobal('navigator', { language: 'zh-TW' });
    expect(resolveErrorBoundaryLocale()).toBe('zh');

    // All globals throwing still defaults cleanly without throwing
    vi.stubGlobal('document', {
      get documentElement() {
        throw new Error('broken document');
      },
    });
    vi.stubGlobal('navigator', {
      get language() {
        throw new Error('broken navigator');
      },
    });
    expect(resolveErrorBoundaryLocale()).toBe('zh');
  });

  it('sanitizes query secrets, bearer tokens, API keys, JWTs, and loopback tokens', () => {
    const dirty = [
      'Failed fetch https://gateway.example.com/v1/stream?token=super_secret_123&api_key=abc999#access_token=hash_tok_777',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signature123456',
      'key=sk-proj_1234567890abcdef loopback_token=tok_loopback_secret_42',
    ].join('\n');

    const clean = sanitizeDiagnosticText(dirty);
    expect(clean).not.toContain('super_secret_123');
    expect(clean).not.toContain('abc999');
    expect(clean).not.toContain('hash_tok_777');
    expect(clean).not.toContain('signature123456');
    expect(clean).not.toContain('sk-proj_1234567890abcdef');
    expect(clean).not.toContain('tok_loopback_secret_42');
    expect(clean).toContain('?token=[REDACTED]');
    expect(clean).toContain('&api_key=[REDACTED]');
    expect(clean).toContain('#access_token=[REDACTED]');
    expect(clean).toContain('Bearer [REDACTED]');
    expect(sanitizeDiagnosticText(clean)).toBe(clean);
  });

  it('sanitizes JSON-formatted, escaped JSON, single-quoted, header, and plain non-prefixed credentials while preserving non-secret metadata', () => {
    const jsonError = 'failure: {"api_key":"synthetic-secret-value","token":"test-value-abcdef"}';
    const cleanJson = sanitizeDiagnosticText(jsonError);
    expect(cleanJson).toBe('failure: {"api_key":"[REDACTED]","token":"[REDACTED]"}');
    expect(cleanJson).not.toContain('synthetic-secret-value');
    expect(cleanJson).not.toContain('test-value-abcdef');
    expect(sanitizeDiagnosticText(cleanJson)).toBe(cleanJson);

    const mixedPayload = [
      'escaped: {\\"api_key\\":\\"escaped-plain-key\\",\\"refresh_token\\":\\"escaped-refresh-val\\"}',
      'camel: {"upstreamApiKey": "plain-upstream-999", "agentHubToken": "plain-hub-888", "hasUpstreamApiKey": true, "token": null, "max_tokens": 4096}',
      "single: {'password': 'plain password with spaces', 'client-secret': 'plain-client-sec'}",
      'headers: X-API-Key: custom-unprefixed-key Authorization: Basic dXNlcjpwYXNz Cookie: sid=abc12345',
      'url: https://alice:plain-pass@gateway.example.com/v1/stream',
      'pem: -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----',
      'SyntaxError: Unexpected token } in JSON at position 12',
    ].join('\n');

    const cleanMixed = sanitizeDiagnosticText(mixedPayload);
    expect(cleanMixed).not.toContain('escaped-plain-key');
    expect(cleanMixed).not.toContain('escaped-refresh-val');
    expect(cleanMixed).not.toContain('plain-upstream-999');
    expect(cleanMixed).not.toContain('plain-hub-888');
    expect(cleanMixed).not.toContain('plain password with spaces');
    expect(cleanMixed).not.toContain('plain-client-sec');
    expect(cleanMixed).not.toContain('custom-unprefixed-key');
    expect(cleanMixed).not.toContain('dXNlcjpwYXNz');
    expect(cleanMixed).not.toContain('abc12345');
    expect(cleanMixed).not.toContain('alice:plain-pass');
    expect(cleanMixed).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC');

    expect(cleanMixed).toContain('\\"api_key\\":\\"[REDACTED]\\"');
    expect(cleanMixed).toContain('"upstreamApiKey": "[REDACTED]"');
    expect(cleanMixed).toContain('"agentHubToken": "[REDACTED]"');
    expect(cleanMixed).toContain('"hasUpstreamApiKey": true');
    expect(cleanMixed).toContain('"token": null');
    expect(cleanMixed).toContain('"max_tokens": 4096');
    expect(cleanMixed).toContain("'password': '[REDACTED]'");
    expect(cleanMixed).toContain('X-API-Key: [REDACTED]');
    expect(cleanMixed).toContain('Authorization: Basic [REDACTED]');
    expect(cleanMixed).toContain('https://[REDACTED]@gateway.example.com/v1/stream');
    expect(cleanMixed).toContain('SyntaxError: Unexpected token } in JSON at position 12');
    expect(sanitizeDiagnosticText(cleanMixed)).toBe(cleanMixed);
  });

  it('redacts multi-item Cookie and Set-Cookie headers and avoids matching across newlines', () => {
    const markerA = 'synth_web_alpha_111';
    const markerB = 'synth_web_beta_222';
    const markerC = 'synth_web_gamma_333';
    const markerSet = 'synth_web_set_444';

    const multiline = [
      'Upstream request failed',
      `Cookie: alpha=${markerA}; beta=${markerB}; gamma=${markerC}`,
      'status=502 route=/v1/chat timeoutMs=15000',
      `cookie: first=${markerA}; second=${markerB}`,
      `COOKIE: x=${markerA}; y=${markerB}; z=${markerC}`,
      `Set-Cookie: sid=${markerSet}; Path=/; HttpOnly; SameSite=Lax`,
      'Cookie:   ',
      'next_line_ok=true',
      'token:',
      'safe_next_line_value',
    ].join('\r\n');

    const once = sanitizeDiagnosticText(multiline);
    expect(sanitizeDiagnosticText(once)).toBe(once);
    for (const marker of [markerA, markerB, markerC, markerSet]) {
      expect(once).not.toContain(marker);
    }
    expect(once).toContain('Cookie: [REDACTED]\nstatus=502 route=/v1/chat timeoutMs=15000');
    expect(once).toContain('cookie: [REDACTED]');
    expect(once).toContain('COOKIE: [REDACTED]');
    expect(once).toContain('Set-Cookie: [REDACTED]');
    expect(once).toContain('next_line_ok=true');
    expect(once).toContain('token:\nsafe_next_line_value');

    expect(sanitizeDiagnosticText(`{"cookie":"alpha=${markerA}; beta=${markerB}"}`)).toBe(
      '{"cookie":"[REDACTED]"}',
    );
    expect(sanitizeDiagnosticText('{cookie: null, ok: true}')).toBe('{cookie: null, ok: true}');
  });

  it('formats structured diagnostic reports with timestamp, scope, version, user-agent, stack, and componentStack', () => {
    const report = formatDiagnosticReport({
      scope: 'agenthub-stage',
      timestamp: '2026-12-24T12:00:00.000Z',
      appVersion: '2.10.7',
      userAgent: 'OsmatTestBrowser/1.0',
      errorMessage: 'Boom at https://host/ws?token=secret123',
      errorStack: 'Error: Boom\n    at BrokenChild (app.tsx:42:11)',
      componentStack: '\n    at BrokenChild\n    at OsmatErrorBoundary',
    });

    expect(report).toContain('Osmat Diagnostic Report');
    expect(report).toContain('Timestamp: 2026-12-24T12:00:00.000Z');
    expect(report).toContain('Scope: agenthub-stage');
    expect(report).toContain('App Version: 2.10.7');
    expect(report).toContain('User-Agent: OsmatTestBrowser/1.0');
    expect(report).toContain('Error: Boom at https://host/ws?token=[REDACTED]');
    expect(report).not.toContain('secret123');
    expect(report).toContain('at BrokenChild (app.tsx:42:11)');
    expect(report).toContain('Component Stack:\nat BrokenChild');
  });
});

describe('OsmatErrorBoundary lifecycle, copy fallback, and recovery behavior', () => {
  it('renders localized EN and ZH copy in both recovering and fallback alert states', () => {
    const err = new Error('Render crash');
    err.stack = 'Error: Render crash\n    at ChildCard (ChildCard.tsx:18:5)';

    // English recovering & fallback
    const enBoundary = createBoundaryInstance({ scope: 'root', locale: 'en' });
    enBoundary.setState(OsmatErrorBoundary.getDerivedStateFromError(err));
    const enRecoveringHtml = renderBoundary(enBoundary);
    expect(enRecoveringHtml).toContain(MESSAGES.en.errorBoundaryRecovering);
    expect(enRecoveringHtml).toContain('role="status"');

    enBoundary.setState({ autoRetryCount: 1, componentStack: 'at ChildCard\nat App' });
    const enAlertHtml = renderBoundary(enBoundary);
    expect(enAlertHtml).toContain('role="alert"');
    expect(enAlertHtml).toContain(MESSAGES.en.errorBoundaryTitle);
    expect(enAlertHtml).toContain(MESSAGES.en.errorBoundaryRetry);
    expect(enAlertHtml).toContain(MESSAGES.en.errorBoundaryReload);
    expect(enAlertHtml).toContain(MESSAGES.en.errorBoundaryCopyReport);
    expect(enAlertHtml).toContain(MESSAGES.en.errorBoundaryTechnicalDetails);
    expect(enAlertHtml).toContain('aria-expanded="false"');

    // Chinese recovering & fallback
    const zhBoundary = createBoundaryInstance({ scope: 'agenthub-stage', locale: 'zh' });
    zhBoundary.setState(OsmatErrorBoundary.getDerivedStateFromError(err));
    expect(renderBoundary(zhBoundary)).toContain(MESSAGES.zh.errorBoundaryRecovering);

    zhBoundary.setState({ autoRetryCount: 1 });
    const zhAlertHtml = renderBoundary(zhBoundary);
    expect(zhAlertHtml).toContain(MESSAGES.zh.errorBoundaryTitle);
    expect(zhAlertHtml).toContain(MESSAGES.zh.errorBoundaryRetry);
    expect(zhAlertHtml).toContain(MESSAGES.zh.errorBoundaryReload);
    expect(zhAlertHtml).toContain(MESSAGES.zh.errorBoundaryCopyReport);
    expect(zhAlertHtml).toContain(MESSAGES.zh.errorBoundaryTechnicalDetails);
  });

  it('captures componentStack and error.stack in componentDidCatch and triggers 1-shot 220ms auto-recovery', () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: { reload: vi.fn() },
    });

    const boundary = createBoundaryInstance({ scope: 'agenthub-stage', locale: 'en' });
    const err = new Error('Child failed with ?token=secret_abc');
    err.stack = 'Error: Child failed\n    at FailingPanel (Panel.tsx:99:3)';

    boundary.setState(OsmatErrorBoundary.getDerivedStateFromError(err));
    boundary.componentDidCatch(err, {
      componentStack: '\n    at FailingPanel\n    at Suspense\n    at OsmatErrorBoundary',
    });

    expect(boundary.state.hasError).toBe(true);
    expect(boundary.state.errorMessage).toBe('Child failed with ?token=[REDACTED]');
    expect(boundary.state.errorStack).toContain('FailingPanel');
    expect(boundary.state.componentStack).toContain('at FailingPanel');
    expect(boundary.state.autoRetryCount).toBe(0);

    // 1-shot auto-recovery fires after 220ms
    vi.advanceTimersByTime(220);
    expect(boundary.state.hasError).toBe(false);
    expect(boundary.state.autoRetryCount).toBe(1);
    expect(renderBoundary(boundary)).toContain('child-ok');

    // Second throw stays in alert state (no infinite retry loop) and preserves componentStack
    boundary.setState(OsmatErrorBoundary.getDerivedStateFromError(err));
    boundary.componentDidCatch(err, {
      componentStack: '\n    at FailingPanel\n    at OsmatErrorBoundary',
    });
    vi.advanceTimersByTime(500);
    expect(boundary.state.hasError).toBe(true);
    expect(boundary.state.autoRetryCount).toBe(1);
    expect(boundary.state.componentStack).toContain('at FailingPanel');
  });

  it('copies sanitized diagnostic report via navigator.clipboard and resets copied state after timeout', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    vi.stubGlobal('navigator', {
      userAgent: 'OsmatUnitAgent/2.0',
      clipboard: { writeText },
    });

    const boundary = createBoundaryInstance({ scope: 'root', locale: 'en' });
    boundary.setState({
      hasError: true,
      autoRetryCount: 1,
      errorMessage: 'Crash with Bearer my_secret_jwt_token',
      errorStack: 'Error: Crash\n    at Widget (Widget.tsx:10:2)',
      componentStack: 'at Widget\nat App',
      occurredAt: '2026-12-24T12:34:56.000Z',
    });

    await (boundary as unknown as { handleCopyReport: () => Promise<void> }).handleCopyReport();
    expect(writeText).toHaveBeenCalledTimes(1);
    const payload = String(writeText.mock.calls[0]?.[0] ?? '');
    expect(payload).toContain('Timestamp: 2026-12-24T12:34:56.000Z');
    expect(payload).toContain('Scope: root');
    expect(payload).toContain('User-Agent: OsmatUnitAgent/2.0');
    expect(payload).toContain('Bearer [REDACTED]');
    expect(payload).not.toContain('my_secret_jwt_token');
    expect(payload).toContain('at Widget (Widget.tsx:10:2)');
    expect(payload).toContain('Component Stack:\nat Widget');
    expect(boundary.state.copyStatus).toBe('copied');
    expect(renderBoundary(boundary)).toContain(MESSAGES.en.errorBoundaryCopied);

    vi.advanceTimersByTime(2200);
    expect(boundary.state.copyStatus).toBe('idle');
  });

  it('falls back to expanded selectable text block when clipboard is unavailable or rejects', async () => {
    vi.stubGlobal('navigator', {
      userAgent: 'RestrictedWebView/1.0',
      clipboard: {
        writeText: vi.fn().mockRejectedValue(new Error('Permission denied')),
      },
    });

    const boundary = createBoundaryInstance({ scope: 'root', locale: 'en' });
    boundary.setState({
      hasError: true,
      autoRetryCount: 1,
      errorMessage: 'Fatal render failure',
      errorStack: 'Error: Fatal render failure\n    at Main (Main.tsx:12:4)',
      componentStack: 'at Main\nat OsmatErrorBoundary',
      occurredAt: '2026-12-24T13:00:00.000Z',
    });

    await (boundary as unknown as { handleCopyReport: () => Promise<void> }).handleCopyReport();
    expect(boundary.state.copyStatus).toBe('fallback');
    expect(boundary.state.detailsOpen).toBe(true);

    const html = renderBoundary(boundary);
    expect(html).toContain(MESSAGES.en.errorBoundaryCopyFallbackHint);
    expect(html).toContain('<textarea');
    expect(html).toMatch(/readonly=""/i);
    expect(html).toContain('Fatal render failure');
    expect(html).toContain('at Main');
    expect(html).toContain(MESSAGES.en.errorBoundaryHideDetails);
  });

  it('preserves manual Recover and Reload actions', () => {
    const reload = vi.fn();
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: { reload },
    });

    const boundary = createBoundaryInstance({ scope: 'root', locale: 'zh' });
    boundary.setState({
      hasError: true,
      autoRetryCount: 1,
      errorMessage: 'Oops',
      errorStack: 'Error: Oops',
      componentStack: 'at Child',
      detailsOpen: true,
      copyStatus: 'fallback',
    });

    (boundary as unknown as { handleReload: () => void }).handleReload();
    expect(reload).toHaveBeenCalledTimes(1);

    (boundary as unknown as { handleRecover: () => void }).handleRecover();
    expect(boundary.state.hasError).toBe(false);
    expect(boundary.state.autoRetryCount).toBe(0);
    expect(boundary.state.errorMessage).toBe('');
    expect(boundary.state.errorStack).toBe('');
    expect(boundary.state.componentStack).toBe('');
    expect(boundary.state.detailsOpen).toBe(false);
    expect(boundary.state.copyStatus).toBe('idle');
    expect(renderBoundary(boundary)).toContain('child-ok');
  });
});
