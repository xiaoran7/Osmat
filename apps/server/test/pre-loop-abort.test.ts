/**
 * Osmat — Pre-Loop Detached Abort & Shared Discovery Isolation Regression Suite.
 * Author: Tanner
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunStreamSseEvent, WireStreamFn } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { PRE_LOOP_ABORT_MESSAGE, PreLoopAbortError, raceWithDetachedAbort } from '../src/pre-loop-abort.js';

const jsonHeaders = { 'Content-Type': 'application/json' };

function parseSseEvents(raw: string): RunStreamSseEvent[] {
  const events: RunStreamSseEvent[] = [];
  for (const frame of raw.split(/\r?\n\r?\n/)) {
    const dataLine = frame
      .split(/\r?\n/)
      .find((line) => line.startsWith('data: '));
    if (!dataLine) continue;
    events.push(JSON.parse(dataLine.slice(6)) as RunStreamSseEvent);
  }
  return events;
}

describe('raceWithDetachedAbort helper', () => {
  it('resolves normally and removes abort listener on settle', async () => {
    const ac = new AbortController();
    let addCalls = 0;
    let removeCalls = 0;
    const origAdd = ac.signal.addEventListener.bind(ac.signal);
    const origRemove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
      addCalls += 1;
      return origAdd(...args);
    }) as typeof origAdd;
    ac.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
      removeCalls += 1;
      return origRemove(...args);
    }) as typeof origRemove;

    const value = await raceWithDetachedAbort(Promise.resolve('ready'), ac.signal);
    expect(value).toBe('ready');
    expect(addCalls).toBe(1);
    expect(removeCalls).toBe(1);
  });

  it('rejects immediately on abort without cancelling underlying promise and absorbs late rejections', async () => {
    const ac = new AbortController();
    let rejectUnderlying!: (err: Error) => void;
    const underlying = new Promise<string>((_res, rej) => {
      rejectUnderlying = rej;
    });

    const race = raceWithDetachedAbort(underlying, ac.signal);
    ac.abort();
    await expect(race).rejects.toBeInstanceOf(PreLoopAbortError);

    // Triggering a late rejection on the detached promise must not cause an unhandledRejection.
    rejectUnderlying(new Error('late upstream failure'));
    await new Promise((r) => setTimeout(r, 15));
  });

  it('throws immediately when signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(raceWithDetachedAbort(Promise.reject(new Error('late')), ac.signal)).rejects.toBeInstanceOf(PreLoopAbortError);
  });
});

describe('@osmat/server POST /v1/runs/stream pre-loop abort', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function makeDelayedModelsFetch(delayMs: number, modelId = 'claude-opus-4.6') {
    let calls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/models')) {
        calls += 1;
        await new Promise((r) => setTimeout(r, delayMs));
        return new Response(
          JSON.stringify({ data: [{ id: modelId, owned_by: 'anthropic' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };
    return { fetchImpl, getCalls: () => calls };
  }

  const instantStreamTurn: WireStreamFn = async (req) => ({
    ok: true,
    protocolUsed: req.model.preferredWireApi,
    stopReason: 'end_turn',
    thinking: '',
    text: `answered with ${req.model.id}`,
    toolCalls: [],
    ttftMs: 1,
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });

  it('closes stream promptly on abort during an 800ms /v1/models probe, skips run_start/prompt_compiled, and releases lease', async () => {
    const dataDir = await makeDir('osmat-preabort-data-');
    const workspaceDir = await makeDir('osmat-preabort-ws-');
    const { fetchImpl } = makeDelayedModelsFetch(800);
    let wireTurns = 0;
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      magpieUrl: 'http://127.0.0.1:39991',
      fetchImpl,
      streamTurnOverride: async (req) => {
        wireTurns += 1;
        return instantStreamTurn(req);
      },
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const streamRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        sessionId: 'sess-preabort-1',
        prompt: 'Inspect repository status',
        modelId: 'claude-opus-4.6',
        collabMode: 'exclusive',
      }),
    });
    expect(streamRes.status).toBe(200);
    const runId = streamRes.headers.get('x-osmat-run-id');
    expect(runId).toBeTruthy();

    const abortStart = Date.now();
    const abortRes = await fetch(`${url}/v1/runs/${encodeURIComponent(runId!)}/abort`, { method: 'POST' });
    expect(abortRes.status).toBe(200);

    const sseBody = await streamRes.text();
    const abortElapsedMs = Date.now() - abortStart;
    expect(abortElapsedMs).toBeLessThan(400);

    const events = parseSseEvents(sseBody);
    expect(events.some((ev) => ev.type === 'run_start')).toBe(false);
    expect(events.some((ev) => ev.type === 'prompt_compiled')).toBe(false);
    const runErrors = events.filter((ev) => ev.type === 'run_error');
    expect(runErrors).toHaveLength(1);
    expect(runErrors[0]).toMatchObject({
      type: 'run_error',
      sessionId: 'sess-preabort-1',
      turn: 0,
      message: PRE_LOOP_ABORT_MESSAGE,
      aborted: true,
    });
    expect(wireTurns).toBe(0);
    expect(srv.productStore.getActiveRun(runId!)).toBeUndefined();
    expect(srv.productStore.getActiveRun('sess-preabort-1')).toBeUndefined();
    expect(srv.productStore.getSession('sess-preabort-1')?.entries ?? []).toHaveLength(0);

    // Collaboration lease must already be released so a second exclusive run starts immediately.
    const followRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        sessionId: 'sess-preabort-follow',
        prompt: '/compact',
        modelId: 'claude-opus-4.6',
        collabMode: 'exclusive',
      }),
    });
    expect(followRes.status).toBe(200);
    const followEvents = parseSseEvents(await followRes.text());
    expect(followEvents.some((ev) => ev.type === 'run_error')).toBe(false);
    expect(followEvents.some((ev) => ev.type === 'run_done')).toBe(true);
  });

  it('keeps shared in-flight /v1/models discovery alive for Run B when Run A aborts early', async () => {
    const dataDir = await makeDir('osmat-shared-probe-data-');
    const workspaceDir = await makeDir('osmat-shared-probe-ws-');
    let upstreamCalls = 0;
    const upstream: Server = createServer((req, res) => {
      if (req.url === '/v1/models') {
        upstreamCalls += 1;
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4.5', owned_by: 'anthropic' }] }));
        }, 250);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    try {
      const srv = createOsmatServer({
        port: 0,
        dataDir,
        workspaceDir,
        skipAdbProbe: true,
        autoStartRunner: false,
        magpieUrl: `http://127.0.0.1:${upstreamPort}`,
        streamTurnOverride: instantStreamTurn,
      });
      activeServers.push(srv);
      const { url } = await srv.start(0, '127.0.0.1');
      srv.productStore.updateSettings({ defaultModelId: '' });

      const [resA, resB] = await Promise.all([
        fetch(`${url}/v1/runs/stream`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ sessionId: 'sess-shared-a', prompt: 'Hello A', collabMode: 'readonly' }),
        }),
        fetch(`${url}/v1/runs/stream`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ sessionId: 'sess-shared-b', prompt: 'Hello B', collabMode: 'readonly' }),
        }),
      ]);

      const runIdA = resA.headers.get('x-osmat-run-id')!;
      expect(runIdA).toBeTruthy();

      const abortRes = await fetch(`${url}/v1/runs/${encodeURIComponent(runIdA)}/abort`, { method: 'POST' });
      expect(abortRes.status).toBe(200);

      const [bodyA, bodyB] = await Promise.all([resA.text(), resB.text()]);
      const eventsA = parseSseEvents(bodyA);
      const eventsB = parseSseEvents(bodyB);

      expect(eventsA.filter((ev) => ev.type === 'run_error')).toHaveLength(1);
      expect(eventsA.find((ev) => ev.type === 'run_error')).toMatchObject({ aborted: true, turn: 0 });
      expect(eventsA.some((ev) => ev.type === 'run_start')).toBe(false);

      expect(eventsB.some((ev) => ev.type === 'run_start' && ev.modelId === 'claude-sonnet-4.5')).toBe(true);
      expect(eventsB.some((ev) => ev.type === 'run_done' && ev.resolvedModel === 'claude-sonnet-4.5')).toBe(true);
      expect(upstreamCalls).toBe(1);
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('aborts promptly during omo-dag secondary model discovery wait', async () => {
    const dataDir = await makeDir('osmat-omodag-abort-data-');
    const workspaceDir = await makeDir('osmat-omodag-abort-ws-');
    let modelFetchCount = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/models')) {
        modelFetchCount += 1;
        await new Promise((r) => setTimeout(r, 700));
        return new Response(
          JSON.stringify({ data: [{ id: 'claude-opus-4.6', owned_by: 'anthropic' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      magpieUrl: 'http://127.0.0.1:39993',
      fetchImpl,
      streamTurnOverride: instantStreamTurn,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const streamRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        sessionId: 'sess-omodag-abort',
        prompt: 'Plan multi-module refactor',
        modelId: 'claude-opus-4.6',
        harnessMode: 'omo-dag',
      }),
    });
    const runId = streamRes.headers.get('x-osmat-run-id')!;
    const abortStart = Date.now();
    await fetch(`${url}/v1/runs/${encodeURIComponent(runId)}/abort`, { method: 'POST' });
    const events = parseSseEvents(await streamRes.text());

    expect(Date.now() - abortStart).toBeLessThan(400);
    expect(modelFetchCount).toBe(1);
    expect(events.some((ev) => ev.type === 'run_start')).toBe(false);
    expect(events.find((ev) => ev.type === 'run_error')).toMatchObject({ turn: 0, aborted: true });
    expect(srv.productStore.getActiveRun(runId)).toBeUndefined();
  });
});
