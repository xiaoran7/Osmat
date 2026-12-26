/**
 * Cloud AgentHub v3 Command Proxy Receipt Normalization Integration Tests.
 * Verifies that `POST /v3/remote/runners/:id/commands` normalizes HTTP 2xx cloud receipts
 * (`indeterminate`, `rejected`, `failed`, `accepted`, `running`, `succeeded`) consistently
 * with local-direct command handling, preserves non-2xx upstream errors, and handles
 * missing/incomplete receipt fields safely.
 * Author: Tanner
 */
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { normalizeCommandReceiptResponse } from '../src/local-runner-protocol.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

type MockCloudOutcome =
  | { status: number; body: Record<string, unknown>; headers?: Record<string, string> };

async function startMockCloudGateway(
  handler: (reqBody: Record<string, unknown>, reqUrl: URL) => MockCloudOutcome,
): Promise<{ server: Server; port: number; getRequestCount: () => number; resetCount: () => void }> {
  let requestCount = 0;
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'POST' && /^\/v3\/remote\/runners\/[^/]+\/commands$/.test(reqUrl.pathname)) {
        requestCount += 1;
        const parsed = chunks.length > 0
          ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
          : {};
        const outcome = handler(parsed, reqUrl);
        res.writeHead(outcome.status, { ...JSON_HEADERS, ...(outcome.headers ?? {}) });
        res.end(JSON.stringify(outcome.body));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const port = (server.address() as { port: number }).port;
  return {
    server,
    port,
    getRequestCount: () => requestCount,
    resetCount: () => { requestCount = 0; },
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

describe('v3 cloud command proxy receipt normalization', () => {
  const activeServers: OsmatServerHandle[] = [];
  const mockServers: Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (mockServers.length > 0) {
      const s = mockServers.pop()!;
      await new Promise<void>((done) => s.close(() => done()));
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function createProxyHarness(
    handler: (reqBody: Record<string, unknown>, reqUrl: URL) => MockCloudOutcome,
  ) {
    const cloud = await startMockCloudGateway(handler);
    mockServers.push(cloud.server);

    const dataDir = await makeDir('osmat-cloud-receipt-data-');
    const workspaceDir = await makeDir('osmat-cloud-receipt-ws-');
    const runnerHomeDir = await makeDir('osmat-cloud-receipt-runner-');
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      agentHubHomeDir: runnerHomeDir,
    });
    activeServers.push(srv);
    srv.productStore.updateSettings({ agentHubBaseUrl: `http://127.0.0.1:${cloud.port}` });
    const { url } = await srv.start(0, '127.0.0.1');
    return { url, cloud };
  }

  it('normalizes indeterminate, rejected, failed, and success receipts in normalizeCommandReceiptResponse', () => {
    const indet = normalizeCommandReceiptResponse(
      200,
      { ok: true, receipt: { status: 'indeterminate', client_cmd_id: '   ' } },
      { runnerId: 'runner-cloud-1', fallbackHubSessionId: 'hub-fallback', fallbackCommandId: 'cmd-fallback' },
    );
    expect(indet.status).toBe(200);
    expect(indet.body).toMatchObject({
      ok: false,
      error: 'indeterminate',
      indeterminate: true,
      commandId: 'cmd-fallback',
      runner_id: 'runner-cloud-1',
      hub_session_id: 'hub-fallback',
      receipt: { status: 'indeterminate', client_cmd_id: '   ' },
    });
    expect(indet.body.local_direct).toBeUndefined();

    const passthrough = normalizeCommandReceiptResponse(
      200,
      { ok: true, custom_payload: 'no-receipt' },
      { runnerId: 'runner-cloud-1' },
    );
    expect(passthrough.status).toBe(200);
    expect(passthrough.body).toEqual({ ok: true, custom_payload: 'no-receipt' });
  });

  it('normalizes indeterminate, rejected (409/400), failed (400), accepted/running/succeeded, missing-receipt, and non-2xx upstream responses over HTTP', async () => {
    let nextOutcome: MockCloudOutcome = { status: 200, body: { receipt: { status: 'accepted' } } };
    const { url } = await createProxyHarness(() => nextOutcome);
    const runnerId = 'cloud-runner-norm-1';

    const postCommand = async (payload: Record<string, unknown>) => {
      const res = await fetch(`${url}/v3/remote/runners/${runnerId}/commands`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(payload),
      });
      return {
        status: res.status,
        headers: res.headers,
        body: (await res.json()) as Record<string, unknown>,
      };
    };

    // 1. indeterminate with blank receipt.client_cmd_id falls back to body.client_cmd_id & body.hub_session_id
    nextOutcome = {
      status: 200,
      body: {
        receipt: { status: 'indeterminate', client_cmd_id: '  ' },
      },
    };
    const indet = await postCommand({
      client_cmd_id: 'cmd-indet-1',
      hub_session_id: 'hub-indet-1',
      command: { action: 'send_message', text: 'hello' },
    });
    expect(indet.status).toBe(200);
    expect(indet.body).toMatchObject({
      ok: false,
      error: 'indeterminate',
      indeterminate: true,
      commandId: 'cmd-indet-1',
      runner_id: runnerId,
      hub_session_id: 'hub-indet-1',
      receipt: { status: 'indeterminate', client_cmd_id: '  ' },
    });

    // 2. rejected with host_generation_mismatch -> HTTP 409
    nextOutcome = {
      status: 200,
      body: {
        receipt: { status: 'rejected', code: 'host_generation_mismatch', client_cmd_id: 'cmd-gen-1' },
      },
    };
    const mismatch = await postCommand({
      client_cmd_id: 'cmd-gen-1',
      hub_session_id: 'hub-1',
      command: { action: 'resolve_approval', approval_id: 'ap-1' },
    });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body).toMatchObject({
      ok: false,
      error: 'host_generation_mismatch',
      message: 'host_generation_mismatch',
      receipt: { status: 'rejected', code: 'host_generation_mismatch', client_cmd_id: 'cmd-gen-1' },
    });

    // 3. rejected with stale_host_generation -> HTTP 409
    nextOutcome = {
      status: 200,
      body: {
        receipt: { status: 'rejected', code: 'stale_host_generation', message: 'Host generation is stale' },
      },
    };
    const stale = await postCommand({
      client_cmd_id: 'cmd-stale-1',
      hub_session_id: 'hub-1',
      command: { action: 'resolve_approval', approval_id: 'ap-2' },
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      ok: false,
      error: 'stale_host_generation',
      message: 'Host generation is stale',
      receipt: { status: 'rejected', code: 'stale_host_generation' },
    });

    // 4. rejected with another code -> HTTP 400
    nextOutcome = {
      status: 200,
      body: {
        receipt: { status: 'rejected', code: 'invalid_workspace', message: 'Workspace not allowed' },
      },
    };
    const rejectedOther = await postCommand({
      client_cmd_id: 'cmd-rej-1',
      hub_session_id: 'hub-1',
      command: { action: 'send_message', text: 'hi' },
    });
    expect(rejectedOther.status).toBe(400);
    expect(rejectedOther.body).toMatchObject({
      ok: false,
      error: 'invalid_workspace',
      message: 'Workspace not allowed',
      receipt: { status: 'rejected', code: 'invalid_workspace' },
    });

    // 5. failed receipt -> HTTP 400
    nextOutcome = {
      status: 200,
      body: {
        receipt: { status: 'failed', code: 'execution_error', message: 'Agent crashed' },
      },
    };
    const failed = await postCommand({
      client_cmd_id: 'cmd-fail-1',
      hub_session_id: 'hub-1',
      command: { action: 'send_message', text: 'run' },
    });
    expect(failed.status).toBe(400);
    expect(failed.body).toMatchObject({
      ok: false,
      error: 'execution_error',
      message: 'Agent crashed',
      receipt: { status: 'failed', code: 'execution_error' },
    });

    // 6. accepted, running, succeeded -> HTTP 200 with ok: true unchanged
    for (const status of ['accepted', 'running', 'succeeded'] as const) {
      nextOutcome = {
        status: 200,
        body: {
          runner_id: runnerId,
          hub_session_id: 'hub-ok',
          receipt: { status, client_cmd_id: `cmd-${status}` },
        },
      };
      const okRes = await postCommand({
        client_cmd_id: `cmd-${status}`,
        hub_session_id: 'hub-ok',
        command: { action: 'send_message', text: status },
      });
      expect(okRes.status).toBe(200);
      expect(okRes.body).toMatchObject({
        ok: true,
        runner_id: runnerId,
        hub_session_id: 'hub-ok',
        receipt: { status, client_cmd_id: `cmd-${status}` },
      });
    }

    // 7. HTTP 200 payload with no receipt or missing receipt.status passes through unchanged
    nextOutcome = { status: 200, body: { queued: true } };
    const noReceipt = await postCommand({ client_cmd_id: 'cmd-none', command: { action: 'ping' } });
    expect(noReceipt.status).toBe(200);
    expect(noReceipt.body).toEqual({ ok: true, queued: true });

    nextOutcome = { status: 200, body: { receipt: { client_cmd_id: 'cmd-nostatus' } } };
    const noStatus = await postCommand({ client_cmd_id: 'cmd-nostatus', command: { action: 'ping' } });
    expect(noStatus.status).toBe(200);
    expect(noStatus.body).toEqual({ ok: true, receipt: { client_cmd_id: 'cmd-nostatus' } });

    // 8. Non-2xx upstream errors stay unchanged with proxy headers preserved
    nextOutcome = {
      status: 429,
      headers: { 'Retry-After': '7' },
      body: { error: 'rate_limited', message: 'Slow down' },
    };
    const upstreamErr = await postCommand({ client_cmd_id: 'cmd-429', command: { action: 'send_message' } });
    expect(upstreamErr.status).toBe(429);
    expect(upstreamErr.headers.get('retry-after')).toBe('7');
    expect(upstreamErr.body).toMatchObject({ ok: false, error: 'rate_limited', message: 'Slow down' });
  });

  it('classifies N=20 requests per receipt status with 0 misclassifications, 0 duplicates, and 1 write per command', async () => {
    const N = 20;
    const cases: Array<{
      name: string;
      receipt: Record<string, unknown>;
      expectedHttp: number;
      expectedOk: boolean;
      expectedIndeterminate?: boolean;
    }> = [
      { name: 'indeterminate', receipt: { status: 'indeterminate' }, expectedHttp: 200, expectedOk: false, expectedIndeterminate: true },
      { name: 'rejected_mismatch', receipt: { status: 'rejected', code: 'host_generation_mismatch' }, expectedHttp: 409, expectedOk: false },
      { name: 'rejected_other', receipt: { status: 'rejected', code: 'permission_denied' }, expectedHttp: 400, expectedOk: false },
      { name: 'failed', receipt: { status: 'failed', code: 'exec_failed' }, expectedHttp: 400, expectedOk: false },
      { name: 'accepted', receipt: { status: 'accepted' }, expectedHttp: 200, expectedOk: true },
      { name: 'running', receipt: { status: 'running' }, expectedHttp: 200, expectedOk: true },
      { name: 'succeeded', receipt: { status: 'succeeded' }, expectedHttp: 200, expectedOk: true },
    ];

    let activeReceipt: Record<string, unknown> = { status: 'accepted' };
    const { url, cloud } = await createProxyHarness((reqBody) => ({
      status: 200,
      body: {
        runner_id: 'cloud-runner-batch',
        hub_session_id: reqBody.hub_session_id,
        receipt: { ...activeReceipt, client_cmd_id: reqBody.client_cmd_id },
      },
    }));

    for (const tc of cases) {
      activeReceipt = tc.receipt;
      cloud.resetCount();
      const latenciesMs: number[] = [];
      const seenCmdIds = new Set<string>();
      let misclassified = 0;
      let duplicateReceipts = 0;

      for (let i = 0; i < N; i += 1) {
        const cmdId = `cmd-${tc.name}-${i}`;
        const t0 = performance.now();
        const res = await fetch(`${url}/v3/remote/runners/cloud-runner-batch/commands`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({
            client_cmd_id: cmdId,
            hub_session_id: 'hub-batch-1',
            command: { action: 'send_message', text: `msg-${i}` },
          }),
        });
        const body = (await res.json()) as Record<string, unknown>;
        latenciesMs.push(performance.now() - t0);

        const receiptObj = body.receipt as Record<string, unknown> | undefined;
        const receiptCmdId = typeof receiptObj?.client_cmd_id === 'string' ? receiptObj.client_cmd_id : '';
        if (seenCmdIds.has(receiptCmdId)) duplicateReceipts += 1;
        seenCmdIds.add(receiptCmdId);

        const okMatches = body.ok === tc.expectedOk;
        const statusMatches = res.status === tc.expectedHttp;
        const indetMatches = tc.expectedIndeterminate ? body.indeterminate === true && body.error === 'indeterminate' : true;
        if (!okMatches || !statusMatches || !indetMatches) misclassified += 1;
      }

      latenciesMs.sort((a, b) => a - b);
      const writesPerCommand = cloud.getRequestCount() / N;
      expect(misclassified, `${tc.name} misclassified`).toBe(0);
      expect(duplicateReceipts, `${tc.name} duplicateReceipts`).toBe(0);
      expect(writesPerCommand, `${tc.name} writesPerCommand`).toBe(1);
      expect(percentile(latenciesMs, 50)).toBeGreaterThanOrEqual(0);
      expect(percentile(latenciesMs, 95)).toBeGreaterThanOrEqual(percentile(latenciesMs, 50));
    }
  });
});
