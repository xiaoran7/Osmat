/**
 * Osmat — Server OMO-DAG Provider Isolation Regression Tests.
 * Verifies that HTTP product runtime discovery fallback and ACP server sessions
 * never leak cross-provider entries from `getDefaultModelCatalog()` into `omo-dag`.
 * Author: Tanner
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WireStreamFn } from '@osmat/protocol';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { OsmatAcpServer, createOsmatServer, type OsmatServerHandle } from '../src/index.js';

describe('@osmat/server — OMO-DAG provider isolation without static catalog leak', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it.each([false, true])('uses the final DAG model for image steers (vision=%s)', async (vision) => {
    const sessionId = 'dag-steer';
    const primary = 'anthropic/claude-opus-4-6';
    const worker = 'anthropic/claude-sonnet-4-6';
    const discovered = (id: string, images: boolean) => ({
      id, owned_by: 'anthropic',
      architecture: { input_modalities: images ? ['text', 'image'] : ['text'], output_modalities: ['text'] },
    });
    const headers = { 'Content-Type': 'application/json' };
    let url = '';
    const steer = (steerId: string) => fetch(url + '/v1/runs/dag-image/steer', {
      method: 'POST', headers,
      body: JSON.stringify({
        message: 'inspect ' + steerId, steerId,
        images: [{ mediaType: 'image/jpeg', dataBase64: '/9j/4AAQSkZJRg==', name: 'steer.jpg' }],
      }),
    }).then((res) => res.status);
    let duringPrelude: Promise<number> | undefined;
    let duringTurn: number | undefined;
    const activeModels: string[] = [];
    let receivedImage = false;
    const hub = createOsmatServer({
      dataDir: await makeDir('osmat-dag-steer-'), skipAdbProbe: true,
      fetchImpl: async (input) => String(input).endsWith('/v1/models')
        ? Response.json({ data: [discovered(primary, !vision), discovered(worker, vision)] })
        : new Response('{}', { status: 404 }),
      streamTurnOverride: async (req) => {
        if (req.sessionId !== sessionId) {
          duringPrelude ??= steer('early');
          await duringPrelude;
        } else {
          activeModels.push(req.model.id);
          if (duringTurn === undefined) duringTurn = await steer('main');
          receivedImage ||= req.messages.some((m) => m.role === 'user' && m.content === 'inspect main' && !!m.images?.length);
        }
        return {
          ok: true, text: 'done', thinking: '', toolCalls: [], stopReason: 'end_turn',
          protocolUsed: req.model.preferredWireApi, resolvedModel: req.model.id, resolvedProvider: req.model.provider, ttftMs: 1,
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    servers.push(hub);
    hub.productStore.updateSettings({ upstreamBaseUrl: 'https://openrouter.example.com/v1' });
    url = (await hub.start(0, '127.0.0.1')).url;
    const res = await fetch(url + '/v1/runs/stream', {
      method: 'POST', headers, body: JSON.stringify({
        sessionId, runId: 'dag-image', modelId: primary, harnessMode: 'omo-dag', disableApprovals: true,
        prompt: 'Refactor multi-module architecture and verify',
      }),
    });
    const events = await res.text();
    expect(events).toContain('"type":"run_done"');
    expect(activeModels[0]).toBe(worker);
    expect({ early: await duringPrelude, main: duringTurn, receivedImage }).toEqual({
      early: 409, main: vision ? 200 : 409, receivedImage: vision,
    });
    expect(events.includes('"type":"steer_applied"')).toBe(vision);
  });

  it('falls back to [model] in HTTP /v1/runs/stream when /v1/models discovery fails in omo-dag mode', async () => {
    const dataDir = await makeDir('osmat-dag-http-data-');
    const workspaceDir = await makeDir('osmat-dag-http-ws-');
    const seenModels: string[] = [];

    const failingDiscoveryFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/models')) {
        return new Response(JSON.stringify({ error: 'discovery unavailable' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const streamTurn: WireStreamFn = async (req) => {
      seenModels.push(req.model.id);
      return {
        ok: true,
        protocolUsed: req.model.preferredWireApi,
        stopReason: 'end_turn',
        thinking: '',
        text: req.sessionId.includes('-sub-') ? 'Discovery ok.' : 'Done.',
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 8, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const hub = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: failingDiscoveryFetch,
      streamTurnOverride: streamTurn,
    });
    servers.push(hub);
    const { url } = await hub.start(0, '127.0.0.1');

    const diyRes = await fetch(`${url}/v1/diy/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apply: true,
        rawJsonc: JSON.stringify({
          liveApiEndpoint: 'https://api.openai.com/v1',
          liveApiKey: 'sk-test-openai',
          defaultHarnessMode: 'omo-dag',
        }),
      }),
    });
    expect(diyRes.status).toBe(200);

    const streamRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess_dag_http_fallback',
        modelId: 'openai/gpt-5.4-pro',
        harnessMode: 'omo-dag',
        disableApprovals: true,
        prompt: 'Refactor multi-module architecture and verify',
      }),
    });
    expect(streamRes.status).toBe(200);
    const body = await streamRes.text();
    expect(body).toContain('"type":"run_done"');
    expect(seenModels.length).toBeGreaterThanOrEqual(3);
    expect(seenModels.every((id) => id === 'openai/gpt-5.4-pro')).toBe(true);
    expect(seenModels).not.toContain('local/qwen3-8b-termux');
    expect(seenModels).not.toContain('anthropic/claude-sonnet-4-6');
  });

  it('supplies only the active model to omo-dag in OsmatAcpServer without leaking builtin catalog models', async () => {
    const workspaceDir = await makeDir('osmat-dag-acp-ws-');
    const seenModels: string[] = [];

    const streamTurn: WireStreamFn = async (req) => {
      seenModels.push(req.model.id);
      return {
        ok: true,
        protocolUsed: req.model.preferredWireApi,
        stopReason: 'end_turn',
        thinking: '',
        text: req.sessionId.includes('-sub-') ? 'Discovery ok.' : 'ACP done.',
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 8, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const acp = new OsmatAcpServer(
      {
        ...DEFAULT_DIY_PROFILE,
        liveApiEndpoint: 'https://api.openai.com/v1',
        liveApiKey: 'sk-test-openai',
        defaultHarnessMode: 'omo-dag',
      },
      { workspaceDir, streamTurn },
    );

    const sendRpc = async (id: number, method: string, params?: Record<string, unknown>) => {
      const lines = await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    };

    const [newRes] = await sendRpc(1, 'session/new', {
      cwd: workspaceDir,
      modelId: 'openai/gpt-5.4-pro',
      harnessMode: 'omo-dag',
    });
    const sessionId = (newRes?.result as { sessionId?: string } | undefined)?.sessionId;
    expect(typeof sessionId).toBe('string');

    const promptLines = await sendRpc(2, 'session/prompt', {
      sessionId,
      modelId: 'openai/gpt-5.4-pro',
      harnessMode: 'omo-dag',
      prompt: 'Refactor multi-module architecture and verify',
    });
    const finalRpc = promptLines.find((msg) => msg.id === 2);
    expect((finalRpc?.result as { stopReason?: string } | undefined)?.stopReason).toBe('end_turn');
    expect(seenModels.length).toBeGreaterThanOrEqual(3);
    expect(seenModels.every((id) => id === 'openai/gpt-5.4-pro')).toBe(true);
    expect(seenModels).not.toContain('local/qwen3-8b-termux');
    expect(seenModels).not.toContain('anthropic/claude-sonnet-4-6');
  });
});
