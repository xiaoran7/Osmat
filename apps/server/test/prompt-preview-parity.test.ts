/**
 * Real-entrypoint E2E tests for side-effect-free `/v1/prompt/compile` and shared runtime tool-surface resolution.
 * Author: Tanner
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CompiledSystemPrompt, WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function parseSseData(raw: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const frame of raw.split('\n\n')) {
    const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
    if (!dataLine) continue;
    try {
      events.push(JSON.parse(dataLine.slice(6)) as Record<string, unknown>);
    } catch { /* ignore */ }
  }
  return events;
}

describe('Side-effect-free /v1/prompt/compile parity with /v1/runs/stream', () => {
  const tempDirs: string[] = [];
  let server: OsmatServerHandle | null = null;

  afterEach(async () => {
    if (server) {
      await server.shutdown();
      server = null;
    }
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('matches live activeToolNames, configurationHash, and stablePrefixHash and preserves live SessionPromptCache across previews & overrides', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-preview-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-preview-ws-'));
    tempDirs.push(dataDir, workspaceDir);
    writeFileSync(join(workspaceDir, 'AGENTS.md'), '# Preview Parity Rules\nKeep cache stable.\n', 'utf8');

    let turnScript: 'discover' | 'reply' = 'discover';
    let callSeq = 0;
    const streamTurnOverride = async (req: WireTurnRequest): Promise<WireTurnResult> => {
      callSeq += 1;
      const hasToolResult = req.messages.some((m) => m.role === 'tool_result');
      if (turnScript === 'discover' && !hasToolResult) {
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          resolvedModel: req.model.id,
          resolvedProvider: req.model.provider,
          ttftMs: 3,
          thinking: '',
          text: '',
          toolCalls: [
            { id: `tc_grep_${callSeq}`, name: 'tool_search', inputJson: '{}', input: { query: 'grep_search' } },
            { id: `tc_bg_${callSeq}`, name: 'tool_search', inputJson: '{}', input: { query: 'bg_process' } },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 800, outputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 3,
        thinking: '',
        text: 'Completed turn.',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 900, outputTokens: 40, cacheReadTokens: 700, cacheWriteTokens: 0 },
      };
    };

    server = createOsmatServer({
      port: 0, dataDir, workspaceDir, skipAdbProbe: true, streamTurnOverride,
    });
    const { url } = await server.start(0, '127.0.0.1');
    const sessionId = 'sess_preview_parity_live';

    const r1 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign', tieredTools: true, disableApprovals: true,
        prompt: 'Inspect workspace and verify changes.',
      }),
    });
    expect(r1.status).toBe(200);
    parseSseData(await r1.text());

    turnScript = 'reply';
    const r2 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign', tieredTools: true, disableApprovals: true,
        prompt: 'Inspect workspace and verify changes.',
      }),
    });
    const ev2 = parseSseData(await r2.text());
    const liveCompiled2 = ev2.find((e) => e.type === 'prompt_compiled') as
      | { prompt: CompiledSystemPrompt; fromCache: boolean }
      | undefined;
    expect(liveCompiled2).toBeDefined();
    expect(liveCompiled2!.prompt.activeToolNames).toContain('bg_process');
    expect(liveCompiled2!.prompt.activeToolNames).toContain('grep_search');
    // Live SSE prompt_compiled stays lean without registeredTools payload bloat
    expect(liveCompiled2!.prompt.registeredTools).toBeUndefined();

    // Preview 1: matches live session identically, hits live cache read-only, and includes lightweight registeredTools
    const prev1 = (await (await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign', tieredTools: true,
      }),
    })).json()) as CompiledSystemPrompt & { ok: boolean; sessionId: string; fromCache: boolean; prompt: CompiledSystemPrompt };

    expect(prev1.ok).toBe(true);
    expect(prev1.sessionId).toBe(sessionId);
    expect(prev1.fromCache).toBe(true);
    expect([...prev1.activeToolNames].sort()).toEqual([...liveCompiled2!.prompt.activeToolNames].sort());
    expect(prev1.configurationHash).toBe(liveCompiled2!.prompt.configurationHash);
    expect(prev1.stablePrefixHash).toBe(liveCompiled2!.prompt.stablePrefixHash);
    expect(liveCompiled2!.prompt.toolSchemaTokens).toBeGreaterThan(0);
    expect(prev1.toolSchemaTokens).toBe(liveCompiled2!.prompt.toolSchemaTokens);
    expect(prev1.registeredTools?.some((t) => t.name === 'bg_process')).toBe(true);
    expect(server.productStore.promptCache.get(sessionId)?.registeredTools).toBeUndefined();

    // Preview 2: override modelId & harnessMode on active session (must NOT pollute live cache)
    const prevOverride = (await (await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'openai/gpt-5.4', strengthProfile: 'weak-omo',
        harnessMode: 'omo-guarded', tiered: true,
      }),
    })).json()) as CompiledSystemPrompt & { fromCache: boolean };
    expect(prevOverride.fromCache).toBe(false);
    expect(prevOverride.cachePrefixPreserved).toBe(false);
    expect(prevOverride.activeToolNames).toContain('bg_process');
    expect(prevOverride.activeToolNames).toContain('todo_write');
    expect(prevOverride.toolSchemaTokens).toBeGreaterThan(prev1.toolSchemaTokens!);

    // Preview 3: invalidate: true on active live session must NOT evict live SessionPromptCache
    const prevInvalidate = (await (await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign', tiered: true, invalidate: true,
      }),
    })).json()) as CompiledSystemPrompt & { fromCache: boolean };
    expect(prevInvalidate.fromCache).toBe(false);
    expect(prevInvalidate.cachePrefixPreserved).toBe(true);
    expect(prevInvalidate.stablePrefixHash).toBe(liveCompiled2!.prompt.stablePrefixHash);

    // Turn 3: next live /v1/runs/stream turn MUST still hit SessionPromptCache (`fromCache: true`)
    const r3 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign', tieredTools: true, disableApprovals: true,
        prompt: 'Inspect workspace and verify changes.',
      }),
    });
    const ev3 = parseSseData(await r3.text());
    const liveCompiled3 = ev3.find((e) => e.type === 'prompt_compiled') as
      | { prompt: CompiledSystemPrompt; fromCache: boolean }
      | undefined;
    expect(liveCompiled3).toBeDefined();
    expect(liveCompiled3!.fromCache).toBe(true);
    expect(liveCompiled3!.prompt.stablePrefixHash).toBe(liveCompiled2!.prompt.stablePrefixHash);
    expect(liveCompiled3!.prompt.configurationHash).toBe(liveCompiled2!.prompt.configurationHash);

    // Mutate memory mid-epoch: active-session preview keeps pinned epoch memory on both !invalidate
    // and invalidate: true (matching live execution), while explicit unfreezeSnapshots: true previews
    // hypothetical next-epoch live memory without mutating liveCache.
    server.productStore.memoryStore.add('MEMORY.md', 'MID_EPOCH_PREVIEW_MUTATION');
    const prevPinned = (await (await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'openai/gpt-5.4', strengthProfile: 'weak-omo',
        harnessMode: 'omo-guarded', tiered: true,
      }),
    })).json()) as CompiledSystemPrompt & { fromCache: boolean };
    expect(prevPinned.fromCache).toBe(false);
    expect(prevPinned.combinedText).not.toContain('MID_EPOCH_PREVIEW_MUTATION');

    const prevInvalidatedFrozen = (await (await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign', tiered: true, invalidate: true,
      }),
    })).json()) as CompiledSystemPrompt & { fromCache: boolean };
    expect(prevInvalidatedFrozen.fromCache).toBe(false);
    expect(prevInvalidatedFrozen.combinedText).not.toContain('MID_EPOCH_PREVIEW_MUTATION');
    expect(prevInvalidatedFrozen.stablePrefixHash).toBe(liveCompiled2!.prompt.stablePrefixHash);
    expect(server.productStore.promptCache.get(sessionId)?.combinedText).not.toContain('MID_EPOCH_PREVIEW_MUTATION');

    const prevUnfrozenNextEpoch = (await (await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign', tiered: true, unfreezeSnapshots: true,
      }),
    })).json()) as CompiledSystemPrompt & { fromCache: boolean };
    expect(prevUnfrozenNextEpoch.fromCache).toBe(false);
    expect(prevUnfrozenNextEpoch.combinedText).toContain('MID_EPOCH_PREVIEW_MUTATION');
    expect(server.productStore.promptCache.get(sessionId)?.combinedText).not.toContain('MID_EPOCH_PREVIEW_MUTATION');
  });

  it('compiles legacy sessions without activeLeafId and supports explicit activeLeafId cleanly without writing to live promptCache', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-legacy-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-legacy-ws-'));
    tempDirs.push(dataDir, workspaceDir);

    server = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    const { url } = await server.start(0, '127.0.0.1');

    const created = server.productStore.createSession({
      sessionId: 'sess_legacy_no_leaf', title: 'Legacy Session',
      modelId: 'anthropic/claude-opus-4-6', harnessMode: 'pi-sovereign', strengthProfile: 'strong-pi',
    });
    server.productStore.appendSessionEntriesFast(created.sessionId, [
      { id: 'legacy-e1', parentId: null, timestamp: '2026-12-01T00:00:00.000Z', kind: 'user', title: 'User', content: 'Check legacy', harnessMode: 'pi-sovereign' },
      {
        id: 'legacy-b1', parentId: 'legacy-e1', timestamp: '2026-12-01T00:00:01.000Z', kind: 'tool_result',
        title: 'tool_search', toolName: 'tool_search', harnessMode: 'pi-sovereign',
        content: JSON.stringify({ ok: true, activated: [{ name: 'bg_process' }] }),
      },
    ]);

    const prevAtRoot = (await (await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({ sessionId: created.sessionId, activeLeafId: 'legacy-e1' }),
    })).json()) as CompiledSystemPrompt & { ok: boolean; fromCache: boolean };

    expect(prevAtRoot.ok).toBe(true);
    expect(prevAtRoot.fromCache).toBe(false);
    expect(prevAtRoot.activeToolNames).toContain('tool_search');
    expect(prevAtRoot.activeToolNames).not.toContain('bg_process');
    expect(prevAtRoot.deferredToolNames).toContain('bg_process');
    expect(prevAtRoot.toolSchemaTokens).toBeGreaterThan(0);
    expect(server.productStore.promptCache.has(created.sessionId)).toBe(false);
  });

  it('probes live discovery in /v1/prompt/compile, backfills bare builtin live hits without overriding preferredWireApi, falls back to builtin catalog on miss, and honors persisted session.effort in /v1/runs/stream', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-discovery-parity-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-discovery-parity-ws-'));
    tempDirs.push(dataDir, workspaceDir);

    let discoveryCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/models')) {
        discoveryCalls += 1;
        return new Response(
          JSON.stringify({
            data: [
              // Bare OpenAI-compatible entry for a known builtin ID (omits native_endpoints, modalities, efforts, limits)
              { id: 'anthropic/claude-sonnet-4-6', owned_by: 'anthropic' },
              // Custom OpenRouter-style text-only model with explicit architecture
              {
                id: 'custom/text-only-preview',
                owned_by: 'custom',
                context_length: 160_000,
                top_provider: { max_completion_tokens: 16_384 },
                architecture: { input_modalities: ['text'], output_modalities: ['text'] },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404, headers: JSON_HEADERS });
    };

    const capturedTurns: WireTurnRequest[] = [];
    const streamTurnOverride = async (req: WireTurnRequest): Promise<WireTurnResult> => {
      capturedTurns.push(req);
      return {
        ok: true,
        protocolUsed: req.model.preferredWireApi,
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 2,
        thinking: '',
        text: 'ok',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    server = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      skipAdbProbe: true,
      magpieUrl: 'https://openrouter.example.com/v1',
      fetchImpl: mockFetch,
      streamTurnOverride,
    });
    server.productStore.updateSettings({ upstreamBaseUrl: 'https://openrouter.example.com/v1' });
    const { url } = await server.start(0, '127.0.0.1');

    // 1. /v1/prompt/compile probes live discovery when upstream is configured
    const compileRes = await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ modelId: 'custom/text-only-preview', harnessMode: 'pi-sovereign' }),
    });
    expect(compileRes.status).toBe(200);
    expect(discoveryCalls).toBe(1);

    // 2. Bare live hit for builtin ID backfills capabilities while preserving openai-completions preferredWireApi
    const session = server.productStore.createSession({
      sessionId: 'sess_effort_fallback',
      title: 'Effort Fallback',
      modelId: 'anthropic/claude-sonnet-4-6',
      harnessMode: 'pi-sovereign',
      effort: 'high',
    });

    // Omit body.effort -> must fall back to persisted session.effort ('high')
    const stream1 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId: session.sessionId,
        prompt: 'Check effort fallback',
        disableApprovals: true,
      }),
    });
    expect(stream1.status).toBe(200);
    await stream1.text();
    expect(capturedTurns).toHaveLength(1);
    expect(capturedTurns[0]!.model.preferredWireApi).toBe('openai-completions');
    expect(capturedTurns[0]!.model.contextWindow).toBe(200_000);
    expect(capturedTurns[0]!.model.maxOutputTokens).toBe(32_000);
    expect(capturedTurns[0]!.model.modalities.input).toContain('image');
    expect(capturedTurns[0]!.effort).toBe('high');

    // Explicit body.effort persists to session and overrides prior effort
    const stream2 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId: session.sessionId,
        effort: 'low',
        prompt: 'Switch effort to low',
        disableApprovals: true,
      }),
    });
    expect(stream2.status).toBe(200);
    await stream2.text();
    expect(capturedTurns[1]!.effort).toBe('low');
    expect(server.productStore.getSession(session.sessionId)?.effort).toBe('low');

    // 3. Live discovery miss for a builtin ID ('anthropic/claude-opus-4-6' not in mock /v1/models) falls back to builtin capabilities
    // while keeping openai-completions on a standard OpenAI-compatible gateway (no native protocol evidence)
    const stream3 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId: 'sess_builtin_fallback',
        modelId: 'anthropic/claude-opus-4-6',
        effort: 'xhigh',
        prompt: 'Use builtin fallback',
        disableApprovals: true,
      }),
    });
    expect(stream3.status).toBe(200);
    await stream3.text();
    expect(capturedTurns[2]!.model.id).toBe('anthropic/claude-opus-4-6');
    expect(capturedTurns[2]!.model.contextWindow).toBe(1_000_000);
    expect(capturedTurns[2]!.model.preferredWireApi).toBe('openai-completions');
    expect(capturedTurns[2]!.effort).toBe('xhigh');
    // Custom fetchImpl intentionally bypasses the production 15s TTL cache; 1 compile + 3 stream runs probed live discovery
    expect(discoveryCalls).toBe(4);
  });

  it('preserves explicit 128000/8192 gateway limits during backfill and avoids native protocol on OpenAI-compatible discovery failure while honoring Magpie native evidence', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-limits-wire-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-limits-wire-ws-'));
    tempDirs.push(dataDir, workspaceDir);

    let mode: 'explicit-default-limits' | 'discovery-error' | 'magpie-native' = 'explicit-default-limits';
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/models')) {
        if (mode === 'discovery-error') {
          return new Response('upstream unavailable', { status: 500 });
        }
        if (mode === 'magpie-native') {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: 'anthropic/claude-sonnet-4-6',
                  owned_by: 'anthropic',
                  native_endpoints: ['/v1/messages', '/v1/chat/completions'],
                },
              ],
            }),
            { status: 200, headers: JSON_HEADERS },
          );
        }
        return new Response(
          JSON.stringify({
            data: [
              // Gateway explicitly caps context_length=128000 and max_completion_tokens=8192 (equal to local fallback defaults)
              {
                id: 'anthropic/claude-sonnet-4-6',
                owned_by: 'anthropic',
                context_length: 128_000,
                max_completion_tokens: 8_192,
              },
            ],
          }),
          { status: 200, headers: JSON_HEADERS },
        );
      }
      return new Response('{}', { status: 404, headers: JSON_HEADERS });
    };

    const capturedTurns: WireTurnRequest[] = [];
    const streamTurnOverride = async (req: WireTurnRequest): Promise<WireTurnResult> => {
      capturedTurns.push(req);
      return {
        ok: true,
        protocolUsed: req.model.preferredWireApi,
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 2,
        thinking: '',
        text: 'ok',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 80, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    server = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      skipAdbProbe: true,
      magpieUrl: 'https://proxy.example.com/v1',
      fetchImpl: mockFetch,
      streamTurnOverride,
    });
    server.productStore.updateSettings({ upstreamBaseUrl: 'https://proxy.example.com/v1' });
    const { url } = await server.start(0, '127.0.0.1');

    // 1. Explicit 128000/8192 limits from gateway must NOT be upgraded to builtin 200000/32000, while omitted modalities still backfill
    const res1 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId: 'sess_explicit_default_limits',
        modelId: 'anthropic/claude-sonnet-4-6',
        prompt: 'Respect explicit 128000/8192 caps',
        disableApprovals: true,
      }),
    });
    expect(res1.status).toBe(200);
    await res1.text();
    expect(capturedTurns[0]!.model.contextWindow).toBe(128_000);
    expect(capturedTurns[0]!.model.maxOutputTokens).toBe(8_192);
    expect(capturedTurns[0]!.model.modalities.input).toContain('image');
    expect(capturedTurns[0]!.model.preferredWireApi).toBe('openai-completions');

    // 2. Live discovery HTTP 500 on OpenAI-compatible gateway keeps builtin capability metadata but routes via openai-completions
    mode = 'discovery-error';
    const res2 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId: 'sess_discovery_error_fallback',
        modelId: 'anthropic/claude-opus-4-6',
        prompt: 'Handle discovery failure safely',
        disableApprovals: true,
      }),
    });
    expect(res2.status).toBe(200);
    await res2.text();
    expect(capturedTurns[1]!.model.contextWindow).toBe(1_000_000);
    expect(capturedTurns[1]!.model.preferredWireApi).toBe('openai-completions');

    // 3. Live discovery miss on a gateway with native_endpoints evidence preserves anthropic-messages on builtin fallback
    mode = 'magpie-native';
    const res3 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId: 'sess_magpie_native_fallback',
        modelId: 'anthropic/claude-opus-4-6',
        prompt: 'Preserve native protocol when gateway proves support',
        disableApprovals: true,
      }),
    });
    expect(res3.status).toBe(200);
    await res3.text();
    expect(capturedTurns[2]!.model.contextWindow).toBe(1_000_000);
    expect(capturedTurns[2]!.model.preferredWireApi).toBe('anthropic-messages');
  });

  it('respects explicit reasoning:false and empty effort arrays during backfill and omits reasoning_effort from actual /v1/chat/completions wire bodies', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-reasoning-presence-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-reasoning-presence-ws-'));
    tempDirs.push(dataDir, workspaceDir);

    let mode: 'explicit-disabled' | 'reasoning-false-only' | 'empty-efforts-only' | 'bare-omitted' = 'explicit-disabled';
    const capturedBodies: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/models')) {
        const entry =
          mode === 'explicit-disabled'
            ? { id: 'anthropic/claude-sonnet-4-6', owned_by: 'anthropic', reasoning: false, supportedEfforts: [] }
            : mode === 'reasoning-false-only'
              ? { id: 'anthropic/claude-sonnet-4-6', owned_by: 'anthropic', reasoning: false }
              : mode === 'empty-efforts-only'
                ? { id: 'anthropic/claude-sonnet-4-6', owned_by: 'anthropic', supported_reasoning_levels: [] }
                : { id: 'anthropic/claude-sonnet-4-6', owned_by: 'anthropic' };
        return new Response(JSON.stringify({ data: [entry] }), { status: 200, headers: JSON_HEADERS });
      }
      if (url.endsWith('/v1/chat/completions')) {
        capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 4 } })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response('{}', { status: 404, headers: JSON_HEADERS });
    };

    server = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      skipAdbProbe: true,
      magpieUrl: 'https://proxy.example.com/v1',
      fetchImpl: mockFetch,
    });
    server.productStore.updateSettings({ upstreamBaseUrl: 'https://proxy.example.com/v1' });
    const { url } = await server.start(0, '127.0.0.1');

    const runStream = async (sessionId: string, extra?: Record<string, unknown>): Promise<void> => {
      const res = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          sessionId,
          modelId: 'anthropic/claude-sonnet-4-6',
          prompt: 'Verify reasoning_effort wire body handling.',
          disableApprovals: true,
          ...extra,
        }),
      });
      expect(res.status).toBe(200);
      await res.text();
    };

    // 1. Explicit reasoning: false + supportedEfforts: [] -> must NOT backfill or send reasoning_effort
    mode = 'explicit-disabled';
    await runStream('sess_reasoning_disabled', { effort: 'high' });
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]!.reasoning_effort).toBeUndefined();

    // 2. Explicit reasoning: false (omitting efforts) -> must NOT backfill efforts or send reasoning_effort
    mode = 'reasoning-false-only';
    await runStream('sess_reasoning_false_only', { effort: 'high' });
    expect(capturedBodies).toHaveLength(2);
    expect(capturedBodies[1]!.reasoning_effort).toBeUndefined();

    // 3. Explicit supported_reasoning_levels: [] (omitting reasoning) -> must NOT backfill efforts or send reasoning_effort
    mode = 'empty-efforts-only';
    await runStream('sess_empty_efforts_only', { effort: 'high' });
    expect(capturedBodies).toHaveLength(3);
    expect(capturedBodies[2]!.reasoning_effort).toBeUndefined();

    // 4. Bare gateway entry (omits both reasoning & efforts) -> backfills builtin capabilities and sends reasoning_effort
    mode = 'bare-omitted';
    await runStream('sess_bare_omitted', { effort: 'high' });
    expect(capturedBodies).toHaveLength(4);
    expect(capturedBodies[3]!.reasoning_effort).toBe('high');
  });

  it('keeps /v1/prompt/compile aligned with live 7-tool pi-sovereign baseline after a 0-tool omo-guarded turn', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-mixed-preview-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-mixed-preview-ws-'));
    tempDirs.push(dataDir, workspaceDir);

    const observedWireCounts: number[] = [];
    const streamTurnOverride = async (req: WireTurnRequest): Promise<WireTurnResult> => {
      observedWireCounts.push(req.tools.length);
      return {
        ok: true,
        protocolUsed: req.model.preferredWireApi,
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 2,
        thinking: '',
        text: 'Done.',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 500, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    server = createOsmatServer({
      port: 0, dataDir, workspaceDir, skipAdbProbe: true, streamTurnOverride,
    });
    const { url } = await server.start(0, '127.0.0.1');
    const sessionId = 'sess_mixed_strategy_compile_parity';

    // Turn 1: 0-tool omo-guarded run (non-tiered)
    const r1 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'openai/gpt-5.4', strengthProfile: 'weak-omo',
        harnessMode: 'omo-guarded', tieredTools: false, disableApprovals: true,
        prompt: 'Summarize workspace status.',
      }),
    });
    expect(r1.status).toBe(200);
    await r1.text();
    expect(observedWireCounts[0]).toBeGreaterThan(7);

    // Baseline cold-start preview (no session history)
    const coldPreview = (await (await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign', tieredTools: true,
      }),
    })).json()) as CompiledSystemPrompt & { ok: boolean; deferredToolNames: string[] };

    // Preview in pi-sovereign after 0-tool omo-guarded turn: must match cold-start 7-tool baseline identically
    const preview = (await (await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign', tieredTools: true,
      }),
    })).json()) as CompiledSystemPrompt & { ok: boolean; deferredToolNames: string[] };

    expect(preview.ok).toBe(true);
    expect(preview.activeToolNames).toHaveLength(7);
    expect(preview.activeToolNames).toEqual(coldPreview.activeToolNames);
    expect(preview.activeToolNames).toContain('tool_search');
    expect(preview.activeToolNames).not.toContain('grep_search');
    expect(preview.deferredToolNames).toEqual(coldPreview.deferredToolNames);
    expect(preview.deferredToolNames).toContain('grep_search');

    // Turn 2: live pi-sovereign run matches preview identically
    const r2 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign', tieredTools: true, disableApprovals: true,
        prompt: 'Inspect workspace and verify changes.',
      }),
    });
    expect(r2.status).toBe(200);
    const ev2 = parseSseData(await r2.text());
    const liveCompiled = ev2.find((e) => e.type === 'prompt_compiled') as
      | { prompt: CompiledSystemPrompt }
      | undefined;
    expect(observedWireCounts[1]).toBe(7);
    expect(liveCompiled?.prompt.activeToolNames).toEqual(preview.activeToolNames);
  });

  it('forwards permissionPolicy="plan" in /v1/prompt/compile to match Plan Mode /v1/runs/stream cache, hash, and read-only tool surface', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-plan-preview-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-plan-preview-ws-'));
    tempDirs.push(dataDir, workspaceDir);

    const streamTurnOverride = async (req: WireTurnRequest): Promise<WireTurnResult> => ({
      ok: true,
      protocolUsed: 'anthropic-messages',
      resolvedModel: req.model.id,
      resolvedProvider: req.model.provider,
      ttftMs: 2,
      thinking: '',
      text: 'Plan ready.',
      toolCalls: [],
      stopReason: 'end_turn',
      usage: { inputTokens: 600, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });

    server = createOsmatServer({
      port: 0, dataDir, workspaceDir, skipAdbProbe: true, streamTurnOverride,
    });
    const { url } = await server.start(0, '127.0.0.1');
    const sessionId = 'sess_plan_preview_parity';

    const runRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign', permissionPolicy: 'plan', tieredTools: true, disableApprovals: true,
        prompt: 'Inspect workspace and draft a plan.',
      }),
    });
    expect(runRes.status).toBe(200);
    const liveCompiled = parseSseData(await runRes.text()).find((e) => e.type === 'prompt_compiled') as
      | { prompt: CompiledSystemPrompt; fromCache: boolean }
      | undefined;
    expect(liveCompiled).toBeDefined();
    expect(liveCompiled!.prompt.combinedText).toContain('<plan_mode_readonly>');

    const planPreview = (await (await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign', permissionPolicy: 'plan', tieredTools: true,
      }),
    })).json()) as CompiledSystemPrompt & { ok: boolean; fromCache: boolean };

    expect(planPreview.ok).toBe(true);
    expect(planPreview.fromCache).toBe(true);
    expect(planPreview.configurationHash).toBe(liveCompiled!.prompt.configurationHash);
    expect(planPreview.stablePrefixHash).toBe(liveCompiled!.prompt.stablePrefixHash);
    expect(planPreview.toolSchemaTokens).toBe(liveCompiled!.prompt.toolSchemaTokens);
    expect(planPreview.combinedText).toContain('<plan_mode_readonly>');
    expect([...planPreview.activeToolNames].sort()).toEqual([...liveCompiled!.prompt.activeToolNames].sort());
    expect(planPreview.activeToolNames).toContain('read_file');
    expect(planPreview.activeToolNames).toContain('todo_write');
    for (const mutating of ['write_file', 'edit_file', 'exec_shell', 'patch_file']) {
      expect(planPreview.activeToolNames).not.toContain(mutating);
    }

    // Omitting permissionPolicy inherits the session's persisted Plan policy and hits the live Plan cache
    const inheritedPlanPreview = (await (await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign', tieredTools: true,
      }),
    })).json()) as CompiledSystemPrompt & { ok: boolean; fromCache: boolean };
    expect(inheritedPlanPreview.ok).toBe(true);
    expect(inheritedPlanPreview.fromCache).toBe(true);
    expect(inheritedPlanPreview.configurationHash).toBe(liveCompiled!.prompt.configurationHash);

    // Explicit full-mode preview overrides session policy without polluting the live Plan cache
    const fullPreview = (await (await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign', permissionPolicy: 'full', tieredTools: true,
      }),
    })).json()) as CompiledSystemPrompt & { ok: boolean; fromCache: boolean };

    expect(fullPreview.ok).toBe(true);
    expect(fullPreview.fromCache).toBe(false);
    expect(fullPreview.combinedText).not.toContain('<plan_mode_readonly>');
    expect(fullPreview.activeToolNames).toContain('write_file');
    expect(fullPreview.activeToolNames).toContain('edit_file');
    expect(fullPreview.activeToolNames).toContain('exec_shell');
    expect(fullPreview.toolSchemaTokens!).toBeGreaterThan(planPreview.toolSchemaTokens!);

    const planPreviewAgain = (await (await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign', permissionPolicy: 'plan', tieredTools: true,
      }),
    })).json()) as CompiledSystemPrompt & { ok: boolean; fromCache: boolean };
    expect(planPreviewAgain.fromCache).toBe(true);
    expect(planPreviewAgain.configurationHash).toBe(liveCompiled!.prompt.configurationHash);
  });
});
