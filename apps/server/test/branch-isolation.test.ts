import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CompiledSystemPrompt, PersistentChatSession, WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function parseSseData(body: string): Array<Record<string, unknown>> {
  return body
    .split('\n\n')
    .map((block) => block.split('\n').find((line) => line.startsWith('data:')))
    .filter((line): line is string => Boolean(line))
    .map((line) => JSON.parse(line.slice(5).trim()) as Record<string, unknown>);
}

function okTurn(req: WireTurnRequest, text: string, toolCalls: WireTurnResult['toolCalls'] = []): WireTurnResult {
  return {
    ok: true,
    protocolUsed: 'anthropic-messages',
    resolvedModel: req.model.id,
    resolvedProvider: req.model.provider,
    ttftMs: 2,
    thinking: '',
    text,
    toolCalls,
    usage: { inputTokens: 120, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

describe('Server branch isolation (prompt cache, memory, todos & legacy SQLite fallback)', () => {
  const tempDirs: string[] = [];
  let server: OsmatServerHandle | null = null;

  afterEach(async () => {
    if (server) {
      await server.shutdown();
      server = null;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('rejects a lost workspace before compiling, executing, or continuing a scheduled session', async () => {
    const root = mkdtempSync(join(tmpdir(), 'osmat-bound-'));
    tempDirs.push(root);
    const dataDir = join(root, 'data');
    const workspaceDir = join(root, 'default');
    const other = join(root, 'other');
    mkdirSync(workspaceDir);
    mkdirSync(other);
    let calls = 0;
    const boot = async () => {
      server = createOsmatServer({ dataDir, workspaceDir, skipAdbProbe: true, streamTurnOverride: async (req) => {
        calls++;
        return okTurn(req, 'unexpected');
      } });
      return server.start(0);
    };
    let { url } = await boot();
    const post = (path: string, body: unknown) => fetch(url + path, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) });
    expect((await post('/v1/workspaces/select', { path: other })).ok).toBe(true);
    const { sessionId } = server!.productStore.createSession({ title: 'bound', workspacePath: other });
    const { task } = await (await post('/v1/schedules', { target: 'session', sessionId, prompt: 'read', kind: 'every', schedule: '1h' })).json();
    expect((await post('/v1/prompt/compile', { sessionId })).ok).toBe(true);
    renameSync(other, other + '-moved');
    for (const path of ['/v1/prompt/compile', '/v1/terminal/exec', '/v1/runs/stream']) {
      expect((await post(path, { sessionId, prompt: 'read', command: 'echo marker' })).status).toBe(403);
    }
    await server!.shutdown();
    ({ url } = await boot());
    const route = '/v1/schedules/' + task.id;
    expect((await post(route + '/run', {})).status).toBe(202);
    await vi.waitFor(async () => {
      const { runs } = await (await fetch(url + route + '/runs')).json();
      expect(runs[0]).toMatchObject({ status: 'failed', error: expect.stringMatching(/403.*工作区/) });
    });
    expect(server!.productStore.getSession(sessionId)?.entries).toEqual([]);
    expect(calls).toBe(0);
  });

  it('rejects a missing branch parent before updating or creating a session', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-parent-'));
    tempDirs.push(dataDir);
    server = createOsmatServer({ dataDir, workspaceDir: dataDir, skipAdbProbe: true });
    const { url } = await server.start(0);
    const original = server.productStore.createSession({ title: 'before', modelId: 'model-a' });
    for (const sessionId of [original.sessionId, 'absent']) {
      const res = await fetch(url + '/v1/runs/stream', {
        method: 'POST', headers: JSON_HEADERS,
        body: JSON.stringify({ sessionId, prompt: 'retry', branchParentId: 'gone', modelId: 'model-b' }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_active_leaf_id' });
      expect(server.productStore.getActiveRun(sessionId)).toBeFalsy();
    }
    expect(server.productStore.getSession('absent')).toBeFalsy();
    expect(server.productStore.getSession(original.sessionId)).toEqual(original);
  });

  it('prevents cross-branch memory/todo leaks, hits B -> A sibling prompt cache, and preserves legacy SQLite todos', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-branch-iso-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-branch-iso-ws-'));
    tempDirs.push(dataDir, workspaceDir);

    let callSeq = 0;
    const streamTurnOverride = async (req: WireTurnRequest): Promise<WireTurnResult> => {
      callSeq += 1;
      if (callSeq === 1) {
        return okTurn(req, 'Root baseline response.');
      }
      if (callSeq === 2) {
        return okTurn(req, 'Discovering delegate_subagent and saving Branch A tasks/memory.', [
          { id: 'tc-search', name: 'tool_search', input: { query: 'delegate_subagent' } },
          {
            id: 'tc-todo',
            name: 'todo_write',
            input: {
              todos: [
                { id: 't-branch-a-1', title: 'Branch A task 1', status: 'in_progress' },
                { id: 't-branch-a-2', title: 'Branch A task 2', status: 'pending' },
              ],
            },
          },
          { id: 'tc-mem', name: 'memory_manage', input: { action: 'add', target: 'MEMORY.md', content: 'MEMORY_V2_BRANCH_A' } },
        ]);
      }
      if (callSeq === 3) {
        return okTurn(req, 'Branch A long summary output. '.repeat(35));
      }
      if (callSeq === 4) {
        return okTurn(req, 'Branch B independent reply.');
      }
      return okTurn(req, 'Branch A resumed reply.');
    };

    server = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true, streamTurnOverride });
    server.productStore.memoryStore.mutate({ action: 'add', target: 'MEMORY.md', content: 'MEMORY_V1_ROOT' });
    const { url } = await server.start(0, '127.0.0.1');

    const sessionId = 'sess_branch_probe';
    // 1. Root turn
    const r1 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId,
        modelId: 'anthropic/claude-opus-4-6',
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        tieredTools: true,
        disableApprovals: true,
        prompt: 'Root turn',
      }),
    });
    expect(r1.status).toBe(200);
    parseSseData(await r1.text());
    const afterRoot = server.productStore.getSession(sessionId)!;
    const rootLeafId = afterRoot.activeLeafId!;
    expect(rootLeafId).toBeTruthy();

    // 2. Branch A runs from rootLeafId (tool_search + todo_write + memory_manage) and compacts
    const r2 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId,
        activeLeafId: rootLeafId,
        modelId: 'anthropic/claude-opus-4-6',
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        tieredTools: true,
        disableApprovals: true,
        prompt: 'Branch A work',
      }),
    });
    expect(r2.status).toBe(200);
    parseSseData(await r2.text());

    const sessionReads = vi.spyOn(server.productStore, 'getSession');
    const rCompact = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId,
        modelId: 'anthropic/claude-opus-4-6',
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        tieredTools: true,
        disableApprovals: true,
        contextPolicy: { keepRecentTurns: 1 },
        prompt: '/compact Branch A focus',
      }),
    });
    expect(rCompact.status).toBe(200);
    parseSseData(await rCompact.text());
    expect(sessionReads.mock.results.some(result => result.type === 'return' && result.value?.entries.length)).toBe(false);
    sessionReads.mockRestore();
    const afterBranchA = server.productStore.getSession(sessionId)!;
    const branchALeafId = afterBranchA.activeLeafId!;
    expect(afterBranchA.todos.map((t) => t.id)).toEqual(['t-branch-a-1', 't-branch-a-2']);

    // 3. Fork Branch B from pre-compaction rootLeafId
    const rB = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId,
        branchParentId: rootLeafId,
        modelId: 'anthropic/claude-opus-4-6',
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        tieredTools: true,
        disableApprovals: true,
        prompt: 'Branch B work',
      }),
    });
    expect(rB.status).toBe(200);
    const evB = parseSseData(await rB.text());
    const compiledB = evB.find((e) => e.type === 'prompt_compiled') as { prompt: CompiledSystemPrompt; fromCache: boolean };
    expect(compiledB.fromCache).toBe(true);
    expect(compiledB.prompt.combinedText).toContain('MEMORY_V1_ROOT');
    expect(compiledB.prompt.combinedText).not.toContain('MEMORY_V2_BRANCH_A');
    expect(compiledB.prompt.activeToolNames).not.toContain('delegate_subagent');

    const afterBranchB = server.productStore.getSession(sessionId)!;
    const branchBLeafId = afterBranchB.activeLeafId!;
    expect(afterBranchB.todos).toEqual([]);
    expect(server.productStore.getSessionPage(sessionId, { offset: 0, limit: 5 })?.session.todos).toEqual([]);

    // Branching a new session from Branch B must not inherit Branch A's todos
    const forkedFromB = server.productStore.branchSession(sessionId, branchBLeafId, 'Fork B')!;
    expect(forkedFromB.todos).toEqual([]);

    // 4. Switch B -> A via PATCH /v1/sessions/:id: restores Branch A todos and hits Branch A prompt cache
    const patchToA = (await (
      await fetch(`${url}/v1/sessions/${sessionId}`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ activeLeafId: branchALeafId }),
      })
    ).json()) as { session: PersistentChatSession };
    expect(patchToA.session.activeLeafId).toBe(branchALeafId);
    expect(patchToA.session.todos.map((t) => t.id)).toEqual(['t-branch-a-1', 't-branch-a-2']);

    const previewA = (await (
      await fetch(`${url}/v1/prompt/compile`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ sessionId, activeLeafId: branchALeafId }),
      })
    ).json()) as CompiledSystemPrompt & { fromCache: boolean };
    expect(previewA.fromCache).toBe(true);
    expect(previewA.combinedText).toContain('MEMORY_V2_BRANCH_A');
    expect(previewA.activeToolNames).toContain('delegate_subagent');

    const previewB = (await (
      await fetch(`${url}/v1/prompt/compile`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ sessionId, activeLeafId: branchBLeafId }),
      })
    ).json()) as CompiledSystemPrompt & { fromCache: boolean };
    expect(previewB.fromCache).toBe(true);
    expect(previewB.combinedText).toContain('MEMORY_V1_ROOT');
    expect(previewB.combinedText).not.toContain('MEMORY_V2_BRANCH_A');

    // Mutate memory mid-epoch: volatile-only tail refresh on Branch A and Branch B MUST NOT drift memory
    server.productStore.memoryStore.mutate({ action: 'add', target: 'MEMORY.md', content: 'MEMORY_V3_MID_EPOCH_DRIFT' });
    const tailRefreshA = (await (
      await fetch(`${url}/v1/prompt/compile`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ sessionId, activeLeafId: branchALeafId, startInstruction: 'volatile-tail-refresh-a' }),
      })
    ).json()) as CompiledSystemPrompt & { fromCache: boolean };
    expect(tailRefreshA.fromCache).toBe(false);
    expect(tailRefreshA.combinedText).toContain('MEMORY_V2_BRANCH_A');
    expect(tailRefreshA.combinedText).not.toContain('MEMORY_V3_MID_EPOCH_DRIFT');

    const tailRefreshB = (await (
      await fetch(`${url}/v1/prompt/compile`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ sessionId, activeLeafId: branchBLeafId, startInstruction: 'volatile-tail-refresh-b' }),
      })
    ).json()) as CompiledSystemPrompt & { fromCache: boolean };
    expect(tailRefreshB.fromCache).toBe(false);
    expect(tailRefreshB.combinedText).toContain('MEMORY_V1_ROOT');
    expect(tailRefreshB.combinedText).not.toContain('MEMORY_V2_BRANCH_A');
    expect(tailRefreshB.combinedText).not.toContain('MEMORY_V3_MID_EPOCH_DRIFT');

    // Switching A -> B -> A via PATCH keeps todos mutually isolated
    const patchBackToB = (await (
      await fetch(`${url}/v1/sessions/${sessionId}`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ activeLeafId: branchBLeafId }),
      })
    ).json()) as { session: PersistentChatSession };
    expect(patchBackToB.session.activeLeafId).toBe(branchBLeafId);
    expect(patchBackToB.session.todos).toEqual([]);

    const patchBackToA = (await (
      await fetch(`${url}/v1/sessions/${sessionId}`, {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ activeLeafId: branchALeafId }),
      })
    ).json()) as { session: PersistentChatSession };
    expect(patchBackToA.session.activeLeafId).toBe(branchALeafId);
    expect(patchBackToA.session.todos.map((t) => t.id)).toEqual(['t-branch-a-1', 't-branch-a-2']);

    const rAResume = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId,
        activeLeafId: branchALeafId,
        modelId: 'anthropic/claude-opus-4-6',
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        tieredTools: true,
        disableApprovals: true,
        prompt: 'Resume Branch A',
      }),
    });
    expect(rAResume.status).toBe(200);
    const evAResume = parseSseData(await rAResume.text());
    const compiledAResume = evAResume.find((e) => e.type === 'prompt_compiled') as { prompt: CompiledSystemPrompt; fromCache: boolean };
    expect(compiledAResume.fromCache).toBe(true);
    expect(compiledAResume.prompt.combinedText).toContain('MEMORY_V2_BRANCH_A');

    // Model change invalidates all branch slots for the session
    server.productStore.updateSession(sessionId, { modelId: 'openai/gpt-5.4' });
    expect(server.productStore.promptCache.has(sessionId)).toBe(false);

    // 5. Legacy SQLite session fallback (zero todo_write entries -> preserves saved todos_json across reload)
    const legacy = server.productStore.createSession({
      sessionId: 'sess_legacy_todos',
      title: 'Legacy SQLite Session',
      todos: [{ id: 'legacy-1', title: 'Pre-upgrade task', status: 'pending' }],
    });
    server.productStore.appendSessionEntriesFast(legacy.sessionId, [
      { id: 'leg-u1', parentId: null, timestamp: '2026-12-01T00:00:00Z', kind: 'user', title: 'User', content: 'old msg', harnessMode: 'pi-sovereign' },
    ]);
    await server.shutdown();
    server = null;

    const reloadedStore = new ProductStore({ dataDir, workspaceRoot: workspaceDir });
    const reloadedLegacy = reloadedStore.getSession('sess_legacy_todos');
    expect(reloadedLegacy?.todos).toEqual([{ id: 'legacy-1', title: 'Pre-upgrade task', status: 'pending' }]);
    await reloadedStore.close();
  });

  it('keeps session.modelId and session.effort intact when POST /v1/runs/stream runs a sibling branch with persistModel: false', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-branch-persist-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-branch-persist-ws-'));
    tempDirs.push(dataDir, workspaceDir);

    const seenModels: string[] = [];
    const streamTurnOverride = async (req: WireTurnRequest): Promise<WireTurnResult> => {
      seenModels.push(req.model.id);
      return okTurn(req, `Reply from ${req.model.id}`);
    };

    server = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true, streamTurnOverride });
    const { url } = await server.start(0, '127.0.0.1');

    const sessionId = 'sess_persist_model_false';
    const r1 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId,
        modelId: 'anthropic/claude-opus-4-6',
        effort: 'high',
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        disableApprovals: true,
        prompt: 'Compare models on this prompt',
      }),
    });
    expect(r1.status).toBe(200);
    await r1.text();

    const afterFirst = server.productStore.getSession(sessionId)!;
    expect(afterFirst.modelId).toBe('anthropic/claude-opus-4-6');
    expect(afterFirst.effort).toBe('high');
    const firstUser = afterFirst.entries.find((e) => e.kind === 'user')!;
    const firstAssistant = afterFirst.entries.find((e) => e.kind === 'assistant')!;
    expect(firstAssistant.modelId).toBe('anthropic/claude-opus-4-6');

    const r2 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId,
        branchParentId: firstUser.parentId ?? null,
        modelId: 'openai/gpt-5.4',
        effort: 'low',
        persistModel: false,
        strengthProfile: 'strong-pi',
        harnessMode: 'pi-sovereign',
        disableApprovals: true,
        prompt: 'Compare models on this prompt',
      }),
    });
    expect(r2.status).toBe(200);
    await r2.text();

    const afterSibling = server.productStore.getSession(sessionId)!;
    expect(seenModels).toEqual(['anthropic/claude-opus-4-6', 'openai/gpt-5.4']);
    // Session default model and effort must remain unchanged
    expect(afterSibling.modelId).toBe('anthropic/claude-opus-4-6');
    expect(afterSibling.effort).toBe('high');
    const siblingUsers = afterSibling.entries.filter((e) => e.kind === 'user' && (e.parentId ?? null) === (firstUser.parentId ?? null));
    const siblingAssistants = afterSibling.entries.filter((e) => e.kind === 'assistant');
    expect(siblingUsers).toHaveLength(2);
    expect(siblingAssistants.map((e) => e.modelId)).toEqual(['anthropic/claude-opus-4-6', 'openai/gpt-5.4']);
  });
});
