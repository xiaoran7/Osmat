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

    // Mutate memory mid-epoch: read-only preview with override (!invalidate) keeps pinned epoch memory,
    // while invalidate: true shows live memory without mutating liveCache.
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

    const prevInvalidatedLive = (await (await fetch(`${url}/v1/prompt/compile`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId, modelId: 'anthropic/claude-opus-4-6', strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign', tiered: true, invalidate: true,
      }),
    })).json()) as CompiledSystemPrompt & { fromCache: boolean };
    expect(prevInvalidatedLive.fromCache).toBe(false);
    expect(prevInvalidatedLive.combinedText).toContain('MID_EPOCH_PREVIEW_MUTATION');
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
    expect(server.productStore.promptCache.has(created.sessionId)).toBe(false);
  });
});
