/**
 * Behavioral regression tests for `retryOptimisticPrompt` & `sendOptimisticPrompt` lock/preflight handling:
 * - Preserves failed optimistic bubble & attachments with toast when blocked by send lock, `releasing_control`, or missing `hostGeneration`
 * - Awaits `sendOptimisticPrompt` inside `retryOptimisticPrompt` so `retryingPromptIdsRef` blocks duplicate clicks while in flight and releases cleanly on completion or connection epoch change
 * - Atomically replaces the old failed bubble with the new `sending` bubble in a single state update on unblocked retry
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubControlPhase, OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { useAgentHubActions, type UseAgentHubActionsParams } from '../src/state/useAgentHubActions';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

const SAMPLE_ATTACHMENT = {
  name: 'spec.txt',
  media_type: 'text/plain',
  encoding: 'utf8' as const,
  data: 'important context',
};

function makeRunner(hostGeneration = 'gen_live'): RemoteRunnerInfo {
  return {
    id: 'pc',
    online: true,
    hostGeneration,
    workspaces: [],
    workspaceLabels: {},
    remoteFsSupported: false,
    candidates: [],
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'pc',
    hubSessionId: 'hub_1',
    hostGeneration: 'gen_live',
    controlConnected: true,
    agent: 'codex',
    online: true,
    executionState: 'idle',
    ...overrides,
  } as RemoteSessionInfo;
}

function makeFailedPrompt(overrides: Partial<OptimisticRemotePrompt> = {}): OptimisticRemotePrompt {
  return {
    id: 'opt_failed_1',
    runnerId: 'pc',
    hubSessionId: 'hub_1',
    text: '第一条失败消息',
    rawText: '第一条失败消息',
    clientCmdId: 'cmd_failed_1',
    createdAt: 1,
    status: 'failed',
    errorCode: 'command_rejected',
    errorMessage: '发送失败',
    acquireControl: true,
    attachments: [SAMPLE_ATTACHMENT],
    ...overrides,
  };
}

function stubBrowserGlobals() {
  const storage = new Map<string, string>();
  const storageStub = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
    removeItem: (k: string) => { storage.delete(k); },
  };
  vi.stubGlobal('window', {
    localStorage: storageStub,
    sessionStorage: storageStub,
    location: { origin: 'http://localhost:3430', href: 'http://localhost:3430/', protocol: 'http:', hostname: 'localhost', pathname: '/', search: '' },
    matchMedia: () => ({ matches: false }),
    setTimeout,
    clearTimeout,
  });
  vi.stubGlobal('localStorage', storageStub);
  vi.stubGlobal('navigator', { onLine: true });
}

function mountActions(opts: {
  session?: RemoteSessionInfo;
  runner?: RemoteRunnerInfo;
  initialPrompts?: OptimisticRemotePrompt[];
  connectionEpochRef?: { current: number };
}) {
  const session = opts.session ?? makeSession();
  const runner = opts.runner ?? makeRunner(session.hostGeneration ?? '');
  let sessions: RemoteSessionInfo[] = [session];
  let prompts: OptimisticRemotePrompt[] = opts.initialPrompts ? [...opts.initialPrompts] : [];
  const promptSnapshots: OptimisticRemotePrompt[][] = [];
  let phase: AgentHubControlPhase = session.controlConnected ? 'controlled' : 'readonly';
  const toasts: string[] = [];
  const connectionEpochRef = opts.connectionEpochRef ?? { current: 1 };

  const params: UseAgentHubActionsParams = {
    runners: [runner],
    activeRunner: runner,
    activeSession: session,
    sessionsRef: { current: sessions },
    navigationEpochRef: { current: 1 },
    connectionEpochRef,
    canonicalItems: [],
    optimisticPrompts: prompts,
    setOptimisticPrompts: (updater) => {
      prompts = typeof updater === 'function' ? updater(prompts) : updater;
      promptSnapshots.push(prompts);
    },
    setSessions: (updater) => {
      sessions = typeof updater === 'function' ? updater(sessions) : updater;
    },
    setActiveTarget: vi.fn(),
    setGlobalApprovals: vi.fn(),
    setGlobalQuestions: vi.fn(),
    setControlPhase: (updater) => {
      phase = typeof updater === 'function' ? updater(phase) : updater;
    },
    refreshSnapshot: vi.fn(async () => {}),
    refreshActiveHistory: vi.fn(async () => {}),
    idempotencyRef: { current: createIdempotencyGuard() },
    timersRef: { current: { schedule: vi.fn(), clearAll: vi.fn() } },
    onToastRef: { current: (msg: string) => { toasts.push(msg); } },
  };

  let actions!: ReturnType<typeof useAgentHubActions>;
  function Harness() {
    actions = useAgentHubActions(params);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return {
    actions,
    connectionEpochRef,
    getPrompts: () => prompts,
    getPromptSnapshots: () => promptSnapshots,
    getToasts: () => toasts,
  };
}

function createDeferredFetch() {
  const dispatched: Array<{ url: string; body: Record<string, unknown> }> = [];
  const resolvers: Array<() => void> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    dispatched.push({ url, body });
    return await new Promise<Response>((resolve) => {
      resolvers.push(() => {
        resolve(Response.json({
          receipt: {
            status: 'accepted',
            client_cmd_id: body.client_cmd_id,
            result: { turn: { id: `turn_${dispatched.length}` } },
          },
        }));
      });
    });
  }));
  return {
    dispatched,
    resolveNext: () => { resolvers.shift()?.(); },
    resolveAll: () => { while (resolvers.length > 0) resolvers.shift()?.(); },
  };
}

describe('retryOptimisticPrompt and sendOptimisticPrompt lock & atomic replacement', () => {
  it('preserves failed prompt and attachments with toast when session send lock is held', async () => {
    stubBrowserGlobals();
    const { dispatched, resolveAll } = createDeferredFetch();
    try {
      const failed = makeFailedPrompt();
      const ctx = mountActions({ initialPrompts: [failed] });

      const inFlightSend = ctx.actions.sendOptimisticPrompt('Second message');
      expect(dispatched).toHaveLength(1);

      const retryOk = await ctx.actions.retryOptimisticPrompt(failed.id);
      expect(retryOk).toBe(false);
      expect(dispatched).toHaveLength(1);
      expect(ctx.getToasts()).toHaveLength(1);
      expect(ctx.getToasts()[0]).toContain('发送');

      const kept = ctx.getPrompts().find((it) => it.id === failed.id);
      expect(kept).toBeDefined();
      expect(kept?.status).toBe('failed');
      expect(kept?.text).toBe('第一条失败消息');
      expect(kept?.attachments).toEqual([SAMPLE_ATTACHMENT]);

      resolveAll();
      expect(await inFlightSend).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves failed prompt and attachments with toast on releasing_control or missing hostGeneration', async () => {
    stubBrowserGlobals();
    const { dispatched } = createDeferredFetch();
    try {
      const failed = makeFailedPrompt();

      const releasingCtx = mountActions({
        session: makeSession({ executionState: 'releasing_control' }),
        initialPrompts: [failed],
      });
      expect(await releasingCtx.actions.retryOptimisticPrompt(failed.id)).toBe(false);
      expect(dispatched).toHaveLength(0);
      expect(releasingCtx.getToasts()).toHaveLength(1);
      expect(releasingCtx.getToasts()[0]).toContain('释放控制权');
      expect(releasingCtx.getPrompts()).toEqual([failed]);

      const noHostGenCtx = mountActions({
        session: makeSession({ hostGeneration: '' }),
        runner: makeRunner(''),
        initialPrompts: [failed],
      });
      expect(await noHostGenCtx.actions.retryOptimisticPrompt(failed.id)).toBe(false);
      expect(dispatched).toHaveLength(0);
      expect(noHostGenCtx.getToasts()).toHaveLength(1);
      expect(noHostGenCtx.getToasts()[0]).toContain('host_generation');
      expect(noHostGenCtx.getPrompts()).toEqual([failed]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps retryingPromptIdsRef active until awaited send finishes and releases on connection switch', async () => {
    stubBrowserGlobals();
    const { dispatched, resolveNext } = createDeferredFetch();
    try {
      const failed = makeFailedPrompt();
      const ctx = mountActions({ initialPrompts: [failed] });

      const firstRetry = ctx.actions.retryOptimisticPrompt(failed.id);
      expect(dispatched).toHaveLength(1);

      // Rapid duplicate click while first retry is still awaiting dispatch must be blocked by retryingPromptIdsRef
      const duplicateRetry = await ctx.actions.retryOptimisticPrompt(failed.id);
      expect(duplicateRetry).toBe(false);
      expect(dispatched).toHaveLength(1);
      expect(ctx.getToasts()).toHaveLength(0);

      // Connection epoch changes mid-flight -> firstRetry resolves false and finally releases retryingPromptIdsRef
      ctx.connectionEpochRef.current += 1;
      resolveNext();
      expect(await firstRetry).toBe(false);

      // Even before resetActionState clears sendingPromptSessionsRef, retryingPromptIdsRef is already released
      // so a retry attempt reaches sendOptimisticPrompt (producing the lock toast rather than silent re-entrancy drop).
      expect(await ctx.actions.retryOptimisticPrompt(failed.id)).toBe(false);
      expect(ctx.getToasts()).toHaveLength(1);
      expect(ctx.getToasts()[0]).toContain('发送');

      // Once connection switch resets action state, retrying the same optimisticId dispatches normally
      ctx.actions.resetActionState();
      const retryAfterReset = ctx.actions.retryOptimisticPrompt(failed.id);
      resolveNext();
      expect(await retryAfterReset).toBe(true);
      expect(dispatched).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('atomically replaces old failed bubble with new sending bubble on unblocked retry', async () => {
    stubBrowserGlobals();
    const { dispatched, resolveAll } = createDeferredFetch();
    try {
      const failed = makeFailedPrompt();
      const ctx = mountActions({ initialPrompts: [failed] });

      const retryPromise = ctx.actions.retryOptimisticPrompt(failed.id);
      expect(dispatched).toHaveLength(1);

      // First state update must atomically remove the old failed bubble and insert the new sending bubble
      const snapshots = ctx.getPromptSnapshots();
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]).toHaveLength(1);
      expect(snapshots[0]![0]?.id).not.toBe(failed.id);
      expect(snapshots[0]![0]?.status).toBe('sending');
      expect(snapshots[0]![0]?.text).toBe(failed.text);
      expect(snapshots[0]![0]?.attachments).toEqual([SAMPLE_ATTACHMENT]);

      resolveAll();
      expect(await retryPromise).toBe(true);
      expect(ctx.getPrompts()).toHaveLength(1);
      expect(ctx.getPrompts()[0]?.status).toBe('sent');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
