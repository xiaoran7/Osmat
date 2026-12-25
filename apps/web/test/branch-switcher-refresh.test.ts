import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CompiledSystemPrompt, PersistentChatSession, TodoChecklistItem } from '@osmat/protocol';
import { computeContextUsageBreakdown } from '../src/components/ComposerContextRing';
import { compileProductPrompt, fetchProductBootstrap } from '../src/state/productApiClient';
import { createBranchSwitcher } from '../src/state/useProductStoreAux';
import type { OsmatProductStore } from '../src/types/product';

const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

async function connectServerHub() {
  globalThis.fetch = vi.fn(async () =>
    Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} }),
  ) as typeof fetch;
  const boot = await fetchProductBootstrap();
  expect(boot.connectionMode).toBe('server-hub');
}

describe('Web branch switcher todo sync & compiledPrompt refresh', () => {
  it('syncs updated.todos, clears stale compiledPrompt, refreshes with activeLeafId, and updates ComposerContextRing tokens', async () => {
    await connectServerHub();

    const branchATodos: TodoChecklistItem[] = [
      { id: 't-branch-a-1', title: 'Branch A Task 1', status: 'in_progress' },
    ];
    let sessions: PersistentChatSession[] = [
      {
        sessionId: 'sess_1',
        title: 'Branch test',
        pinned: false,
        archived: false,
        workspaceLabel: 'ws',
        agentId: 'osmat',
        strengthProfile: 'strong-pi',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'pi-sovereign',
        executionPlane: 'hybrid-auto',
        createdAt: '2026-12-23T00:00:00Z',
        updatedAt: '2026-12-23T00:00:00Z',
        entries: [],
        todos: branchATodos,
        activeLeafId: 'leaf_a',
      },
    ];

    let compiledPrompt: CompiledSystemPrompt | null = { totalTokens: 4200 } as CompiledSystemPrompt;
    const setCompiledCalls: Array<CompiledSystemPrompt | null> = [];
    const refreshCalls: Array<{ invalidate?: boolean; overrideLeafId?: string | null }> = [];
    const activeSessionIdRef = { current: 'sess_1' };
    const toast = vi.fn();

    const compilePayloads: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/sessions/sess_1') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body ?? '{}')) as { activeLeafId?: string };
        if (body.activeLeafId === 'leaf_fail') {
          return Response.json({ ok: false }, { status: 500 });
        }
        return Response.json({
          session: {
            ...sessions[0],
            activeLeafId: body.activeLeafId,
            updatedAt: body.activeLeafId === 'leaf_b' ? '2026-12-23T00:05:00Z' : '2026-12-23T00:06:00Z',
            todos: body.activeLeafId === 'leaf_b' ? [] : branchATodos,
          },
        });
      }
      if (url.endsWith('/v1/prompt/compile') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        compilePayloads.push(body);
        const tokens = body.activeLeafId === 'leaf_b' ? 2100 : 4200;
        return Response.json({ ok: true, fromCache: true, prompt: { totalTokens: tokens } });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    const switchLeaf = createBranchSwitcher(
      (upd) => { sessions = typeof upd === 'function' ? upd(sessions) : upd; },
      toast,
      {
        activeSessionIdRef,
        setCompiledPrompt: (next) => {
          compiledPrompt = typeof next === 'function' ? next(compiledPrompt) : next;
          setCompiledCalls.push(compiledPrompt);
        },
        refreshCompiledPrompt: async (invalidate, overrideLeafId) => {
          refreshCalls.push({ invalidate, overrideLeafId });
          const nextCompiled = await compileProductPrompt({
            sessionId: 'sess_1',
            activeLeafId: overrideLeafId,
            modelId: 'anthropic/claude-opus-4-6',
            harnessMode: 'pi-sovereign',
            executionPlane: 'hybrid-auto',
            startInstruction: '',
            memory: { memoryRaw: '', userRaw: '', memoryEntries: [], userEntries: [], memoryChars: 0, userChars: 0, memoryLimit: 2200, userLimit: 1375 },
            skills: [],
            hostCapabilities: { platform: 'linux', workspaceRoot: '/tmp/ws' },
            models: [],
            invalidate,
          });
          compiledPrompt = nextCompiled;
        },
      },
    );

    // Failed PATCH must not clear compiledPrompt or mutate todos
    await switchLeaf('sess_1', 'leaf_fail');
    expect(sessions[0]?.activeLeafId).toBe('leaf_a');
    expect(sessions[0]?.todos).toEqual(branchATodos);
    expect(compiledPrompt?.totalTokens).toBe(4200);
    expect(setCompiledCalls).toHaveLength(0);
    expect(toast).toHaveBeenCalledTimes(1);

    // Successful switch to leaf_b applies empty Branch B todos, updatedAt, clears stale compiledPrompt, and refreshes with leaf_b
    await switchLeaf('sess_1', 'leaf_b');
    await new Promise((r) => setTimeout(r, 10));
    expect(sessions[0]?.activeLeafId).toBe('leaf_b');
    expect(sessions[0]?.updatedAt).toBe('2026-12-23T00:05:00Z');
    expect(sessions[0]?.todos).toEqual([]);
    expect(setCompiledCalls[0]).toBeNull();
    expect(refreshCalls).toEqual([{ invalidate: false, overrideLeafId: 'leaf_b' }]);
    expect(compilePayloads[0]?.activeLeafId).toBe('leaf_b');
    expect(compiledPrompt?.totalTokens).toBe(2100);

    // ComposerContextRing immediately reflects Branch B promptBaseTokens
    const ringUsage = computeContextUsageBreakdown({
      models: [{ id: 'anthropic/claude-opus-4-6', displayName: 'Claude', contextWindow: 200_000 }],
      selectedModelId: 'anthropic/claude-opus-4-6',
      memory: { memoryChars: 0, userChars: 0 },
      skills: [],
      compiledPrompt,
      activeSession: sessions[0],
    } as unknown as OsmatProductStore, '');
    expect(ringUsage.usedTokens).toBe(2100);

    // Switching a non-active session does not clear or refresh the active session's compiledPrompt
    activeSessionIdRef.current = 'other_session';
    await switchLeaf('sess_1', 'leaf_a');
    expect(sessions[0]?.todos).toEqual(branchATodos);
    expect(setCompiledCalls).toHaveLength(1);
    expect(refreshCalls).toHaveLength(1);
  });
});
