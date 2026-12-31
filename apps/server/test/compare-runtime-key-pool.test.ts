/**
 * Osmat Server — Compare Runtime API Key Pool & Failover Tests (`compare-runtime-key-pool.test.ts`).
 * Verifies that `POST /v1/runs/compare`:
 * 1. Rotates round-robin across enabled profile API keys (skipping disabled keys).
 * 2. Fails over on HTTP 429 and 401 to a healthy backup key and records monotonic cooldowns.
 * 3. Shares cooldown state bidirectionally with `POST /v1/runs/stream`.
 * 4. Preserves explicit key override isolation and cross-origin stored-key isolation.
 * Author: Tanner
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { buildKeyPoolScopeKey, defaultProviderKeyPoolRuntime } from '../src/provider-key-pool-runtime.js';

const cleanupDirs: string[] = [];
const cleanupHubServers: OsmatServerHandle[] = [];
const cleanupWireServers: Server[] = [];

beforeEach(() => {
  defaultProviderKeyPoolRuntime.reset();
});

afterEach(async () => {
  defaultProviderKeyPoolRuntime.reset();
  for (const hub of cleanupHubServers.splice(0)) {
    await hub.shutdown();
  }
  for (const srv of cleanupWireServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface CapturedChatAttempt {
  model: string;
  authKey: string;
}

function extractBearerKey(req: IncomingMessage): string {
  const raw = req.headers.authorization;
  if (typeof raw !== 'string') return '';
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1]!.trim() : '';
}

function writeOpenAiSse(res: ServerResponse, model: string, text: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  res.write(`data: ${JSON.stringify({
    id: `chatcmpl-${model}`,
    object: 'chat.completion.chunk',
    model,
    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
  })}\n\n`);
  res.write(`data: ${JSON.stringify({
    id: `chatcmpl-${model}`,
    object: 'chat.completion.chunk',
    model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
  })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

async function startMockWireServer(
  onChat: (attempt: CapturedChatAttempt, res: ServerResponse) => void,
): Promise<{ baseUrl: string; chatAttempts: CapturedChatAttempt[] }> {
  const chatAttempts: CapturedChatAttempt[] = [];
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    if (req.method === 'GET' && url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'model-alpha', object: 'model' },
          { id: 'model-beta', object: 'model' },
        ],
      }));
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string };
        const attempt: CapturedChatAttempt = {
          model: String(body.model ?? 'unknown'),
          authKey: extractBearerKey(req),
        };
        chatAttempts.push(attempt);
        onChat(attempt, res);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bad json' } }));
      }
    });
  });

  cleanupWireServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, chatAttempts };
}

async function startTempHubServer(): Promise<{ hubUrl: string; srv: OsmatServerHandle }> {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-compare-keypool-'));
  cleanupDirs.push(dir);
  const srv = createOsmatServer({ dataDir: dir, workspaceDir: dir });
  cleanupHubServers.push(srv);
  const { url } = await srv.start(0, '127.0.0.1');
  return { hubUrl: url, srv };
}

function parseSseEvents(raw: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const block of raw.split('\n\n')) {
    const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
    if (!dataLine) continue;
    try {
      events.push(JSON.parse(dataLine.slice(6)) as Record<string, unknown>);
    } catch { /* ignore non-JSON */ }
  }
  return events;
}

function configureProfilePool(
  srv: OsmatServerHandle,
  baseUrl: string,
  apiKeys: Array<{ id: string; label: string; key: string; enabled: boolean }>,
  profileId = 'profile-pool-1',
): void {
  const firstEnabled = apiKeys.find((k) => k.enabled)?.key ?? apiKeys[0]?.key ?? '';
  srv.productStore.updateSettings({
    activeModelProfileId: profileId,
    modelProfilePatches: [
      {
        id: profileId,
        name: 'Mock Pool Provider',
        presetId: 'openai',
        baseUrl,
        apiKey: firstEnabled,
        apiKeys,
        defaultModelId: 'model-alpha',
      },
    ],
  });
}

