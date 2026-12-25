/**
 * Unit tests for isomorphic RFC 9110 `parseRetryAfterMs` and `computeRetryDelayMs` (`http-resilience-retry-after.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  computeRetryDelayMs,
  DEFAULT_RETRY_AFTER_CAP_MS,
  describeFetchError,
  parseRetryAfterMs,
} from '../src/http-resilience.js';

describe('parseRetryAfterMs', () => {
  const fixedNow = Date.UTC(2026, 11, 24, 12, 0, 0);

  it('parses RFC 9110 delta-seconds and clamps oversized values to cap', () => {
    expect(parseRetryAfterMs('60', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBe(60_000);
    expect(parseRetryAfterMs(' 0 ', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBe(0);
    expect(parseRetryAfterMs('1.5', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBe(1_500);
    expect(parseRetryAfterMs('9999', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBe(300_000);
    expect(parseRetryAfterMs('90', 30_000, fixedNow)).toBe(30_000);
  });

  it('parses RFC 9110 HTTP-date values relative to local clock and clamps past/oversized dates', () => {
    const plus45s = new Date(fixedNow + 45_000).toUTCString();
    const plus10m = new Date(fixedNow + 600_000).toUTCString();
    const past = new Date(fixedNow - 10_000).toUTCString();

    expect(parseRetryAfterMs(plus45s, DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBe(45_000);
    expect(parseRetryAfterMs(plus10m, DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBe(300_000);
    expect(parseRetryAfterMs(past, DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBe(0);
  });

  it('returns null for missing, negative, or malformed headers without falling through to Date.parse', () => {
    expect(parseRetryAfterMs(null, DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBeNull();
    expect(parseRetryAfterMs(undefined, DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBeNull();
    expect(parseRetryAfterMs('   ', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBeNull();
    expect(parseRetryAfterMs('-10', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBeNull();
    expect(parseRetryAfterMs('-1', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBeNull();
    expect(parseRetryAfterMs('not-a-date', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBeNull();
    expect(parseRetryAfterMs('Infinity', DEFAULT_RETRY_AFTER_CAP_MS, fixedNow)).toBeNull();
  });

  it('preserves computeRetryDelayMs 50ms floor and 10s default cap', () => {
    expect(computeRetryDelayMs(0, 250, '0')).toBe(50);
    expect(computeRetryDelayMs(0, 250, '60')).toBe(10_000);
    expect(computeRetryDelayMs(0, 250, '2')).toBe(2_000);
  });
});

describe('describeFetchError truncated gzip & stream drop classification', () => {
  it('classifies Z_BUF_ERROR and ERR_STREAM_PREMATURE_CLOSE as retryable', () => {
    const zbufCause = Object.assign(new Error('unexpected end of file'), { code: 'Z_BUF_ERROR' });
    const wrapped = new TypeError('terminated', { cause: zbufCause });
    expect(describeFetchError(wrapped)).toMatchObject({ code: 'Z_BUF_ERROR', retryable: true, timedOut: false });

    const premature = Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
    expect(describeFetchError(premature)).toMatchObject({
      code: 'ERR_STREAM_PREMATURE_CLOSE',
      retryable: true,
      timedOut: false,
    });
  });

  it('classifies premature close and unexpected end messages as retryable without code', () => {
    expect(describeFetchError(new Error('Stream ended with premature close'))).toMatchObject({
      retryable: true,
      timedOut: false,
    });
    expect(describeFetchError(new Error('Unexpected end of JSON input'))).toMatchObject({
      retryable: true,
      timedOut: false,
    });
  });

  it('keeps non-retryable TLS certificate errors non-retryable', () => {
    const tlsErr = Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' });
    expect(describeFetchError(tlsErr)).toMatchObject({
      code: 'CERT_HAS_EXPIRED',
      retryable: false,
      timedOut: false,
    });
  });
});
