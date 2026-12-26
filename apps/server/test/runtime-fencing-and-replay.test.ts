/**
 * Regressions for runtime callback epoch/authority fencing and SSE replay buffer eviction.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunStreamSseEvent, TodoChecklistItem, WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductRunRegistry } from '../src/product-run-registry.js';
import { ProductStore } from '../src/product-store.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('Runtime callback fencing and replay buffer eviction', () => {
  const tempDirs: string[] = [];
  const activeServers: OsmatServerHandle[] = [];
  const openStores: ProductStore[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (activeServers.length > 0) {
      await activeServers.pop()!.shutdown();
    }
    while (openStores.length > 0) {
      openStores.pop()!.close();
    }
    while (tempDirs.length > 0) {
      try {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
      } catch { /* ignore */ }
    }
  });

  it('rejects stale-epoch updateSessionTodosFast and allowToolInSession without mutating state or disk', async () => {
    const dataDir = makeTempDir('osmat-fence-store-data-');
    const workspaceRoot = makeTempDir('osmat-fence-store-ws-');

    const store = new ProductStore({ dataDir, workspaceRoot });
    openStores.push(store);
    const created = store.createSession({ sessionId: 'sess_epoch', title: 'Epoch Fence' });
    const initialEpoch = store.getSessionEpoch(created.sessionId);
    expect(initialEpoch).toBe(0);

    const activeTodos: TodoChecklistItem[] = [{ id: 't1', title: 'Initial task', status: 'in_progress' }];
    store.updateSessionTodosFast(created.sessionId, activeTodos, initialEpoch);
    expect(store.allowToolInSession(created.sessionId, 'read_file', initialEpoch)).toEqual(['read_file']);
    await store.flush();

    const nextEpoch = store.bumpSessionEpoch(created.sessionId);
    expect(nextEpoch).toBe(1);

    const revBefore = store.getRevision();
    const sessionRevBefore = store.getSessionRevision(created.sessionId);
    const updatedAtBefore = store.getSession(created.sessionId)?.updatedAt;

    // Stale-epoch todo update must be a no-op (no metadata mutation, no revision bump, no write).
    store.updateSessionTodosFast(
      created.sessionId,
      [{ id: 'stale', title: 'Stale overwrite', status: 'completed' }],
      initialEpoch,
    );
    expect(store.getRevision()).toBe(revBefore);
    expect(store.getSessionRevision(created.sessionId)).toBe(sessionRevBefore);
    expect(store.getSession(created.sessionId)?.todos).toEqual(activeTodos);
    expect(store.getSession(created.sessionId)?.updatedAt).toBe(updatedAtBefore);

    // Stale-epoch tool approval must return a defensive copy of current allowedTools without mutating.
    const returnedAllowed = store.allowToolInSession(created.sessionId, 'exec_shell', initialEpoch);
    expect(returnedAllowed).toEqual(['read_file']);
    returnedAllowed.push('mutated_copy');
    expect(store.getRevision()).toBe(revBefore);
    expect(store.getSessionRevision(created.sessionId)).toBe(sessionRevBefore);
    expect(store.getSession(created.sessionId)?.allowedTools).toEqual(['read_file']);

    // Verify SQLite persistence also recorded zero stale mutations across reopen.
    await store.flush();
    store.close();
    openStores.pop();

    const reopened = new ProductStore({ dataDir, workspaceRoot });
    openStores.push(reopened);
    const reloaded = reopened.getSession(created.sessionId);
    expect(reloaded?.todos).toEqual(activeTodos);
    expect(reloaded?.allowedTools).toEqual(['read_file']);

    // Omitting expectedEpoch preserves backward-compatible unconditional mutation.
    reopened.updateSessionTodosFast(created.sessionId, [{ id: 't2', title: 'Unfenced update', status: 'completed' }]);
    expect(reopened.allowToolInSession(created.sessionId, 'grep_search')).toEqual(['read_file', 'grep_search']);
    expect(reopened.getSession(created.sessionId)?.todos).toEqual([{ id: 't2', title: 'Unfenced update', status: 'completed' }]);
  });

  it('fences stale-run onTodoUpdate and onAllowToolInSession callbacks during /v1/runs/stream', async () => {
    const dataDir = makeTempDir('osmat-fence-route-data-');
    const workspaceDir = makeTempDir('osmat-fence-route-ws-');

    let server!: OsmatServerHandle;
    let sessionId = '';
    let activeScenario: 'todo' | 'approval' = 'todo';
    let todoTurnCount = 0;
    let approvalTurnCount = 0;

    const streamTurnOverride = async (req: WireTurnRequest): Promise<WireTurnResult> => {
      const base = {
        ok: true as const,
        protocolUsed: 'anthropic-messages' as const,
        thinking: '',
        resolvedModel: req.model.id,
        resolvedProvider: 'anthropic',
        ttftMs: 2,
        usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
      if (activeScenario === 'todo') {
        todoTurnCount += 1;
        if (todoTurnCount === 1) {
          // Simulate session epoch advance (e.g. concurrent truncation) right before tool callback fires.
          server.productStore.bumpSessionEpoch(sessionId);
          return {
            ...base,
            text: '',
            toolCalls: [{
              id: 'tc_todo_stale',
              name: 'todo_write',
              input: { todos: [{ id: 'stale-todo', title: 'Should be fenced', status: 'in_progress' }] },
            }],
            stopReason: 'tool_use',
          };
        }
        return { ...base, text: 'done', toolCalls: [], stopReason: 'end_turn' };
      }
      approvalTurnCount += 1;
      if (approvalTurnCount === 1) {
        return {
          ...base,
          text: '',
          toolCalls: [{
            id: 'tc_shell_stale',
            name: 'exec_shell',
            input: { command: 'echo fenced' },
          }],
          stopReason: 'tool_use',
        };
      }
      return { ...base, text: 'done', toolCalls: [], stopReason: 'end_turn' };
    };

    server = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      streamTurnOverride,
    });
    activeServers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    const created = (await (await fetch(`${url}/v1/sessions`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ title: 'Callback Fence Session', modelId: 'anthropic/claude-opus-4-6' }),
    })).json()) as { session: { sessionId: string } };
    sessionId = created.session.sessionId;

    const baselineTodos: TodoChecklistItem[] = [{ id: 'keep', title: 'Authoritative todo', status: 'pending' }];
    server.productStore.updateSessionTodosFast(sessionId, baselineTodos);

    // 1. Stale todo_write callback must not overwrite session todos.
    const todoRunRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId,
        prompt: 'STALE_TODO_RUN',
        harnessMode: 'pi-sovereign',
        disableApprovals: true,
        modelId: 'anthropic/claude-opus-4-6',
      }),
    });
    expect(todoRunRes.status).toBe(200);
    const todoSse = await todoRunRes.text();
    expect(todoSse).toContain('"toolName":"todo_write"');
    expect(todoTurnCount).toBe(2);
    expect(server.productStore.getSession(sessionId)?.todos).toEqual(baselineTodos);

    // 2. Stale approval callback with allowInSession must not mutate session allowedTools.
    activeScenario = 'approval';
    const approvalRunRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sessionId,
        prompt: 'STALE_APPROVAL_RUN',
        harnessMode: 'omo-guarded',
        permissionPolicy: 'strict',
        enableApprovals: true,
        modelId: 'anthropic/claude-opus-4-6',
      }),
    });
    expect(approvalRunRes.status).toBe(200);
    const reader = approvalRunRes.body!.getReader();
    const decoder = new TextDecoder();
    let approvalSse = '';
    let resolvedStale = false;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      approvalSse += decoder.decode(value, { stream: true });
      if (!resolvedStale && approvalSse.includes('event: approval_needed')) {
        const match = /"approvalId"\s*:\s*"([^"]+)"/.exec(approvalSse);
        expect(match?.[1]).toBeTruthy();
        resolvedStale = true;
        // Bump epoch right before resolving approval with allowInSession: true so the run is no longer authoritative.
        server.productStore.bumpSessionEpoch(sessionId);
        const resolved = server.productStore.resolvePendingApproval(
          match![1]!,
          { approved: true, allowInSession: true },
          { sessionId },
        );
        expect(resolved.found).toBe(true);
      }
    }
    expect(resolvedStale, approvalSse).toBe(true);
    expect(approvalSse).toContain('event: approval_resolved');
    expect(approvalTurnCount).toBe(2);
    expect(server.productStore.getSession(sessionId)?.allowedTools ?? []).toEqual([]);
  });

  it('evicts prior events before pushing incoming deltas and avoids false replayGap at seq 1025', async () => {
    const registry = new ProductRunRegistry();
    const ctrl = registry.registerRun('run_replay_1025', 'sess_replay');

    for (let i = 1; i <= 1024; i += 1) {
      const seq = registry.pushRunEvent(ctrl.runId, {
        type: 'turn_start',
        sessionId: 'sess_replay',
        turn: i,
        maxTurns: 2000,
      }, ctrl);
      expect(seq).toBe(i);
    }

    const deltaEvent: RunStreamSseEvent = {
      type: 'text_delta',
      sessionId: 'sess_replay',
      turn: 1024,
      delta: 'chunk-1025',
    };
    const seq1025 = registry.pushRunEvent(ctrl.runId, deltaEvent, ctrl);
    expect(seq1025).toBe(1025);

    // Cursor 1024 must receive seq 1025 with no replay gap and oldestRetainedSeq = 2.
    const sub1024 = registry.subscribeRun(ctrl.runId, 1024, () => {});
    expect(sub1024.found).toBe(true);
    expect(sub1024.replayGap).toBe(false);
    expect(sub1024.oldestRetainedSeq).toBe(2);
    expect(sub1024.latestSeq).toBe(1025);
    expect(sub1024.replay).toHaveLength(1);
    expect(sub1024.replay[0]).toEqual({ seq: 1025, event: deltaEvent });
    sub1024.unsubscribe();

    // Genuine gap (afterSeq = 0 when seq 1 was evicted) still reports replayGap: true with oldestRetainedSeq = 2.
    const sub0 = registry.subscribeRun(ctrl.runId, 0, () => {});
    expect(sub0.found).toBe(true);
    expect(sub0.replayGap).toBe(true);
    expect(sub0.oldestRetainedSeq).toBe(2);
    expect(sub0.latestSeq).toBe(1025);
    sub0.unsubscribe();

    // Delta-first eviction among previously buffered events is preserved without self-evicting incoming seq 1025.
    const ctrl2 = registry.registerRun('run_delta_first', 'sess_replay_2');
    for (let i = 1; i <= 1024; i += 1) {
      const ev: RunStreamSseEvent = i === 5
        ? { type: 'text_delta', sessionId: 'sess_replay_2', turn: 1, delta: 'old-delta-5' }
        : { type: 'turn_start', sessionId: 'sess_replay_2', turn: i, maxTurns: 2000 };
      registry.pushRunEvent(ctrl2.runId, ev, ctrl2);
    }
    const incomingDelta: RunStreamSseEvent = {
      type: 'text_delta',
      sessionId: 'sess_replay_2',
      turn: 1024,
      delta: 'new-delta-1025',
    };
    registry.pushRunEvent(ctrl2.runId, incomingDelta, ctrl2);

    const sub2At1024 = registry.subscribeRun(ctrl2.runId, 1024, () => {});
    expect(sub2At1024.replayGap).toBe(false);
    expect(sub2At1024.oldestRetainedSeq).toBe(6);
    expect(sub2At1024.replay).toEqual([{ seq: 1025, event: incomingDelta }]);
    sub2At1024.unsubscribe();

    const sub2At4 = registry.subscribeRun(ctrl2.runId, 4, () => {});
    expect(sub2At4.replayGap).toBe(true);
    expect(sub2At4.oldestRetainedSeq).toBe(6);
    sub2At4.unsubscribe();
  });

  it('serves HTTP 200 SSE for afterSeq=1024 and HTTP 410 replay_gap for genuine gap afterSeq=0', async () => {
    const dataDir = makeTempDir('osmat-replay-http-data-');
    const workspaceDir = makeTempDir('osmat-replay-http-ws-');
    const server = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    activeServers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    const ctrl = server.productStore.registerRun('run_http_1025', 'sess_http_replay');
    for (let i = 1; i <= 1024; i += 1) {
      server.productStore.pushRunEvent(ctrl.runId, {
        type: 'turn_start',
        sessionId: 'sess_http_replay',
        turn: i,
        maxTurns: 2000,
      }, ctrl);
    }
    server.productStore.pushRunEvent(ctrl.runId, {
      type: 'text_delta',
      sessionId: 'sess_http_replay',
      turn: 1024,
      delta: 'tail-delta',
    }, ctrl);
    server.productStore.finishRun(ctrl.runId, ctrl);

    const okRes = await fetch(`${url}/v1/runs/${ctrl.runId}/events?after=1024`);
    expect(okRes.status).toBe(200);
    const sseBody = await okRes.text();
    expect(sseBody).toContain('id: 1025');
    expect(sseBody).toContain('"delta":"tail-delta"');

    const gapRes = await fetch(`${url}/v1/runs/${ctrl.runId}/events?after=0`);
    expect(gapRes.status).toBe(410);
    const gapJson = (await gapRes.json()) as { ok: boolean; error: string; oldestRetainedSeq?: number; latestSeq: number };
    expect(gapJson.ok).toBe(false);
    expect(gapJson.error).toBe('replay_gap');
    expect(gapJson.oldestRetainedSeq).toBe(2);
    expect(gapJson.latestSeq).toBe(1025);
  });
});