describe('POST /v1/runs/compare API key pool failover & cooldowns', () => {
  it('rotates round-robin across enabled profile keys for parallel compare targets and skips disabled keys', async () => {
    const { hubUrl, srv } = await startTempHubServer();
    const { baseUrl, chatAttempts } = await startMockWireServer((attempt, res) => {
      writeOpenAiSse(res, attempt.model, `reply-from-${attempt.authKey}`);
    });

    configureProfilePool(srv, baseUrl, [
      { id: 'k1', label: 'Key 1', key: 'sk-pool-one-1111', enabled: true },
      { id: 'k2', label: 'Paused', key: 'sk-pool-disabled-2222', enabled: false },
      { id: 'k3', label: 'Key 3', key: 'sk-pool-three-3333', enabled: true },
    ]);

    const session = srv.productStore.createSession({ title: 'Compare Rotation' });
    const res = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.sessionId,
        prompt: 'Say hi',
        modelIds: ['model-alpha', 'model-beta'],
        maxTurns: 1,
      }),
    });

    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text());
    const targetDones = events.filter((e) => e.type === 'compare_target_done');
    expect(targetDones).toHaveLength(2);
    expect(targetDones.every((e) => e.ok === true)).toBe(true);

    expect(chatAttempts).toHaveLength(2);
    const usedKeys = chatAttempts.map((a) => a.authKey).sort();
    expect(usedKeys).toEqual(['sk-pool-one-1111', 'sk-pool-three-3333']);
    expect(usedKeys).not.toContain('sk-pool-disabled-2222');
  });

  it('fails over on 429 rate-limit to a healthy backup key and records cooldown', async () => {
    const { hubUrl, srv } = await startTempHubServer();
    const { baseUrl, chatAttempts } = await startMockWireServer((attempt, res) => {
      if (attempt.authKey === 'sk-primary-429-1111') {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' });
        res.end(JSON.stringify({ error: { message: 'rate limit exceeded' } }));
        return;
      }
      writeOpenAiSse(res, attempt.model, `ok-${attempt.model}`);
    });

    configureProfilePool(srv, baseUrl, [
      { id: 'k1', label: 'Primary', key: 'sk-primary-429-1111', enabled: true },
      { id: 'k2', label: 'Backup', key: 'sk-backup-ok-2222', enabled: true },
    ]);

    const session = srv.productStore.createSession({ title: 'Compare 429 Failover' });
    const res = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.sessionId,
        prompt: 'Test 429 failover',
        modelIds: ['model-alpha', 'model-beta'],
        maxTurns: 1,
      }),
    });

    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text());
    const targetDones = events.filter((e) => e.type === 'compare_target_done');
    expect(targetDones).toHaveLength(2);
    expect(targetDones.every((e) => e.ok === true)).toBe(true);

    expect(chatAttempts.some((a) => a.authKey === 'sk-primary-429-1111')).toBe(true);
    expect(chatAttempts.filter((a) => a.authKey === 'sk-backup-ok-2222')).toHaveLength(2);

    const scopeKey = buildKeyPoolScopeKey('profile-pool-1', baseUrl);
    expect(defaultProviderKeyPoolRuntime.isKeyCoolingDown(scopeKey, 'sk-primary-429-1111')).toBe(true);
    expect(defaultProviderKeyPoolRuntime.isKeyCoolingDown(scopeKey, 'sk-backup-ok-2222')).toBe(false);
  });

  it('fails over on 401 unauthorized to a healthy backup key and records cooldown', async () => {
    const { hubUrl, srv } = await startTempHubServer();
    const { baseUrl, chatAttempts } = await startMockWireServer((attempt, res) => {
      if (attempt.authKey === 'sk-primary-401-1111') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
        return;
      }
      writeOpenAiSse(res, attempt.model, `ok-${attempt.model}`);
    });

    configureProfilePool(srv, baseUrl, [
      { id: 'k1', label: 'Bad Key', key: 'sk-primary-401-1111', enabled: true },
      { id: 'k2', label: 'Good Key', key: 'sk-backup-ok-2222', enabled: true },
    ]);

    const session = srv.productStore.createSession({ title: 'Compare 401 Failover' });
    const res = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.sessionId,
        prompt: 'Test 401 failover',
        modelIds: ['model-alpha', 'model-beta'],
        maxTurns: 1,
      }),
    });

    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text());
    const targetDones = events.filter((e) => e.type === 'compare_target_done');
    expect(targetDones).toHaveLength(2);
    expect(targetDones.every((e) => e.ok === true)).toBe(true);

    expect(chatAttempts.some((a) => a.authKey === 'sk-primary-401-1111')).toBe(true);
    expect(chatAttempts.filter((a) => a.authKey === 'sk-backup-ok-2222')).toHaveLength(2);

    const scopeKey = buildKeyPoolScopeKey('profile-pool-1', baseUrl);
    expect(defaultProviderKeyPoolRuntime.isKeyCoolingDown(scopeKey, 'sk-primary-401-1111')).toBe(true);
    expect(defaultProviderKeyPoolRuntime.isKeyCoolingDown(scopeKey, 'sk-backup-ok-2222')).toBe(false);
  });

  it('shares cooldown state bidirectionally between POST /v1/runs/stream and POST /v1/runs/compare', async () => {
    const { hubUrl, srv } = await startTempHubServer();
    const { baseUrl, chatAttempts } = await startMockWireServer((attempt, res) => {
      if (attempt.authKey === 'sk-cooled-1111') {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' });
        res.end(JSON.stringify({ error: { message: 'rate limit exceeded' } }));
        return;
      }
      writeOpenAiSse(res, attempt.model, `healthy-${attempt.model}`);
    });

    configureProfilePool(srv, baseUrl, [
      { id: 'k1', label: 'Primary', key: 'sk-cooled-1111', enabled: true },
      { id: 'k2', label: 'Backup', key: 'sk-healthy-2222', enabled: true },
    ]);

    // Direction 1: /v1/runs/stream cools sk-cooled-1111 -> /v1/runs/compare skips it immediately.
    const streamSession = srv.productStore.createSession({ title: 'Stream First', modelId: 'model-alpha' });
    const streamRes1 = await fetch(`${hubUrl}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: streamSession.sessionId,
        prompt: 'Warm up cooldown via stream',
        modelId: 'model-alpha',
        maxTurns: 1,
      }),
    });
    expect(streamRes1.status).toBe(200);
    await streamRes1.text();
    expect(chatAttempts.some((a) => a.authKey === 'sk-cooled-1111')).toBe(true);

    chatAttempts.length = 0;
    const compareSession1 = srv.productStore.createSession({ title: 'Compare After Stream' });
    const compareRes1 = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: compareSession1.sessionId,
        prompt: 'Should honor stream cooldown',
        modelIds: ['model-alpha', 'model-beta'],
        maxTurns: 1,
      }),
    });
    expect(compareRes1.status).toBe(200);
    const compareEvents1 = parseSseEvents(await compareRes1.text());
    expect(compareEvents1.filter((e) => e.type === 'compare_target_done').every((e) => e.ok === true)).toBe(true);
    expect(chatAttempts).toHaveLength(2);
    expect(chatAttempts.every((a) => a.authKey === 'sk-healthy-2222')).toBe(true);

    // Direction 2: reset pool -> /v1/runs/compare cools sk-cooled-1111 -> /v1/runs/stream skips it immediately.
    defaultProviderKeyPoolRuntime.reset();
    chatAttempts.length = 0;

    const compareSession2 = srv.productStore.createSession({ title: 'Compare First' });
    const compareRes2 = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: compareSession2.sessionId,
        prompt: 'Warm up cooldown via compare',
        modelIds: ['model-alpha', 'model-beta'],
        maxTurns: 1,
      }),
    });
    expect(compareRes2.status).toBe(200);
    await compareRes2.text();
    expect(chatAttempts.some((a) => a.authKey === 'sk-cooled-1111')).toBe(true);

    chatAttempts.length = 0;
    const streamSession2 = srv.productStore.createSession({ title: 'Stream After Compare', modelId: 'model-alpha' });
    const streamRes2 = await fetch(`${hubUrl}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: streamSession2.sessionId,
        prompt: 'Should honor compare cooldown',
        modelId: 'model-alpha',
        maxTurns: 1,
      }),
    });
    expect(streamRes2.status).toBe(200);
    const streamEvents2 = parseSseEvents(await streamRes2.text());
    expect(streamEvents2.some((e) => e.type === 'run_done')).toBe(true);
    expect(chatAttempts).toHaveLength(1);
    expect(chatAttempts[0]!.authKey).toBe('sk-healthy-2222');
  });

  it('isolates explicit upstreamApiKey overrides and cross-origin upstreamBaseUrl overrides from the stored key pool', async () => {
    const { hubUrl, srv } = await startTempHubServer();
    const primaryWire = await startMockWireServer((attempt, res) => {
      if (attempt.authKey === 'sk-explicit-401-9999') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'explicit key unauthorized' } }));
        return;
      }
      writeOpenAiSse(res, attempt.model, `explicit-ok-${attempt.authKey}`);
    });
    const crossOriginWire = await startMockWireServer((attempt, res) => {
      writeOpenAiSse(res, attempt.model, `cross-origin-${attempt.authKey || 'none'}`);
    });

    configureProfilePool(srv, primaryWire.baseUrl, [
      { id: 'k1', label: 'Pool A', key: 'sk-pool-a-1111', enabled: true },
      { id: 'k2', label: 'Pool B', key: 'sk-pool-b-2222', enabled: true },
    ]);

    // 1. Explicit healthy key: uses only explicit key and never touches stored pool keys.
    const sessExplicitOk = srv.productStore.createSession({ title: 'Explicit Key OK' });
    const explicitOkRes = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessExplicitOk.sessionId,
        prompt: 'Use explicit key',
        modelIds: ['model-alpha', 'model-beta'],
        upstreamApiKey: 'sk-explicit-ok-8888',
        maxTurns: 1,
      }),
    });
    expect(explicitOkRes.status).toBe(200);
    const explicitOkEvents = parseSseEvents(await explicitOkRes.text());
    expect(explicitOkEvents.filter((e) => e.type === 'compare_target_done').every((e) => e.ok === true)).toBe(true);
    expect(primaryWire.chatAttempts).toHaveLength(2);
    expect(primaryWire.chatAttempts.every((a) => a.authKey === 'sk-explicit-ok-8888')).toBe(true);

    // 2. Explicit 401 key: does not fail over to stored pool keys and does not record pool cooldowns.
    primaryWire.chatAttempts.length = 0;
    const sessExplicitFail = srv.productStore.createSession({ title: 'Explicit Key 401' });
    const explicitFailRes = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessExplicitFail.sessionId,
        prompt: 'Explicit 401 must stay isolated',
        modelIds: ['model-alpha', 'model-beta'],
        upstreamApiKey: 'sk-explicit-401-9999',
        maxTurns: 1,
      }),
    });
    expect(explicitFailRes.status).toBe(200);
    const explicitFailEvents = parseSseEvents(await explicitFailRes.text());
    const explicitFailDones = explicitFailEvents.filter((e) => e.type === 'compare_target_done');
    expect(explicitFailDones).toHaveLength(2);
    expect(explicitFailDones.every((e) => e.ok === false)).toBe(true);
    expect(primaryWire.chatAttempts.every((a) => a.authKey === 'sk-explicit-401-9999')).toBe(true);

    const scopeKey = buildKeyPoolScopeKey('profile-pool-1', primaryWire.baseUrl);
    expect(defaultProviderKeyPoolRuntime.isKeyCoolingDown(scopeKey, 'sk-explicit-401-9999')).toBe(false);
    expect(defaultProviderKeyPoolRuntime.isKeyCoolingDown(scopeKey, 'sk-pool-a-1111')).toBe(false);
    expect(defaultProviderKeyPoolRuntime.isKeyCoolingDown(scopeKey, 'sk-pool-b-2222')).toBe(false);

    // 3. Cross-origin upstreamBaseUrl override without explicit key: stored pool keys must never leak.
    const sessCrossOrigin = srv.productStore.createSession({ title: 'Cross Origin Isolation' });
    const crossOriginRes = await fetch(`${hubUrl}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessCrossOrigin.sessionId,
        prompt: 'Cross origin must not leak keys',
        modelIds: ['model-alpha', 'model-beta'],
        upstreamBaseUrl: crossOriginWire.baseUrl,
        maxTurns: 1,
      }),
    });
    expect(crossOriginRes.status).toBe(200);
    await crossOriginRes.text();
    expect(crossOriginWire.chatAttempts).toHaveLength(2);
    expect(crossOriginWire.chatAttempts.every((a) => a.authKey === '')).toBe(true);
  });
});
