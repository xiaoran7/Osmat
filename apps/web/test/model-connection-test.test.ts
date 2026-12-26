/**
 * Model Connection Test Bounded HTTP Status Classification & URL Secret Redaction Tests.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const probeMock = vi.hoisted(() => ({
  probeEndpointModels: vi.fn(),
}));

vi.mock('../src/state/productConfigActions', () => ({
  probeEndpointModels: probeMock.probeEndpointModels,
}));

import { redactSecretFromText, testModelProviderConnection } from '../src/state/modelConnectionTest';

describe('modelConnectionTest status classification and secret redaction', () => {
  afterEach(() => {
    probeMock.probeEndpointModels.mockReset();
  });

  it('redacts URL userinfo, query keys, Bearer tokens, and explicit API keys', () => {
    const raw =
      'connect failed for https://alice:topsecret@gw.example.test:4040/v1/models?key=qkey123&api_key=ak456&token=tok789&secret=sec000 with Bearer br-token-xyz and explicit sk-live-explicit-9999';
    const redacted = redactSecretFromText(raw, 'sk-live-explicit-9999');
    expect(redacted).not.toContain('topsecret');
    expect(redacted).not.toContain('qkey123');
    expect(redacted).not.toContain('ak456');
    expect(redacted).not.toContain('tok789');
    expect(redacted).not.toContain('sec000');
    expect(redacted).not.toContain('br-token-xyz');
    expect(redacted).not.toContain('sk-live-explicit-9999');
    expect(redacted).toContain('https://***@gw.example.test:4040/v1/models?key=***&api_key=***&token=***&secret=***');
    expect(redacted).toContain('Bearer ***');
  });

  it('classifies local port errors (:4010, :4030, :4040, :404) as unreachable instead of auth or HTTP 404', async () => {
    for (const port of ['4010', '4030', '4040', '404']) {
      probeMock.probeEndpointModels.mockResolvedValueOnce({
        ok: false,
        models: [],
        error: `connect ECONNREFUSED 127.0.0.1:${port}`,
      });
      const res = await testModelProviderConnection({
        baseUrl: `http://127.0.0.1:${port}`,
        apiKeyOptional: true,
        isEn: true,
      });
      expect(res.ok).toBe(false);
      expect(res.kind).toBe('unreachable');
      expect(res.headline).toContain('Connection failed');
      expect(res.headline).not.toContain('Authentication failed');
      expect(res.headline).not.toContain('HTTP 404');
    }
  });

  it('classifies genuine HTTP 401, 403, and 404 errors accurately', async () => {
    probeMock.probeEndpointModels.mockResolvedValueOnce({
      ok: false,
      models: [],
      error: '模型网关鉴权失败 (HTTP 401)',
    });
    const r401 = await testModelProviderConnection({
      baseUrl: 'https://api.example.test',
      apiKey: 'sk-test-401-key',
      isEn: true,
    });
    expect(r401.kind).toBe('auth');
    expect(r401.headline).toContain('Authentication failed');

    probeMock.probeEndpointModels.mockResolvedValueOnce({
      ok: false,
      models: [],
      error: 'UPSTREAM_HTTP_403: access denied',
    });
    const r403 = await testModelProviderConnection({
      baseUrl: 'https://api.example.test',
      apiKey: 'sk-test-403-key',
      isEn: false,
    });
    expect(r403.kind).toBe('auth');
    expect(r403.headline).toContain('鉴权失败');

    probeMock.probeEndpointModels.mockResolvedValueOnce({
      ok: false,
      models: [],
      error: '模型列表接口不存在 (HTTP 404)',
    });
    const r404 = await testModelProviderConnection({
      baseUrl: 'https://api.example.test',
      isEn: true,
    });
    expect(r404.kind).toBe('unreachable');
    expect(r404.headline).toContain('Endpoint not found (HTTP 404)');
  });

  it('redacts URL userinfo and query keys in unreachable error detail returned to the UI', async () => {
    probeMock.probeEndpointModels.mockResolvedValueOnce({
      ok: false,
      models: [],
      error: 'dial tcp https://bob:pw12345@127.0.0.1:4040/v1/models?token=tok-secret-88 failed',
    });
    const res = await testModelProviderConnection({
      baseUrl: 'http://127.0.0.1:4040',
      isEn: true,
    });
    expect(res.kind).toBe('unreachable');
    expect(res.headline).toContain('Connection failed');
    expect(res.detail).not.toContain('pw12345');
    expect(res.detail).not.toContain('tok-secret-88');
    expect(res.detail).toContain('https://***@127.0.0.1:4040/v1/models?token=***');
  });
});
