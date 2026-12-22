import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { isCancelRpcLine } from '../src/acp-server.js';
import { OsmatAcpServer, SERVER_VERSION, createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { OsmatDiskPersistence } from '../src/persistence.js';
import { StorageCorruptionError } from '../src/storage-errors.js';

describe('@osmat/server v0.3 persistence, Magpie discovery, custom codemode & ACP stdio', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('persists runs, parked tickets, induced skills, approvals, and DIY profile atomically across restarts', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-persist-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-persist-ws-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(wsDir, { recursive: true, force: true }));

    const hub1: OsmatServerHandle = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    const started1 = await hub1.start(0, '127.0.0.1');

    // 1) Apply custom DIY profile
    const diyRes = await fetch(`${started1.url}/v1/diy/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apply: true,
        rawJsonc: '{ "profileName": "Persisted v0.3 Hub", "compactionThresholdPct": 82 }',
      }),
    });
    expect(diyRes.status).toBe(200);

    // 2) Create run with idempotency key (returns 503 without liveApiEndpoint, still persists for replay/park)
    const runRes = await fetch(`${started1.url}/v1/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'persist-client-01',
        clientRunId: 'persist-run-001',
        sessionId: 'osmat_sess_persist_01',
        modelId: 'anthropic/claude-opus-4-6',
        prompt: '审查跨端持久化状态机并生成可重放快照',
      }),
    });
    expect(runRes.status).toBe(503);
    const createdRun = (await runRes.json()) as { runId: string; payloadSha256: string };

    const parkRes = await fetch(`${started1.url}/v1/runs/${createdRun.runId}/park`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'desktop_owner_confirm', checkpointStep: 2 }),
    });
    expect(parkRes.status).toBe(200);
    const parked = (await parkRes.json()) as { parkId: string };

    // 3) Induce a mobile skill and sign an explicitly recorded approval (zero fake startup approvals)
    const induceRes = await fetch(`${started1.url}/v1/mobile/induce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scenarioId: 'music_switch',
        name: '持久化切歌快路径技能',
        targetPackage: 'cn.toside.music.mobile',
        recordedWidth: 1080,
        recordedHeight: 2400,
        rawEvents: [{ kind: 'tap', x: 540, y: 1800, timestampMs: 120, uiLabel: '下一首' }],
      }),
    });
    expect(induceRes.status).toBe(200);
    const induced = (await induceRes.json()) as { skill: { skillId: string } };

    expect(hub1.store.listApprovals()).toHaveLength(0);
    hub1.store.upsertApproval({
      approvalId: 'appr_persist_01',
      runId: createdRun.runId,
      action: 'termux.exec',
      detail: 'Persist approval state across restart',
      risk: 'high',
      signer: 'StrongBox_EC_P256',
      status: 'pending',
      createdAt: new Date().toISOString(),
    });
    const initialApproval = hub1.store.listApprovals()[0]!;
    const approveRes = await fetch(`${started1.url}/v1/approvals/${initialApproval.approvalId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true }),
    });
    expect(approveRes.status).toBe(200);

    // Flush & close first instance
    await hub1.shutdown();

    const filesOnDisk = readdirSync(dataDir);
    expect(filesOnDisk).toContain('state.json');
    expect(filesOnDisk).toContain('events.jsonl');
    expect(filesOnDisk.some((f) => f.includes('.tmp.'))).toBe(false);
    expect(existsSync(join(dataDir, 'events.jsonl'))).toBe(true);
    expect(readFileSync(join(dataDir, 'events.jsonl'), 'utf8').trim().split('\n').length).toBeGreaterThanOrEqual(4);

    // Boot second instance pointing at the same dataDir
    const hub2: OsmatServerHandle = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true });
    cleanups.push(() => hub2.shutdown());
    const started2 = await hub2.start(0, '127.0.0.1');

    const capRes = await fetch(`${started2.url}/v1/capabilities`);
    expect(capRes.status).toBe(200);
    const caps = (await capRes.json()) as {
      diyProfile: { profileName: string; compactionThresholdPct: number };
      skills: Array<{ skillId: string }>;
      approvals: Array<{ approvalId: string; status: string }>;
      parkedRuns: Array<{ parkId: string; status: string }>;
      sessions: Array<{ sessionId: string }>;
    };
    expect(caps.diyProfile.profileName).toBe('Persisted v0.3 Hub');
    expect(caps.diyProfile.compactionThresholdPct).toBe(82);
    expect(caps.skills.some((s) => s.skillId === induced.skill.skillId)).toBe(true);
    expect(caps.approvals.find((a) => a.approvalId === initialApproval.approvalId)?.status).toBe('approved');
    expect(caps.parkedRuns.find((p) => p.parkId === parked.parkId)?.status).toBe('parked');
    expect(caps.sessions.some((s) => s.sessionId === 'osmat_sess_persist_01')).toBe(true);

    // Verify idempotent replay survives server restart!
    const replayRes = await fetch(`${started2.url}/v1/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'persist-client-01',
        clientRunId: 'persist-run-001',
        sessionId: 'osmat_sess_persist_01',
        modelId: 'anthropic/claude-opus-4-6',
        prompt: '审查跨端持久化状态机并生成可重放快照',
      }),
    });
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as { idempotentReplay: boolean; runId: string; status: string };
    expect(replayBody.idempotentReplay).toBe(true);
    expect(replayBody.runId).toBe(createdRun.runId);
    expect(replayBody.status).toBe('parked');
  });

  it('discovers Magpie /v1/models strictly read-only and falls back cleanly when offline', async () => {
    let observedHeaders: IncomingMessage['headers'] = {};
    let observedMethod = '';
    let mockStatus = 200;

    const mockMagpie = createServer((req: IncomingMessage, res: ServerResponse) => {
      observedMethod = req.method ?? '';
      observedHeaders = req.headers;
      if (req.url === '/v1/models' && mockStatus === 200) {
        const body = JSON.stringify({
          object: 'list',
          data: [
            {
              id: 'anthropic/claude-opus-4-6',
              display_name: 'Claude Opus 4.6 (Live)',
              owned_by: 'anthropic',
              reasoning: true,
              supported_reasoning_levels: [{ effort: 'high' }, { effort: 'xhigh' }],
              context_window: 1_000_000,
              max_output_tokens: 64_000,
              native_endpoints: ['/v1/messages'],
              magpie_price: { input: 5, output: 25 },
            },
            {
              id: 'group/fast-flash',
              display_name: 'Magpie Fast Group',
              owned_by: 'magpie-group',
              reasoning: false,
              context_window: 64_000,
              max_output_tokens: 8_192,
              magpie_price: { input: 0.05, output: 0.2 },
            },
            {
              id: 'openai/text-embedding-3-large',
              owned_by: 'openai',
            },
          ],
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
        return;
      }
      res.writeHead(mockStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'upstream_unavailable' }));
    });

    await new Promise<void>((resolveListen) => mockMagpie.listen(0, '127.0.0.1', resolveListen));
    cleanups.push(
      () =>
        new Promise<void>((resolveClose) => {
          if (!mockMagpie.listening) return resolveClose();
          mockMagpie.close(() => resolveClose());
        }),
    );
    const mockPort = (mockMagpie.address() as AddressInfo).port;
    const mockBase = `http://127.0.0.1:${mockPort}`;

    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-magpie-ws-'));
    cleanups.push(() => rm(wsDir, { recursive: true, force: true }));
    const hub = createOsmatServer({ port: 0, workspaceDir: wsDir, magpieUrl: mockBase, skipAdbProbe: true });
    cleanups.push(() => hub.shutdown());
    const started = await hub.start(0, '127.0.0.1');

    const liveRes = await fetch(`${started.url}/v1/magpie/discover`);
    expect(liveRes.status).toBe(200);
    const liveBody = (await liveRes.json()) as {
      connected: boolean;
      fallbackUsed: boolean;
      discoveredCount: number;
      endpoint: string;
      models: Array<{ id: string; tier: string }>;
    };
    expect(observedMethod).toBe('GET');
    expect(observedHeaders.authorization).toBe('Bearer magpie-osmat');
    expect(observedHeaders['user-agent']).toBe(`osmat/${SERVER_VERSION}`);
    expect(observedHeaders['x-magpie-prices']).toBe('1');
    expect(liveBody.connected).toBe(true);
    expect(liveBody.fallbackUsed).toBe(false);
    expect(liveBody.endpoint).toBe(`${mockBase}/v1/models`);
    expect(liveBody.discoveredCount).toBe(2);
    expect(liveBody.models.map((m) => m.id)).toEqual(['anthropic/claude-opus-4-6', 'group/fast-flash']);
    expect(liveBody.models[0]?.tier).toBe('frontier');
    expect(liveBody.models[1]?.tier).toBe('fast_weak');

    const catalog = await (await fetch(`${started.url}/v1/osmat-runner/models`)).json();
    expect(catalog.models[0].supported_reasoning_levels).toEqual(['high', 'xhigh']);
    expect(catalog.models[1].supported_reasoning_levels).toEqual([]);

    // Simulate non-200 / offline -> honest empty model list (zero fake catalog fallback)
    mockStatus = 503;
    const fallbackRes = await fetch(`${started.url}/v1/magpie/discover`);
    expect(fallbackRes.status).toBe(200);
    const fallbackBody = (await fallbackRes.json()) as {
      connected: boolean;
      fallbackUsed: boolean;
      discoveredCount: number;
      models: Array<{ id: string }>;
    };
    expect(fallbackBody.connected).toBe(false);
    expect(fallbackBody.fallbackUsed).toBe(false);
    expect(fallbackBody.discoveredCount).toBe(0);
    expect(fallbackBody.models).toEqual([]);
  });

  it('executes custom codemode scripts via POST /v1/codemode/run-custom with replay & budget guards', async () => {
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-cm-ws-'));
    cleanups.push(() => rm(wsDir, { recursive: true, force: true }));
    const hub = createOsmatServer({ port: 0, workspaceDir: wsDir, skipAdbProbe: true });
    cleanups.push(() => hub.shutdown());
    const started = await hub.start(0, '127.0.0.1');

    const customCode = [
      "const tb = await tools.commerce_fetch_sku({ platform: 'taobao', keyword: '燕麦' });",
      "const jd = await tools.commerce_fetch_sku({ platform: 'jd', keyword: '燕麦' });",
      'console.log(`Loaded ${tb.length + jd.length} items`);',
      'return { total: tb.length + jd.length, firstSku: tb[0].skuId };',
    ].join('\n');

    const okRes = await fetch(`${started.url}/v1/codemode/run-custom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: customCode, maxToolCalls: 6, simulateCrashReplay: true }),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      ok: boolean;
      consoleLogs?: string[];
      journal: Array<{ replayedFromJournal: boolean }>;
      finalOutput: string;
    };
    expect(okBody.ok).toBe(true);
    expect(okBody.consoleLogs).toEqual(['Loaded 10 items']);
    expect(okBody.journal).toHaveLength(2);
    expect(okBody.journal[0]?.replayedFromJournal).toBe(true);
    expect(okBody.finalOutput).toContain('"total": 10');

    const budgetRes = await fetch(`${started.url}/v1/codemode/run-custom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: customCode, maxToolCalls: 1 }),
    });
    expect(budgetRes.status).toBe(200);
    const budgetBody = (await budgetRes.json()) as { ok: boolean; errorHint?: string };
    expect(budgetBody.ok).toBe(false);
    expect(budgetBody.errorHint).toContain('budget exceeded');
  });

  it('completes full AgentHub ACP JSON-RPC 2.0 handshake, session lifecycle, streaming updates & history', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'osmat-acp-'));
    cleanups.push(() => rm(cwd, { recursive: true, force: true }));
    const acp = new OsmatAcpServer();

    const sendRpc = async (id: number, method: string, params?: Record<string, unknown>) => {
      const lines = await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    };

    // 1) initialize
    const [initMsg] = await sendRpc(1, 'initialize', { protocolVersion: '1.0' });
    expect(initMsg?.result).toEqual({
      protocolVersion: '1.0',
      serverInfo: { name: 'osmat', title: 'Osmat Adaptive Harness', version: SERVER_VERSION },
      capabilities: { loadSession: true },
    });

    // 2) agenthub/probe
    const [probeMsg] = await sendRpc(2, 'agenthub/probe');
    expect(probeMsg?.result).toEqual({
      available: true,
      binary_path: process.execPath,
      version: SERVER_VERSION,
      error: null,
    });

    // 3) agenthub/models
    const [modelsMsg] = await sendRpc(3, 'agenthub/models');
    const modelsResult = modelsMsg?.result as {
      models: Array<{ id: string; name: string; display_name: string; context_window: number }>;
    };
    expect(modelsResult.models).toHaveLength(6);
    expect(modelsResult.models[0]).toMatchObject({
      id: 'anthropic/claude-opus-4-6',
      display_name: 'Claude Opus 4.6',
      context_window: 1_000_000,
    });

    // 4) session/new + session/load
    const [newMsg] = await sendRpc(4, 'session/new', { cwd, model: 'group/fast-flash' });
    const sessionId = (newMsg?.result as { sessionId: string }).sessionId;
    expect(sessionId).toMatch(/^osmat_[0-9a-f-]{36}$/);

    const [loadMsg] = await sendRpc(5, 'session/load', { sessionId });
    expect((loadMsg?.result as { sessionId: string; modelId: string }).sessionId).toBe(sessionId);

    // 5a) session/prompt without configured upstream -> honest -32005 error (zero simulated trace)
    const [promptErr] = await sendRpc(6, 'session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '修复配置解析并运行单测验证' }],
    });
    expect((promptErr?.error as { code: number; message: string }).code).toBe(-32005);
    expect((promptErr?.error as { code: number; message: string }).message).toContain('acp_upstream_unconfigured');

    // 5b) session/prompt with real streamTurn -> streams live chunks & records history
    const liveAcp = new OsmatAcpServer(undefined, {
      apiBaseUrl: 'http://127.0.0.1:3425',
      streamTurn: async (req) => {
        req.onEvent?.({ type: 'thinking_delta', delta: 'Inspecting config.' });
        req.onEvent?.({ type: 'text_delta', delta: 'Live ACP reply verified.' });
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'end_turn',
          thinking: 'Inspecting config.',
          text: 'Live ACP reply verified.',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: 'anthropic',
          ttftMs: 8,
          usage: { inputTokens: 12, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    const sendLiveRpc = async (id: number, method: string, params?: Record<string, unknown>) => {
      const lines = await liveAcp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    };
    const [liveNew] = await sendLiveRpc(10, 'session/new', { cwd, model: 'anthropic/claude-opus-4-6' });
    const liveSid = (liveNew?.result as { sessionId: string }).sessionId;
    const liveFrames = await sendLiveRpc(11, 'session/prompt', { sessionId: liveSid, prompt: 'Verify live ACP' });
    expect(liveFrames.length).toBeGreaterThanOrEqual(4);
    expect(liveFrames.at(-1)?.result).toMatchObject({ stopReason: 'end_turn', sessionId: liveSid });
    const [liveHist] = await sendLiveRpc(12, 'agenthub/history', { sessionId: liveSid });
    expect(((liveHist?.result as { items: Array<{ content: string }> }).items).some((i) => i.content.includes('Live ACP reply verified.'))).toBe(true);

    // 6) agenthub/discover + session/cancel
    const [discoverMsg] = await sendRpc(7, 'agenthub/discover');
    const discovered = (discoverMsg?.result as { sessions: Array<{ sessionId: string }> }).sessions;
    expect(discovered.map((s) => s.sessionId)).toContain(sessionId);

    const [cancelMsg] = await sendRpc(9, 'session/cancel', { sessionId });
    expect(cancelMsg?.result).toMatchObject({ sessionId, cancelled: true, stopReason: 'cancelled' });
    expect(acp.getSession(sessionId)?.cancelled).toBe(true);
  });

  it('accounts ACP cache tokens, isolates stored apiKey by origin, surfaces errorMessage, verifies isCancelRpcLine & 256-session cap', async () => {
    const observedAuthKeys: Array<{ endpoint: string; apiKey: string }> = [];
    const acp = new OsmatAcpServer(
      { ...DEFAULT_DIY_PROFILE, liveApiEndpoint: 'http://127.0.0.1:3425', liveApiKey: 'sk-acp-secret-stored' },
      {
        streamTurn: async (req) => {
          observedAuthKeys.push({ endpoint: req.endpointBase, apiKey: req.apiKey });
          if (req.endpointBase.includes('fail.example')) {
            return {
              ok: false, protocolUsed: 'anthropic-messages', stopReason: 'error', text: '', thinking: '',
              toolCalls: [], resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 2,
              usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
              errorMessage: 'Upstream gateway rejected token',
            };
          }
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Done', thinking: '',
            toolCalls: [], resolvedModel: req.model.id, resolvedProvider: 'anthropic', ttftMs: 4,
            usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 400, cacheWriteTokens: 25 },
          };
        },
      },
    );

    const newLines = await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: {} }));
    const sid = (JSON.parse(newLines[0]!) as { result: { sessionId: string } }).result.sessionId;

    const okFrames = (
      await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid, prompt: 'Ping' } }))
    ).map((l) => JSON.parse(l) as Record<string, unknown>);
    const usageFrame = okFrames.find((f) => (f.params as { sessionUpdate?: string } | undefined)?.sessionUpdate === 'usage_update');
    expect((usageFrame?.params as { used: number }).used).toBe(575);
    expect(observedAuthKeys[0]?.apiKey).toBe('sk-acp-secret-stored');

    const failFrames = (
      await acp.handleRpcLine(
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: sid, prompt: 'Ping', apiBaseUrl: 'https://fail.example/v1' } }),
      )
    ).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(observedAuthKeys[1]?.apiKey).toBe('');
    expect((failFrames[0]?.error as { message: string }).message).toBe('Upstream gateway rejected token');

    // isCancelRpcLine precision & 256-session LRU eviction cap
    expect(isCancelRpcLine(JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's1' } }))).toBe(true);
    expect(isCancelRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { prompt: 'Explain session/cancel' } }))).toBe(false);

    const cappedAcp = new OsmatAcpServer(DEFAULT_DIY_PROFILE);
    let firstSid = '';
    for (let i = 0; i < 260; i += 1) {
      const lines = await cappedAcp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'session/new', params: {} }));
      const s = (JSON.parse(lines[0]!) as { result: { sessionId: string } }).result.sessionId;
      if (i === 0) firstSid = s;
    }
    expect(cappedAcp.getSession(firstSid)).toBeUndefined();
    const discLines = await cappedAcp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 999, method: 'agenthub/discover', params: {} }));
    const discSessions = (JSON.parse(discLines[0]!) as { result: { sessions: unknown[] } }).result.sessions;
    expect(discSessions).toHaveLength(256);
  });

  it('fails fast and quarantines corrupt state.json on sync and async snapshot loads', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-corrupt-state-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const corruptBody = '{"schemaVersion": 1, "runs": [CORRUPT_JSON';
    const statePath = join(dataDir, 'state.json');
    writeFileSync(statePath, corruptBody, 'utf8');

    const persistence = new OsmatDiskPersistence(dataDir);
    let syncErr: unknown;
    try {
      persistence.loadSnapshot();
    } catch (err) {
      syncErr = err;
    }
    expect(syncErr).toBeInstanceOf(StorageCorruptionError);
    const typedSync = syncErr as StorageCorruptionError;
    expect(typedSync.code).toBe('json_corrupt');
    expect(typedSync.filePath).toBe(statePath);
    expect(typedSync.quarantinePath).toBeTruthy();
    expect(existsSync(typedSync.quarantinePath!)).toBe(true);
    expect(readFileSync(typedSync.quarantinePath!, 'utf8')).toBe(corruptBody);
    expect(readFileSync(statePath, 'utf8')).toBe(corruptBody);

    await expect(persistence.loadSnapshotAsync()).rejects.toBeInstanceOf(StorageCorruptionError);
    const backups = readdirSync(dataDir).filter((f) => f.startsWith('state.json.corrupt.'));
    expect(backups.length).toBeGreaterThanOrEqual(2);
  });
});
