/**
 * Regression suite for remote desktop RPC timeout/abort classification and EN/ZH error localization
 * (`remote-desktop-rpc-timeout-i18n.test.ts`).
 * - Verifies 15s `TimeoutError` and `deadline.aborted` produce `timedOut: true` with localized 15s copy.
 * - Verifies custom caller abort reasons and caller-vs-deadline races resolve as `aborted: true` (`error: 'aborted'`).
 * - Verifies `isEn=true` vs `isEn=false` localization across `describeDesktopError`, RPC wrappers,
 *   unconfirmed action replies, `syncRunnerDesktopClipboard`, and failure metadata preservation.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  captureRunnerDesktopFrame,
  describeDesktopError,
  fetchRunnerDesktopScreenInfo,
  fetchRunnerDesktopWindows,
  focusRunnerDesktopWindow,
  openRunnerLocalPage,
  sendRunnerDesktopInput,
  syncRunnerDesktopClipboard,
  writeRunnerDesktopClipboard,
} from '../src/lib/remoteDesktopClient';

const originalFetch = globalThis.fetch;
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const CJK_RE = /[\u4e00-\u9fff]/;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalNavigator) {
    Object.defineProperty(globalThis, 'navigator', originalNavigator);
  } else {
    delete (globalThis as Record<string, unknown>).navigator;
  }
  vi.restoreAllMocks();
});

function setClipboardReadText(readText: () => Promise<string>): void {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { readText } },
  });
}

describe('remoteDesktopClient RPC timeout & abort classification', () => {
  it('classifies TimeoutError as timedOut: true with localized 15s copy without leaking raw browser text', async () => {
    const rawBrowserMessage = 'The operation was aborted due to timeout';
    globalThis.fetch = (async () => {
      throw new DOMException(rawBrowserMessage, 'TimeoutError');
    }) as typeof fetch;

    const zhRes = await fetchRunnerDesktopScreenInfo('ws-timeout');
    expect(zhRes.ok).toBe(false);
    expect(zhRes.timedOut).toBe(true);
    expect(zhRes.aborted).toBeUndefined();
    expect(zhRes.error).toContain('15s');
    expect(zhRes.error).toContain('超时');
    expect(zhRes.error).not.toContain(rawBrowserMessage);

    const enRes = await fetchRunnerDesktopScreenInfo('ws-timeout', undefined, true);
    expect(enRes.ok).toBe(false);
    expect(enRes.timedOut).toBe(true);
    expect(enRes.aborted).toBeUndefined();
    expect(enRes.error).toContain('15s');
    expect(enRes.error).toContain('timed out');
    expect(enRes.error).not.toContain(rawBrowserMessage);
    expect(enRes.error).not.toMatch(CJK_RE);
  });

  it('classifies deadline.aborted as timedOut: true even when fetch rejects with a non-TimeoutError', async () => {
    const deadlineCtrl = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadlineCtrl.signal);

    globalThis.fetch = (async () => {
      deadlineCtrl.abort('synthetic-deadline');
      throw new Error('transport closed on deadline');
    }) as typeof fetch;

    const enRes = await captureRunnerDesktopFrame('ws-deadline', {}, undefined, true);
    expect(enRes.ok).toBe(false);
    expect(enRes.timedOut).toBe(true);
    expect(enRes.aborted).toBeUndefined();
    expect(enRes.error).toContain('15s');
    expect(enRes.error).not.toMatch(CJK_RE);
  });

  it('classifies custom caller abort reasons as aborted: true with error: "aborted"', async () => {
    for (const reason of ['user-closed-stage', new Error('switched workstation'), { code: 'cancelled' }]) {
      const callerCtrl = new AbortController();
      globalThis.fetch = (async () => {
        callerCtrl.abort(reason);
        throw reason;
      }) as typeof fetch;

      const res = await fetchRunnerDesktopScreenInfo('ws-abort', callerCtrl.signal, true);
      expect(res).toEqual({ ok: false, aborted: true, error: 'aborted', data: undefined });
      expect(res.timedOut).toBeUndefined();
    }
  });

  it('prioritizes caller signal.aborted over deadline.aborted and TimeoutError in a race', async () => {
    const deadlineCtrl = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadlineCtrl.signal);
    const callerCtrl = new AbortController();

    globalThis.fetch = (async () => {
      callerCtrl.abort('caller-cancelled');
      deadlineCtrl.abort('deadline-expired');
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as typeof fetch;

    const res = await sendRunnerDesktopInput('ws-race', { kind: 'click', x: 10, y: 20 }, callerCtrl.signal, true);
    expect(res).toEqual({ ok: false, aborted: true, error: 'aborted', data: undefined });
    expect(res.timedOut).toBeUndefined();
  });
});

describe('remoteDesktopClient EN/ZH error localization and metadata preservation', () => {
  const knownDesktopCodes = [
    'window_not_found',
    'window_not_focused',
    'window_obscured',
    'window_protected',
    'desktop_input_blocked',
    'desktop_input_partial',
    'unsupported_input_key',
    'invalid_desktop_input',
    'input_unconfirmed',
  ];

  it('localizes all known desktopErrors, business not-found codes, and unknown codes in describeDesktopError', () => {
    for (const code of knownDesktopCodes) {
      const zh = describeDesktopError(code);
      const en = describeDesktopError(code, true);
      expect(zh).toMatch(CJK_RE);
      expect(en).not.toMatch(CJK_RE);
      expect(en.length).toBeGreaterThan(0);
    }

    for (const code of ['device_not_found', 'runner_not_found', 'session_not_found']) {
      expect(describeDesktopError(code, false)).toMatch(CJK_RE);
      expect(describeDesktopError(code, true)).not.toMatch(CJK_RE);
    }

    expect(describeDesktopError('custom_err_code')).toBe('远端输入失败 (custom_err_code)');
    expect(describeDesktopError('custom_err_code', true)).toBe('Remote input failed (custom_err_code)');
  });

  it('localizes unsupported, offline, business 404, HTTP, desktop error codes, and network fallbacks while preserving metadata', async () => {
    // Unsupported (501)
    globalThis.fetch = (async () => Response.json({ ok: false, error: 'host_rpc_unsupported' }, { status: 501 })) as typeof fetch;
    const unsupportedEn = await fetchRunnerDesktopScreenInfo('ws-old', undefined, true);
    expect(unsupportedEn.ok).toBe(false);
    expect(unsupportedEn.unsupported).toBe(true);
    expect(unsupportedEn.offline).toBe(false);
    expect(unsupportedEn.status).toBe(501);
    expect(unsupportedEn.errorCode).toBe('host_rpc_unsupported');
    expect(unsupportedEn.error).not.toMatch(CJK_RE);
    expect(unsupportedEn.error).toContain('osmat-runner');

    const unsupportedZh = await fetchRunnerDesktopScreenInfo('ws-old', undefined, false);
    expect(unsupportedZh.unsupported).toBe(true);
    expect(unsupportedZh.error).toMatch(CJK_RE);

    // Offline (503)
    globalThis.fetch = (async () => Response.json({ ok: false, error: 'runner_offline' }, { status: 503 })) as typeof fetch;
    const offlineEn = await fetchRunnerDesktopWindows('ws-off', undefined, true);
    expect(offlineEn.ok).toBe(false);
    expect(offlineEn.offline).toBe(true);
    expect(offlineEn.unsupported).toBe(false);
    expect(offlineEn.status).toBe(503);
    expect(offlineEn.errorCode).toBe('runner_offline');
    expect(offlineEn.error).not.toMatch(CJK_RE);
    expect(offlineEn.error).toContain('offline');

    // Business 404 without server message
    globalThis.fetch = (async () => Response.json({ ok: false, error: 'device_not_found' }, { status: 404 })) as typeof fetch;
    const notFoundEn = await openRunnerLocalPage('ws-missing', 'http://127.0.0.1:3000', new AbortController().signal, true);
    expect(notFoundEn.ok).toBe(false);
    expect(notFoundEn.unsupported).toBe(false);
    expect(notFoundEn.status).toBe(404);
    expect(notFoundEn.errorCode).toBe('device_not_found');
    expect(notFoundEn.error).not.toMatch(CJK_RE);
    expect(notFoundEn.error).toContain('not found');

    // Known desktopError code returned over HTTP
    globalThis.fetch = (async () => Response.json({ ok: false, error: 'window_protected' }, { status: 403 })) as typeof fetch;
    const protectedEn = await sendRunnerDesktopInput('ws-1', { kind: 'click', x: 1, y: 1 }, undefined, true);
    expect(protectedEn.ok).toBe(false);
    expect(protectedEn.status).toBe(403);
    expect(protectedEn.errorCode).toBe('window_protected');
    expect(protectedEn.error).toBe(describeDesktopError('window_protected', true));

    // HTTP fallback with empty body
    globalThis.fetch = (async () => new Response('', { status: 502 })) as typeof fetch;
    const httpEn = await captureRunnerDesktopFrame('ws-1', {}, undefined, true);
    expect(httpEn.ok).toBe(false);
    expect(httpEn.status).toBe(502);
    expect(httpEn.error).toBe('Remote control request failed (HTTP 502)');

    const httpZh = await captureRunnerDesktopFrame('ws-1', {}, undefined, false);
    expect(httpZh.error).toBe('远控请求失败 (HTTP 502)');

    // Non-Error network throw
    globalThis.fetch = (async () => {
      throw 'socket hang up';
    }) as typeof fetch;
    const netEn = await fetchRunnerDesktopScreenInfo('ws-1', undefined, true);
    expect(netEn.ok).toBe(false);
    expect(netEn.error).toContain('Network error');
    expect(netEn.error).not.toMatch(CJK_RE);

    const netZh = await fetchRunnerDesktopScreenInfo('ws-1', undefined, false);
    expect(netZh.error).toBe('网络异常，无法连接远端工作站');
  });

  it('localizes unconfirmed focus, input, and clipboard responses and forwards isEn in syncRunnerDesktopClipboard', async () => {
    // Unconfirmed focus
    globalThis.fetch = (async () => Response.json({ ok: true, focused: false })) as typeof fetch;
    const focusEn = await focusRunnerDesktopWindow('ws-1', 1001, undefined, true);
    expect(focusEn.ok).toBe(false);
    expect(focusEn.error).not.toMatch(CJK_RE);
    expect(focusEn.error).toContain('window focus');

    const focusZh = await focusRunnerDesktopWindow('ws-1', 1001, undefined, false);
    expect(focusZh.error).toBe('工作站未确认窗口焦点');

    // Unconfirmed input
    globalThis.fetch = (async () => Response.json({ ok: true, applied: false })) as typeof fetch;
    const inputEn = await sendRunnerDesktopInput('ws-1', { kind: 'text', text: 'abc' }, undefined, true);
    expect(inputEn.ok).toBe(false);
    expect(inputEn.error).not.toMatch(CJK_RE);
    expect(inputEn.error).toContain('confirm input');

    const inputZh = await sendRunnerDesktopInput('ws-1', { kind: 'text', text: 'abc' }, undefined, false);
    expect(inputZh.error).toBe('工作站未确认输入，请核对电脑上的内容');

    // Unconfirmed clipboard write
    globalThis.fetch = (async () => Response.json({ ok: true, written: false })) as typeof fetch;
    const clipEn = await writeRunnerDesktopClipboard('ws-1', 'hello', undefined, true);
    expect(clipEn.ok).toBe(false);
    expect(clipEn.error).not.toMatch(CJK_RE);
    expect(clipEn.error).toContain('clipboard write');

    // syncRunnerDesktopClipboard forwards isEn=true for unconfirmed write, timeout, and suppresses custom abort
    setClipboardReadText(async () => 'synthetic-clip');
    const unconfirmedToastEn = await syncRunnerDesktopClipboard('ws-1', true);
    expect(unconfirmedToastEn).not.toBeNull();
    expect(unconfirmedToastEn).not.toMatch(CJK_RE);
    expect(unconfirmedToastEn).toContain('clipboard write');

    globalThis.fetch = (async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as typeof fetch;
    const timeoutToastEn = await syncRunnerDesktopClipboard('ws-1', true);
    expect(timeoutToastEn).not.toBeNull();
    expect(timeoutToastEn).not.toMatch(CJK_RE);
    expect(timeoutToastEn).toContain('15s');

    const abortCtrl = new AbortController();
    globalThis.fetch = (async () => {
      abortCtrl.abort('user-cancelled');
      throw 'user-cancelled';
    }) as typeof fetch;
    const abortedToast = await syncRunnerDesktopClipboard('ws-1', true, abortCtrl.signal);
    expect(abortedToast).toBeNull();
  });
});
