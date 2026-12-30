/**
 * Osmat — Unit tests for shared diagnostic secret redaction (`diagnostics-redaction.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { REDACTED_SECRET_PLACEHOLDER, redactDiagnosticSecrets } from '@osmat/protocol';

describe('@osmat/protocol redactDiagnosticSecrets', () => {
  it('returns an empty string unchanged', () => {
    expect(redactDiagnosticSecrets('')).toBe('');
  });

  it('redacts the entire token when the last characters are hyphens', () => {
    const samples = ['tok_abcd--', 'sk-abcdefgh--', 'eyJabcdefgh.abcdefgh.abcdef--'];
    for (const sample of samples) {
      expect(redactDiagnosticSecrets(`(${sample}).`)).toBe(`(${REDACTED_SECRET_PLACEHOLDER}).`);
    }
  });

  it('redacts PEM keys, basic-auth URLs, query/hash secrets, auth schemes, and known tokens idempotently', () => {
    const input = [
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----',
      'https://alice:supersecret@gateway.example.com/v1?api_key=AIzaSyDummyKey1234567890&ok=1#access_token=hash_tok_777',
      'wss://bob:wssecret@relay.example.com/ws?loopback_token=tok_loopback_42',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456',
      'Authorization: Basic dXNlcjpzZWNyZXQ=',
      'tokens: sk-proj-secret1234567890 sk_live_stripe12345678 ghp_1234567890abcdef1234567890 AKIA1234567890ABCDEF xoxb-1234-5678-abcd tok_ephemeral_99',
    ].join('\n');

    const once = redactDiagnosticSecrets(input);
    expect(once).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC');
    expect(once).not.toContain('alice:supersecret');
    expect(once).not.toContain('AIzaSyDummyKey1234567890');
    expect(once).not.toContain('hash_tok_777');
    expect(once).not.toContain('bob:wssecret');
    expect(once).not.toContain('tok_loopback_42');
    expect(once).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(once).not.toContain('dXNlcjpzZWNyZXQ=');
    expect(once).not.toContain('sk-proj-secret1234567890');
    expect(once).not.toContain('sk_live_stripe12345678');
    expect(once).not.toContain('ghp_1234567890abcdef1234567890');
    expect(once).not.toContain('AKIA1234567890ABCDEF');
    expect(once).not.toContain('xoxb-1234-5678-abcd');
    expect(once).not.toContain('tok_ephemeral_99');

    expect(once).toContain(`https://${REDACTED_SECRET_PLACEHOLDER}@gateway.example.com/v1?api_key=${REDACTED_SECRET_PLACEHOLDER}&ok=1#access_token=${REDACTED_SECRET_PLACEHOLDER}`);
    expect(once).toContain(`wss://${REDACTED_SECRET_PLACEHOLDER}@relay.example.com/ws?loopback_token=${REDACTED_SECRET_PLACEHOLDER}`);
    expect(once).toContain(`Authorization: Bearer ${REDACTED_SECRET_PLACEHOLDER}`);
    expect(once).toContain(`Authorization: Basic ${REDACTED_SECRET_PLACEHOLDER}`);
    expect(redactDiagnosticSecrets(once)).toBe(once);

    expect(
      redactDiagnosticSecrets('truncated: -----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtruncatedsecretbody'),
    ).toBe(`truncated: ${REDACTED_SECRET_PLACEHOLDER}`);
  });

  it('redacts multi-item Cookie and Set-Cookie headers across case variants and preserves following lines', () => {
    const markerA = 'synth_alpha_111';
    const markerB = 'synth_beta_222';
    const markerC = 'synth_gamma_333';
    const markerSet = 'synth_set_444';

    const input = [
      'Upstream request failed',
      `Cookie: alpha=${markerA}; beta=${markerB}; gamma=${markerC}`,
      'status=502 route=/v1/chat timeoutMs=15000',
      `cookie: first=${markerA}; second=${markerB}`,
      `COOKIE: x=${markerA}; y=${markerB}; z=${markerC}`,
      `Set-Cookie: sid=${markerSet}; Path=/; HttpOnly; SameSite=Lax`,
      'Cookie:   ',
      'next_line_ok=true',
    ].join('\n');

    const once = redactDiagnosticSecrets(input);
    expect(redactDiagnosticSecrets(once)).toBe(once);
    for (const marker of [markerA, markerB, markerC, markerSet]) {
      expect(once).not.toContain(marker);
    }
    expect(once).toContain(`Cookie: ${REDACTED_SECRET_PLACEHOLDER}\nstatus=502 route=/v1/chat timeoutMs=15000`);
    expect(once).toContain(`cookie: ${REDACTED_SECRET_PLACEHOLDER}`);
    expect(once).toContain(`COOKIE: ${REDACTED_SECRET_PLACEHOLDER}`);
    expect(once).toContain(`Set-Cookie: ${REDACTED_SECRET_PLACEHOLDER}`);
    expect(once).toContain('next_line_ok=true');

    // Quoted JSON and literal null values remain structurally valid.
    expect(redactDiagnosticSecrets(`{"cookie":"alpha=${markerA}; beta=${markerB}"}`)).toBe(
      `{"cookie":"${REDACTED_SECRET_PLACEHOLDER}"}`,
    );
    expect(redactDiagnosticSecrets('{cookie: null, ok: true}')).toBe('{cookie: null, ok: true}');
  });

  it('redacts quoted, escaped-quoted, and unquoted secret KV pairs without matching across newlines', () => {
    const input = [
      'escaped: {\\"api_key\\":\\"escaped-plain-key\\",\\"refresh_token\\":\\"escaped-refresh-val\\"}',
      'double: {"upstreamApiKey": "plain-upstream-999", "hasUpstreamApiKey": true, "token": null, "max_tokens": 4096}',
      "single: {'password': 'plain password with spaces', 'client-secret': 'plain-client-sec'}",
      'unquoted: X-API-Key: custom-unprefixed-key api_key=raw_plain_secret_123',
      'token:',
      'safe_next_line_value',
      'api_key=',
      'next_line_ok=true',
      'SyntaxError: Unexpected token } in JSON at position 12',
    ].join('\n');

    const once = redactDiagnosticSecrets(input);
    expect(once).not.toContain('escaped-plain-key');
    expect(once).not.toContain('escaped-refresh-val');
    expect(once).not.toContain('plain-upstream-999');
    expect(once).not.toContain('plain password with spaces');
    expect(once).not.toContain('plain-client-sec');
    expect(once).not.toContain('custom-unprefixed-key');
    expect(once).not.toContain('raw_plain_secret_123');

    expect(once).toContain(`\\"api_key\\":\\"${REDACTED_SECRET_PLACEHOLDER}\\"`);
    expect(once).toContain(`"upstreamApiKey": "${REDACTED_SECRET_PLACEHOLDER}"`);
    expect(once).toContain('"hasUpstreamApiKey": true');
    expect(once).toContain('"token": null');
    expect(once).toContain('"max_tokens": 4096');
    expect(once).toContain(`'password': '${REDACTED_SECRET_PLACEHOLDER}'`);
    expect(once).toContain(`X-API-Key: ${REDACTED_SECRET_PLACEHOLDER}`);
    expect(once).toContain(`api_key=${REDACTED_SECRET_PLACEHOLDER}`);
    expect(once).toContain('token:\nsafe_next_line_value');
    expect(once).toContain('api_key=\nnext_line_ok=true');
    expect(once).toContain('SyntaxError: Unexpected token } in JSON at position 12');
    expect(redactDiagnosticSecrets(once)).toBe(once);
  });
});
