import { describe, expect, it } from 'vitest';
import { normalizeDeclarativeEntry, redactMemorySecrets } from '../src/index.js';

/**
 * Regression suite for hyphen-ended secret token boundaries in declarative memory redaction.
 * Ensures trailing token lookaheads redact minimum-length, longer, and multi-hyphen secrets
 * without leaking trailing hyphens or consuming sentence punctuation.
 * Author: Tanner
 */

describe('@osmat/harness — hyphen-ended secret redaction boundaries', () => {
  it('redacts minimum-length and longer hyphen-ended sk-, AIza, xox*, and eyJ JWT tokens completely', () => {
    const minJwt = ['eyJ123456', '123456', '12345-'].join('.');
    const longJwt = ['eyJ1234567890', '1234567890', '1234567890-'].join('.');
    const minSk = ['sk', '123456789-'].join('-');
    const longSk = ['sk', '1234567890abcdef-'].join('-');
    const minAiza = `AIza${'123456789012345-'}`;
    const longAiza = `AIza${'12345678901234567890-'}`;
    const minXox = ['xoxb', 'a-'].join('-');
    const longXox = ['xoxp', '12345', '67890-'].join('-');

    const shortJwtRes = redactMemorySecrets(minJwt);
    expect(shortJwtRes.redactedCount).toBe(1);
    expect(shortJwtRes.sanitized).toBe('[REDACTED_JWT]');

    const longJwtRes = redactMemorySecrets(`token ${longJwt}`);
    expect(longJwtRes.redactedCount).toBe(1);
    expect(longJwtRes.sanitized).toBe('token [REDACTED_JWT]');

    const minSkRes = redactMemorySecrets(minSk);
    expect(minSkRes.redactedCount).toBe(1);
    expect(minSkRes.sanitized).toBe('sk-[REDACTED]');

    const longSkRes = redactMemorySecrets(`key=${longSk}`);
    expect(longSkRes.redactedCount).toBe(1);
    expect(longSkRes.sanitized).toBe('key=sk-[REDACTED]');

    const minAizaRes = redactMemorySecrets(minAiza);
    expect(minAizaRes.redactedCount).toBe(1);
    expect(minAizaRes.sanitized).toBe('AIza[REDACTED]');

    const longAizaRes = redactMemorySecrets(`google ${longAiza}`);
    expect(longAizaRes.redactedCount).toBe(1);
    expect(longAizaRes.sanitized).toBe('google AIza[REDACTED]');

    const minXoxRes = redactMemorySecrets(minXox);
    expect(minXoxRes.redactedCount).toBe(1);
    expect(minXoxRes.sanitized).toBe('xox-[REDACTED]');

    const longXoxRes = redactMemorySecrets(`slack ${longXox}`);
    expect(longXoxRes.redactedCount).toBe(1);
    expect(longXoxRes.sanitized).toBe('slack xox-[REDACTED]');

    const normalized = normalizeDeclarativeEntry(`JWT ${minJwt}`);
    expect(normalized.redactedCount).toBe(1);
    expect(normalized.normalized).toBe('JWT [REDACTED_JWT]');
    expect(normalized.warnings.length).toBeGreaterThanOrEqual(1);
  });

  it('redacts tokens ending in multiple hyphens without leaking trailing hyphens', () => {
    const multiHyphenJwt = ['eyJ123456', '123456', '1234--'].join('.');
    const multiHyphenSk = ['sk', '12345678--'].join('-');
    const multiHyphenAiza = `AIza${'12345678901234--'}`;
    const multiHyphenXox = ['xoxs', '12345--'].join('-');

    const raw = [multiHyphenJwt, multiHyphenSk, multiHyphenAiza, multiHyphenXox].join('\n');
    const first = redactMemorySecrets(raw);
    expect(first.redactedCount).toBe(4);
    expect(first.sanitized).toBe(['[REDACTED_JWT]', 'sk-[REDACTED]', 'AIza[REDACTED]', 'xox-[REDACTED]'].join('\n'));

    const second = redactMemorySecrets(first.sanitized);
    expect(second.redactedCount).toBe(0);
    expect(second.sanitized).toBe(first.sanitized);
  });

  it('preserves trailing sentence punctuation after hyphen-ended secrets and remains idempotent', () => {
    const jwt = ['eyJ123456', '123456', '12345-'].join('.');
    const sk = ['sk', '123456789-'].join('-');
    const aiza = `AIza${'123456789012345-'}`;
    const xox = ['xoxb', '12345-'].join('-');

    const raw = [
      `Use ${sk}.`,
      `Backup "${jwt}", then rotate.`,
      `Cloud (${aiza}); Slack: ${xox}!`,
    ].join('\n');

    const first = redactMemorySecrets(raw);
    expect(first.redactedCount).toBe(4);
    expect(first.sanitized).toBe([
      'Use sk-[REDACTED].',
      'Backup "[REDACTED_JWT]", then rotate.',
      'Cloud (AIza[REDACTED]); Slack: xox-[REDACTED]!',
    ].join('\n'));

    const second = redactMemorySecrets(first.sanitized);
    expect(second.redactedCount).toBe(0);
    expect(second.sanitized).toBe(first.sanitized);
  });

  it('does not redact below-minimum-length hyphen-ended prose tokens', () => {
    const safeProse = 'Notes: sk-12345678-, AIza12345678901234-, eyJ12345.12345.12345-.';
    const res = redactMemorySecrets(safeProse);
    expect(res.redactedCount).toBe(0);
    expect(res.sanitized).toBe(safeProse);
  });
});
