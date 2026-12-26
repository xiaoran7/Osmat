/**
 * Regression test for degraded `/trace` guard in `MagpieCloudClient.fetchDashboardSnapshot`.
 * Ensures `recentRequests` are never silently substituted into `trace` when `/trace` fails.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { MagpieCloudClient } from '../src/magpie-cloud-client.js';

describe('@osmat/plugins MagpieCloudClient degraded trace guard', () => {
  it('returns empty trace and preserves degradedEndpoints when /trace fails instead of copying recentRequests', async () => {
    const jsonRes = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

    const client = new MagpieCloudClient({
      baseUrl: 'http://127.0.0.1:3425',
      maxRetries: 0,
      fetchImpl: (async (input) => {
        const url = String(input);
        if (url.includes('/v1/magpie/trace')) {
          return jsonRes({ error: { code: 'TRACE_UNAVAILABLE', message: 'trace store offline' } }, 503);
        }
        if (url.includes('/v1/magpie/usage/requests')) {
          return jsonRes({
            rows: [
              {
                id: 'req-recent-1',
                timestamp: '2026-12-25T10:00:00Z',
                model: 'claude-sonnet-4-6',
                provider: 'anthropic',
                status: 200,
                input_tokens: 4000,
                output_tokens: 500,
                cache_read_tokens: 3000,
                cache_write_tokens: 0,
              },
            ],
          });
        }
        if (url.includes('/api/hello')) {
          return jsonRes({ ok: true, service: 'magpie', version: '1.0.0' });
        }
        return jsonRes({ ok: true });
      }) as typeof fetch,
    });

    const snapshot = await client.fetchDashboardSnapshot('24h');
    expect(snapshot.ok).toBe(true);
    expect(snapshot.degradedEndpoints).toContain('trace');
    expect(snapshot.recentRequests).toHaveLength(1);
    expect(snapshot.recentRequests?.[0]?.totalTokens).toBe(7500);
    expect(snapshot.trace).toEqual([]);
  });
});
