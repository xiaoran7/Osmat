import { describe, expect, it } from 'vitest';
import {
  DeclarativeMemoryStore,
  MEMORY_CHAR_LIMIT,
  MEMORY_ENTRY_DELIMITER,
  USER_CHAR_LIMIT,
  redactMemorySecrets,
} from '../src/index.js';

describe('DeclarativeMemoryStore hardening: bounds, secret redaction, and patch()', () => {
  it('bounds oversized single-entry memoryRaw and userRaw hydration to their character limits', () => {
    const store = new DeclarativeMemoryStore({
      memoryRaw: 'M'.repeat(3500),
      userRaw: 'U'.repeat(2000),
    });

    const state = store.getState();
    expect(state.memoryChars).toBeLessThanOrEqual(MEMORY_CHAR_LIMIT);
    expect(state.memoryChars).toBe(MEMORY_CHAR_LIMIT);
    expect(state.memoryEntries).toHaveLength(1);
    expect(state.memoryEntries[0]!.length).toBe(MEMORY_CHAR_LIMIT);

    expect(state.userChars).toBeLessThanOrEqual(USER_CHAR_LIMIT);
    expect(state.userChars).toBe(USER_CHAR_LIMIT);
    expect(state.userEntries).toHaveLength(1);
    expect(state.userEntries[0]!.length).toBe(USER_CHAR_LIMIT);
  });

  it('keeps the newest valid entries within budget for multi-entry memoryRaw/userRaw and memoryEntries/userEntries', () => {
    const memEntries = [
      `mem-0:${'a'.repeat(700)}`,
      `mem-1:${'b'.repeat(700)}`,
      `mem-2:${'c'.repeat(700)}`,
      `mem-3:${'d'.repeat(700)}`,
    ];
    const userEntries = [
      `usr-0:${'w'.repeat(450)}`,
      `usr-1:${'x'.repeat(450)}`,
      `usr-2:${'y'.repeat(450)}`,
      `usr-3:${'z'.repeat(450)}`,
    ];

    const fromRaw = new DeclarativeMemoryStore({
      memoryRaw: memEntries.join(MEMORY_ENTRY_DELIMITER),
      userRaw: userEntries.join(MEMORY_ENTRY_DELIMITER),
    });
    expect(fromRaw.getState().memoryChars).toBeLessThanOrEqual(MEMORY_CHAR_LIMIT);
    expect(fromRaw.getState().memoryEntries).toEqual([memEntries[1], memEntries[2], memEntries[3]]);
    expect(fromRaw.getState().userChars).toBeLessThanOrEqual(USER_CHAR_LIMIT);
    expect(fromRaw.getState().userEntries).toEqual([userEntries[1], userEntries[2], userEntries[3]]);

    // Subsequent add() succeeds when remaining budget allows
    const added = fromRaw.add('MEMORY.md', 'short note');
    expect(added.ok).toBe(true);
    expect(added.charsUsed).toBeLessThanOrEqual(MEMORY_CHAR_LIMIT);

    const fromArrays = new DeclarativeMemoryStore({
      memoryEntries: memEntries,
      userEntries,
    });
    expect(fromArrays.getState().memoryEntries).toEqual([memEntries[1], memEntries[2], memEntries[3]]);
    expect(fromArrays.getState().userEntries).toEqual([userEntries[1], userEntries[2], userEntries[3]]);
  });

  it('redacts AWS AKIA keys, Slack xox* tokens, PEM private keys, and key-value secrets idempotently', () => {
    const awsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const slackBot = ['xoxb', '1234567890', '123456789012', 'AbCdEfGhIjKlMnOp'].join('-');
    const slackUser = ['xoxp', '9988776655', '4433221100', 'XyZzAbCd'].join('-');
    const pemBlock = [
      ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '),
      'MIIEowIBAAKCAQEAtestpayloadline1',
      'MIIEowIBAAKCAQEAtestpayloadline2',
      ['-----END', 'RSA PRIVATE KEY-----'].join(' '),
    ].join('\n');
    const kvSecret = 'api_key="super_secret_value_12345"';

    const raw = [
      `aws=${awsKey}`,
      `slack=${slackBot} ${slackUser}`,
      pemBlock,
      kvSecret,
    ].join('\n');

    const first = redactMemorySecrets(raw);
    expect(first.redactedCount).toBe(5);
    expect(first.sanitized).not.toContain(awsKey);
    expect(first.sanitized).not.toContain(slackBot);
    expect(first.sanitized).not.toContain(slackUser);
    expect(first.sanitized).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(first.sanitized).not.toContain('MIIEowIBAAKCAQEAtestpayloadline1');
    expect(first.sanitized).not.toContain('super_secret_value_12345');
    expect(first.sanitized).toContain('AKIA[REDACTED]');
    expect(first.sanitized).toContain('xox-[REDACTED]');
    expect(first.sanitized).toContain('[REDACTED_PRIVATE_KEY]');
    expect(first.sanitized).toContain('api_key="[REDACTED]"');

    // Second pass must be idempotent (zero additional redactions)
    const second = redactMemorySecrets(first.sanitized);
    expect(second.redactedCount).toBe(0);
    expect(second.sanitized).toBe(first.sanitized);
  });

  it('redacts truncated/unclosed PEM private keys including their Base64 body without leaking payload', () => {
    const unclosedMultiline = [
      'prefix note',
      ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '),
      'MIIEowIBAAKCAQEAleakedBase64LineOne+/=',
      'MIIEowIBAAKCAQEAleakedBase64LineTwo+/=',
    ].join('\n');

    const multiRes = redactMemorySecrets(unclosedMultiline);
    expect(multiRes.redactedCount).toBe(1);
    expect(multiRes.sanitized).toBe('prefix note\n[REDACTED_PRIVATE_KEY]');
    expect(multiRes.sanitized).not.toContain('MIIEowIBAAKCAQEAleakedBase64LineOne');
    expect(multiRes.sanitized).not.toContain('MIIEowIBAAKCAQEAleakedBase64LineTwo');

    const unclosedInline = `key=${['-----BEGIN', 'OPENSSH PRIVATE KEY-----'].join(' ')} b3BlbnNzaC1rZXktdjEAAAAtruncated`;
    const inlineRes = redactMemorySecrets(unclosedInline);
    expect(inlineRes.redactedCount).toBe(1);
    expect(inlineRes.sanitized).toBe('key=[REDACTED_PRIVATE_KEY]');
    expect(inlineRes.sanitized).not.toContain('b3BlbnNzaC1rZXktdjE');

    // Also verify through DeclarativeMemoryStore.add() that truncated PEM bodies are never stored
    const store = new DeclarativeMemoryStore();
    const added = store.add('MEMORY.md', unclosedMultiline);
    expect(added.ok).toBe(true);
    expect(added.redactedCount).toBe(1);
    expect(added.entries).toEqual(['prefix note\n[REDACTED_PRIVATE_KEY]']);

    // Idempotent on second pass
    const second = redactMemorySecrets(multiRes.sanitized);
    expect(second.redactedCount).toBe(0);
    expect(second.sanitized).toBe(multiRes.sanitized);
  });

  it('preserves splice-boundary redactedCount and deduplicated warnings in patch()', () => {
    const store = new DeclarativeMemoryStore({
      memoryEntries: ['Auth token prefix is sk-SHORT'],
    });

    const spliced = store.patch('MEMORY.md', 'SHORT', '1234567890abcdef');
    expect(spliced.ok).toBe(true);
    expect(spliced.redactedCount).toBe(1);
    expect(spliced.warnings).toContain('Redacted 1 secret token(s) before storing in memory.');
    expect(spliced.entries).toEqual(['Auth token prefix is sk-[REDACTED]']);

    const storeBoth = new DeclarativeMemoryStore({
      memoryEntries: ['Pair: sk-SHORT'],
    });
    const bothPasses = storeBoth.patch(
      'MEMORY.md',
      'SHORT',
      '1234567890abcdef and AKIAIOSFODNN7EXAMPLE',
    );
    expect(bothPasses.ok).toBe(true);
    expect(bothPasses.redactedCount).toBe(2);
    expect(bothPasses.warnings).toContain('Redacted 1 secret token(s) before storing in memory.');
    expect(bothPasses.warnings).toHaveLength(1);
    expect(bothPasses.entries).toEqual(['Pair: sk-[REDACTED] and AKIA[REDACTED]']);
  });

  it('consolidates duplicate entries after patch() just like add()', () => {
    const store = new DeclarativeMemoryStore({
      memoryEntries: [
        'Local hub listens on port 4390',
        'Default runner port is 4391',
        'Build target is Node 22',
      ],
    });

    const res = store.patch('MEMORY.md', 'Default runner port is 4391', 'local hub listens on   port 4390');
    expect(res.ok).toBe(true);
    expect(res.entries).toEqual([
      'local hub listens on   port 4390',
      'Build target is Node 22',
    ]);
  });
});
