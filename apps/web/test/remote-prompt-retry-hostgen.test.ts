import { createElement, isValidElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: void | (() => void) }>;
  pendingEffects: Array<{ idx: number; create: () => void | (() => void) }>;
}

let activeHarness: HookHarness | null = null;

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return prev.some((v, i) => !Object.is(v, next[i]));
}

function flushEffects(h: HookHarness): void {
  const pending = h.pendingEffects.splice(0);
  for (const { idx, create } of pending) {
    const prev = h.effects[idx]?.cleanup;
    if (typeof prev === 'function') prev();
    h.effects[idx] = { deps: h.effects[idx]?.deps, cleanup: create() };
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects = [];
  h.pendingEffects = [];
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.effects[idx] = { deps, cleanup: prev?.cleanup };
        h.pendingEffects.push({ idx, create });
      }
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.effects[idx] = { deps, cleanup: prev?.cleanup };
        h.pendingEffects.push({ idx, create });
      }
    },
    useContext<T>(ctx: React.Context<T>) {
      if (!activeHarness) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
    useSyncExternalStore<T>(_sub: (cb: () => void) => () => void, getSnap: () => T) {
      if (!activeHarness) return actual.useSyncExternalStore(_sub, getSnap, getSnap);
      return getSnap();
    },
  };
});

import { AgentHubComposerDock, type AgentHubComposerDockProps } from '../src/components/AgentHubComposerDock';
import { AgentHubMainStage, type AgentHubMainStageProps } from '../src/components/AgentHubMainStage';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  clearMatchingSessionDraft,
  executeUnknownOutcomeRetry,
  resolveLiveRetryHostGeneration,
} from '../src/lib/remoteCommandRetry';
import type { AgentHubControlPhase, OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { useAgentHubActions, type UseAgentHubActionsParams } from '../src/state/useAgentHubActions';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import { buildSessionDraftScopeKey, type DraftScopeIdentity } from '../src/state/useSharedDraft';
import { createIdempotencyGuard, readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';

describe('Live hostGeneration resolution and draft cleanup on unknown-outcome prompt retry', () => {
  it('dispatches live currentHostGeneration instead of stale retryCommand.hostGeneration while keeping clientCmdId', async () => {
    const command = { action: 'send_prompt', text: '重启后重试', acquire_control: true };
    const failedPrompt: OptimisticRemotePrompt = {
      id: 'opt_gen',
      runnerId: 'pc',
      hubSessionId: 'hub_gen',
      text: '重启后重试',
      clientCmdId: 'cmd_gen_1',
      createdAt: 1,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      retryCommand: { hostGeneration: 'gen_old', command },
    };
    let prompts = [failedPrompt];
    const dispatched: Array<{ hostGen: string; clientCmdId?: string; command: Record<string, unknown> }> = [];
    const onResentAccepted = vi.fn();

    const outcome = await executeUnknownOutcomeRetry({
      prompt: failedPrompt,
      currentHostGeneration: 'gen_live',
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => { prompts = updater(prompts); },
      refreshActiveHistory: async () => {},
      onResentAccepted,
      fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
      dispatchCommand: async (_runnerId, _hubSessionId, hostGen, cmd, clientCmdId) => {
        dispatched.push({ hostGen, clientCmdId, command: cmd });
        return { ok: true, status: 200, data: { receipt: { status: 'accepted', result: { turn: { id: 'turn_live' } } } } };
      },
    });

    expect(outcome).toBe('resent_ok');
    expect(dispatched).toEqual([{ hostGen: 'gen_live', clientCmdId: 'cmd_gen_1', command }]);
    expect(onResentAccepted).toHaveBeenCalledWith('turn_live');
    expect(prompts[0]).toMatchObject({ status: 'sent', turnId: 'turn_live', retryCommand: undefined });
  });

  it('updates stored retryCommand.hostGeneration when resend returns unknown outcome, 202, or throws', async () => {
    const command = { action: 'send_prompt', text: '再次不确定' };
    const makePrompt = (id: string): OptimisticRemotePrompt => ({
      id,
      runnerId: 'pc',
      hubSessionId: 'hub_gen',
      text: '再次不确定',
      clientCmdId: `cmd_${id}`,
      createdAt: 1,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      retryCommand: { hostGeneration: 'gen_old', command },
    });

    for (const errorCode of ['command_outcome_unknown', 'indeterminate'] as const) {
      let prompts = [makePrompt(errorCode)];
      const outcome = await executeUnknownOutcomeRetry({
        prompt: prompts[0]!,
        currentHostGeneration: 'gen_new',
        inFlightIds: new Set(),
        setOptimisticPrompts: (updater) => { prompts = updater(prompts); },
        refreshActiveHistory: async () => {},
        fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
        dispatchCommand: async () => ({ ok: false, status: 504, data: null, errorCode, errorMessage: '超时' }),
      });
      expect(outcome).toBe('resent_failed');
      expect(prompts[0]?.retryCommand).toEqual({ hostGeneration: 'gen_new', command });
    }

    let accepted202 = [makePrompt('202')];
    const outcome202 = await executeUnknownOutcomeRetry({
      prompt: accepted202[0]!,
      currentHostGeneration: 'gen_new',
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => { accepted202 = updater(accepted202); },
      refreshActiveHistory: async () => {},
      fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
      dispatchCommand: async () => ({ ok: true, status: 202, data: { receipt: { status: 'running' } } }),
    });
    expect(outcome202).toBe('resent_ok');
    expect(accepted202[0]?.retryCommand).toEqual({ hostGeneration: 'gen_new', command });

    let thrown = [makePrompt('throw')];
    const outcomeThrow = await executeUnknownOutcomeRetry({
      prompt: thrown[0]!,
      currentHostGeneration: 'gen_new',
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => { thrown = updater(thrown); },
      refreshActiveHistory: async () => {},
      fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
      dispatchCommand: async () => { throw new Error('network down'); },
    });
    expect(outcomeThrow).toBe('resent_failed');
    expect(thrown[0]?.retryCommand).toEqual({ hostGeneration: 'gen_new', command });
  });

  it('falls back to prompt.retryCommand.hostGeneration when currentHostGeneration is omitted or empty', async () => {
    const command = { action: 'send_prompt', text: '回退旧代次' };
    for (const currentHostGeneration of [undefined, '']) {
      const prompt: OptimisticRemotePrompt = {
        id: `opt_fb_${currentHostGeneration === undefined ? 'undef' : 'empty'}`,
        runnerId: 'pc',
        hubSessionId: 'hub_fb',
        text: '回退旧代次',
        clientCmdId: 'cmd_fb_1',
        createdAt: 1,
        status: 'failed',
        errorCode: 'indeterminate',
        retryCommand: { hostGeneration: 'gen_saved', command },
      };
      let prompts = [prompt];
      let usedHostGen = '';
      const outcome = await executeUnknownOutcomeRetry({
        prompt,
        ...(currentHostGeneration !== undefined ? { currentHostGeneration } : {}),
        inFlightIds: new Set(),
        setOptimisticPrompts: (updater) => { prompts = updater(prompts); },
        refreshActiveHistory: async () => {},
        fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
        dispatchCommand: async (_runnerId, _hubSessionId, hostGen) => {
          usedHostGen = hostGen;
          return { ok: true, status: 200, data: { receipt: { status: 'accepted', result: { turn: { id: 'turn_fb' } } } } };
        },
      });
      expect(outcome).toBe('resent_ok');
      expect(usedHostGen).toBe('gen_saved');
    }
  });

  it('resolves live hostGeneration strictly from the same online runner snapshot and clears matching draft on confirmed retry/reconcile', async () => {
    const mkRunner = (id: string, online: boolean, hostGeneration: string): RemoteRunnerInfo => ({
      id, online, hostGeneration, workspaces: [], workspaceLabels: {}, remoteFsSupported: false, candidates: [],
    });
    expect(resolveLiveRetryHostGeneration(
      'pc',
      [mkRunner('other', true, 'gen_other'), mkRunner('pc', false, 'gen_offline')],
      mkRunner('other', true, 'gen_other'),
      'gen_session',
      'gen_saved',
    )).toBe('gen_session');
    expect(resolveLiveRetryHostGeneration(
      'pc',
      [mkRunner('other', true, 'gen_other'), mkRunner('pc', true, 'gen_live')],
      mkRunner('pc', false, 'gen_offline'),
      'gen_old',
      'gen_saved',
    )).toBe('gen_live');

    const storage = new Map<string, string>();
    const localStorageStub = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    };
    vi.stubGlobal('window', {
      localStorage: localStorageStub,
      sessionStorage: localStorageStub,
      location: { origin: 'http://localhost:3430', href: 'http://localhost:3430/', protocol: 'http:', hostname: 'localhost', pathname: '/', search: '' },
      matchMedia: () => ({ matches: false }),
      setTimeout,
      clearTimeout,
    });
    vi.stubGlobal('localStorage', localStorageStub);
    vi.stubGlobal('navigator', { onLine: true });

    const runAction = (prompt: OptimisticRemotePrompt, runners: RemoteRunnerInfo[], sessionHostGen: string) => {
      const activeSession = {
        runnerId: 'pc', hubSessionId: 'hub_1', hostGeneration: sessionHostGen,
        controlConnected: false, agent: 'codex', online: true, executionState: 'idle',
      } as RemoteSessionInfo;
      let sessions: RemoteSessionInfo[] = [activeSession];
      let prompts: OptimisticRemotePrompt[] = [prompt];
      let phase: AgentHubControlPhase = 'readonly';
      const schedule = vi.fn();
      const draftScope = { endpoint: 'https://hub.example', account: 'alice' };
      const params: UseAgentHubActionsParams = {
        runners, activeRunner: runners.find((r) => r.id === 'pc') ?? null, activeSession,
        sessionsRef: { current: sessions }, navigationEpochRef: { current: 1 },
        canonicalItems: [], optimisticPrompts: prompts, draftScope,
        setOptimisticPrompts: (u) => { prompts = typeof u === 'function' ? u(prompts) : u; },
        setSessions: (u) => { sessions = typeof u === 'function' ? u(sessions) : u; },
        setActiveTarget: vi.fn(), setGlobalApprovals: vi.fn(), setGlobalQuestions: vi.fn(),
        setControlPhase: (u) => { phase = typeof u === 'function' ? u(phase) : u; },
        refreshSnapshot: vi.fn(async () => {}), refreshActiveHistory: vi.fn(async () => {}),
        idempotencyRef: { current: createIdempotencyGuard() },
        timersRef: { current: { schedule, clearAll: vi.fn() } },
        onToastRef: { current: vi.fn() },
      };
      let actions!: ReturnType<typeof useAgentHubActions>;
      function Harness() { actions = useAgentHubActions(params); return null; }
      renderToStaticMarkup(createElement(Harness));
      return { actions, draftKey: buildSessionDraftScopeKey(prompt, draftScope), getState: () => ({ sessions, prompts, phase, schedule }) };
    };

    try {
      // 1) Workstation restart -> first-click retry sends live online runner hostGeneration, keeps clientCmdId, runs onAccepted & clears draft
      const restartPrompt: OptimisticRemotePrompt = {
        id: 'opt_restart', runnerId: 'pc', hubSessionId: 'hub_1', text: '重启后首击重试', rawText: '重启后首击重试',
        clientCmdId: 'cmd_restart_1', createdAt: 1, status: 'failed', errorCode: 'command_outcome_unknown',
        acquireControl: true, retryCommand: { hostGeneration: 'gen_old', command: { action: 'send_prompt', text: '重启后首击重试', acquire_control: true } },
      };
      const restartCtx = runAction(restartPrompt, [mkRunner('other', true, 'gen_other'), mkRunner('pc', true, 'gen_live')], 'gen_live');
      writeSessionDraft(restartCtx.draftKey, '重启后首击重试');
      expect(readSessionDraft(restartCtx.draftKey)).toBe('重启后首击重试');
      const sentBodies: Array<Record<string, unknown>> = [];
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          sentBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return Response.json({ receipt: { status: 'accepted', client_cmd_id: 'cmd_restart_1', result: { turn: { id: 'turn_live_1' } } } });
        }
        return Response.json({ binding: null, cursor: 0, commands: [] });
      }));
      expect(await restartCtx.actions.retryOptimisticPrompt('opt_restart')).toBe(true);
      expect(sentBodies).toEqual([expect.objectContaining({ host_generation: 'gen_live', client_cmd_id: 'cmd_restart_1' })]);
      expect(restartCtx.getState().phase).toBe('controlled');
      expect(restartCtx.getState().sessions[0]?.currentTurnId).toBe('turn_live_1');
      expect(restartCtx.getState().schedule).toHaveBeenCalledWith('snap', expect.any(Function), 600);
      expect(readSessionDraft(restartCtx.draftKey)).toBe('');

      // 2) Reconciled command -> invokes onReconciled (onAccepted) without POST and clears matching draft, without clobbering edited draft
      const reconPrompt: OptimisticRemotePrompt = {
        ...restartPrompt, id: 'opt_recon', text: '已对账消息', rawText: '已对账消息', clientCmdId: 'cmd_recon_1',
      };
      const reconCtx = runAction(reconPrompt, [mkRunner('pc', true, 'gen_live')], 'gen_live');
      writeSessionDraft(reconCtx.draftKey, '已对账消息');
      const reconFetch = vi.fn(async () => Response.json({
        binding: { hub_session_id: 'hub_1', execution_state: 'running', control_connected: true, current_turn_id: 'turn_recon_1' },
        cursor: 5,
        commands: [{ command: { client_cmd_id: 'cmd_recon_1', hub_session_id: 'hub_1' }, receipt: { status: 'accepted', result: { turn: { id: 'turn_recon_1' } } } }],
      }));
      vi.stubGlobal('fetch', reconFetch);
      expect(await reconCtx.actions.retryOptimisticPrompt('opt_recon')).toBe(true);
      expect(reconFetch).toHaveBeenCalledTimes(1);
      expect(reconCtx.getState().phase).toBe('controlled');
      expect(reconCtx.getState().sessions[0]?.currentTurnId).toBe('turn_recon_1');
      expect(reconCtx.getState().schedule).toHaveBeenCalledWith('snap', expect.any(Function), 600);
      expect(readSessionDraft(reconCtx.draftKey)).toBe('');

      writeSessionDraft(reconCtx.draftKey, '用户后续新草稿');
      expect(clearMatchingSessionDraft(reconCtx.draftKey, '已对账消息')).toBe(false);
      expect(readSessionDraft(reconCtx.draftKey)).toBe('用户后续新草稿');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not clear identical draft text in another session or account when a delayed retry receipt resolves', async () => {
    const storage = new Map<string, string>();
    const localStorageStub = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    };
    vi.stubGlobal('window', {
      localStorage: localStorageStub,
      sessionStorage: localStorageStub,
      location: { origin: 'http://localhost:3430', href: 'http://localhost:3430/', protocol: 'http:', hostname: 'localhost', pathname: '/', search: '' },
      matchMedia: () => ({ matches: false }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
      setTimeout,
      clearTimeout,
    });
    vi.stubGlobal('localStorage', localStorageStub);
    vi.stubGlobal('document', { hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal('navigator', { onLine: true });

    const findElement = (node: unknown, pred: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | null => {
      if (!node) return null;
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findElement(item, pred);
          if (hit) return hit;
        }
        return null;
      }
      if (!isValidElement<Record<string, unknown>>(node)) return null;
      if (pred(node)) return node;
      return findElement(node.props.children, pred);
    };

    const renderWithHarness = <P,>(h: HookHarness, fn: (props: P) => ReactElement, props: P): ReactElement => {
      activeHarness = h;
      h.cursor = 0;
      try {
        const tree = fn(props);
        flushEffects(h);
        return tree;
      } finally {
        activeHarness = null;
      }
    };

    const StageFn = (AgentHubMainStage as unknown as { type: (p: AgentHubMainStageProps) => ReactElement }).type;
    const DockFn = (AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactElement }).type;

    const mkSession = (hubSessionId: string): RemoteSessionInfo => ({
      runnerId: 'pc',
      hubSessionId,
      hostGeneration: 'gen_live',
      controlConnected: true,
      agent: 'codex',
      online: true,
      executionState: 'idle',
      title: hubSessionId,
    } as RemoteSessionInfo);

    const mkHub = (
      session: RemoteSessionInfo,
      draftScope: DraftScopeIdentity,
      retryOptimisticPrompt: (optId: string) => Promise<boolean>,
      promptText: string,
    ): AgentHubGlobalStore => ({
      endpointKey: `${draftScope.endpoint}:${draftScope.account}`,
      draftScope,
      browserOnline: true,
      cmdBusy: false,
      startingTurn: false,
      loadingHistory: false,
      controlPhase: 'controlled',
      hasPendingOptimisticPrompt: false,
      activeRunner: {
        id: 'pc', online: true, hostGeneration: 'gen_live', workspaces: [], workspaceLabels: {}, remoteFsSupported: false, candidates: [],
      },
      runners: [{
        id: 'pc', online: true, hostGeneration: 'gen_live', workspaces: [], workspaceLabels: {}, remoteFsSupported: false, candidates: [],
      }],
      sessions: [session],
      activeItems: [{
        key: `opt:${session.hubSessionId}`,
        kind: 'user',
        text: promptText,
        optimisticId: `opt_${session.hubSessionId}`,
        optimisticStatus: 'failed',
        optimisticErrorCode: 'command_outcome_unknown',
      }],
      activePendingApprovals: [],
      activePendingQuestions: [],
      resolvingIds: new Set<string>(),
      queue: { items: [], busy: false, attachments: [], setAttachments: vi.fn(), enqueue: vi.fn(), remove: vi.fn(), steer: vi.fn() },
      retryOptimisticPrompt,
      dismissOptimisticPrompt: vi.fn(),
      sendOptimisticPrompt: vi.fn(async () => true),
      sendSessionCommand: vi.fn(async () => true),
      acquireControl: vi.fn(async () => true),
      releaseControl: vi.fn(async () => true),
      answerQuestion: vi.fn(async () => true),
      pushToast: vi.fn(),
    } as unknown as AgentHubGlobalStore);

    const sameText = '相同的草稿内容';
    const scopeAlice: DraftScopeIdentity = { endpoint: 'https://hub.example', account: 'alice' };
    const scopeBob: DraftScopeIdentity = { endpoint: 'https://hub.example', account: 'bob' };
    const sessionA = mkSession('hub_a');
    const sessionB = mkSession('hub_b');
    const keyAAlice = buildSessionDraftScopeKey(sessionA, scopeAlice);
    const keyBAlice = buildSessionDraftScopeKey(sessionB, scopeAlice);
    const keyABob = buildSessionDraftScopeKey(sessionA, scopeBob);

    const stageHarness = createHarness();
    let dockHarness = createHarness();

    try {
      // 1) Cross-session: start retry on A, switch to B with identical draft text, then resolve A's delayed receipt -> B's draft stays intact
      writeSessionDraft(keyAAlice, sameText);
      writeSessionDraft(keyBAlice, sameText);
      let resolveRetryA!: (ok: boolean) => void;
      const retryPromiseA = new Promise<boolean>((resolve) => { resolveRetryA = resolve; });
      const stageTreeA = renderWithHarness(stageHarness, StageFn, {
        agentHub: mkHub(sessionA, scopeAlice, () => retryPromiseA, sameText),
        session: sessionA,
        isMobile: false,
      });
      const dockElA = findElement(stageTreeA, (el) => el.type === AgentHubComposerDock)!;
      renderWithHarness(dockHarness, DockFn, dockElA.props as unknown as AgentHubComposerDockProps);
      const retryCardA = findElement(stageTreeA, (el) => typeof el.props.onRetryOptimistic === 'function')!;
      (retryCardA.props.onRetryOptimistic as (id: string) => void)('opt_hub_a');

      // Switch to Session B before A's retry resolves
      unmountHarness(dockHarness);
      dockHarness = createHarness();
      const stageTreeB = renderWithHarness(stageHarness, StageFn, {
        agentHub: mkHub(sessionB, scopeAlice, async () => true, sameText),
        session: sessionB,
        isMobile: false,
      });
      const dockElB = findElement(stageTreeB, (el) => el.type === AgentHubComposerDock)!;
      renderWithHarness(dockHarness, DockFn, dockElB.props as unknown as AgentHubComposerDockProps);

      resolveRetryA(true);
      await retryPromiseA;
      await Promise.resolve();

      const rerenderedDockB = renderWithHarness(dockHarness, DockFn, dockElB.props as unknown as AgentHubComposerDockProps);
      const composerB = findElement(rerenderedDockB, (el) => typeof el.props.promptDraft === 'string')!;
      expect(composerB.props.promptDraft).toBe(sameText);
      expect(readSessionDraft(keyBAlice)).toBe(sameText);

      // 2) Cross-account (same runnerId & hubSessionId): start retry on A@alice, switch to A@bob with identical draft -> A@bob's draft stays intact
      writeSessionDraft(keyAAlice, sameText);
      writeSessionDraft(keyABob, sameText);
      unmountHarness(dockHarness);
      dockHarness = createHarness();
      let resolveRetryAlice!: (ok: boolean) => void;
      const retryPromiseAlice = new Promise<boolean>((resolve) => { resolveRetryAlice = resolve; });
      const stageTreeAlice = renderWithHarness(stageHarness, StageFn, {
        agentHub: mkHub(sessionA, scopeAlice, () => retryPromiseAlice, sameText),
        session: sessionA,
        isMobile: false,
      });
      const dockElAlice = findElement(stageTreeAlice, (el) => el.type === AgentHubComposerDock)!;
      renderWithHarness(dockHarness, DockFn, dockElAlice.props as unknown as AgentHubComposerDockProps);
      const retryCardAlice = findElement(stageTreeAlice, (el) => typeof el.props.onRetryOptimistic === 'function')!;
      (retryCardAlice.props.onRetryOptimistic as (id: string) => void)('opt_hub_a');

      unmountHarness(dockHarness);
      dockHarness = createHarness();
      const stageTreeBob = renderWithHarness(stageHarness, StageFn, {
        agentHub: mkHub(sessionA, scopeBob, async () => true, sameText),
        session: sessionA,
        isMobile: false,
      });
      const dockElBob = findElement(stageTreeBob, (el) => el.type === AgentHubComposerDock)!;
      renderWithHarness(dockHarness, DockFn, dockElBob.props as unknown as AgentHubComposerDockProps);

      resolveRetryAlice(true);
      await retryPromiseAlice;
      await Promise.resolve();

      const rerenderedDockBob = renderWithHarness(dockHarness, DockFn, dockElBob.props as unknown as AgentHubComposerDockProps);
      const composerBob = findElement(rerenderedDockBob, (el) => typeof el.props.promptDraft === 'string')!;
      expect(composerBob.props.promptDraft).toBe(sameText);
      expect(readSessionDraft(keyABob)).toBe(sameText);

      // 3) Same session & same account: delayed receipt clears matching draft, but preserves user-edited draft
      writeSessionDraft(keyAAlice, sameText);
      unmountHarness(dockHarness);
      dockHarness = createHarness();
      let resolveRetrySame!: (ok: boolean) => void;
      const retryPromiseSame = new Promise<boolean>((resolve) => { resolveRetrySame = resolve; });
      const stageTreeSame = renderWithHarness(stageHarness, StageFn, {
        agentHub: mkHub(sessionA, scopeAlice, () => retryPromiseSame, sameText),
        session: sessionA,
        isMobile: false,
      });
      const dockElSame = findElement(stageTreeSame, (el) => el.type === AgentHubComposerDock)!;
      renderWithHarness(dockHarness, DockFn, dockElSame.props as unknown as AgentHubComposerDockProps);
      const retryCardSame = findElement(stageTreeSame, (el) => typeof el.props.onRetryOptimistic === 'function')!;
      (retryCardSame.props.onRetryOptimistic as (id: string) => void)('opt_hub_a');

      resolveRetrySame(true);
      await retryPromiseSame;
      await Promise.resolve();

      const clearedDock = renderWithHarness(dockHarness, DockFn, dockElSame.props as unknown as AgentHubComposerDockProps);
      const clearedComposer = findElement(clearedDock, (el) => typeof el.props.promptDraft === 'string')!;
      expect(clearedComposer.props.promptDraft).toBe('');
      expect(readSessionDraft(keyAAlice)).toBe('');

      // 4) Same session & same account, user edits draft before delayed receipt resolves -> edited draft preserved
      writeSessionDraft(keyAAlice, sameText);
      unmountHarness(dockHarness);
      dockHarness = createHarness();
      let resolveRetryEdited!: (ok: boolean) => void;
      const retryPromiseEdited = new Promise<boolean>((resolve) => { resolveRetryEdited = resolve; });
      const stageTreeEdited = renderWithHarness(stageHarness, StageFn, {
        agentHub: mkHub(sessionA, scopeAlice, () => retryPromiseEdited, sameText),
        session: sessionA,
        isMobile: false,
      });
      const dockElEdited = findElement(stageTreeEdited, (el) => el.type === AgentHubComposerDock)!;
      const renderedDockEdited = renderWithHarness(dockHarness, DockFn, dockElEdited.props as unknown as AgentHubComposerDockProps);
      const retryCardEdited = findElement(stageTreeEdited, (el) => typeof el.props.onRetryOptimistic === 'function')!;
      (retryCardEdited.props.onRetryOptimistic as (id: string) => void)('opt_hub_a');

      const composerEdited = findElement(renderedDockEdited, (el) => typeof el.props.onPromptDraftChange === 'function')!;
      (composerEdited.props.onPromptDraftChange as (next: string) => void)('用户修改后的新草稿');
      renderWithHarness(dockHarness, DockFn, dockElEdited.props as unknown as AgentHubComposerDockProps);

      resolveRetryEdited(true);
      await retryPromiseEdited;
      await Promise.resolve();

      const preservedDock = renderWithHarness(dockHarness, DockFn, dockElEdited.props as unknown as AgentHubComposerDockProps);
      const preservedComposer = findElement(preservedDock, (el) => typeof el.props.promptDraft === 'string')!;
      expect(preservedComposer.props.promptDraft).toBe('用户修改后的新草稿');
    } finally {
      unmountHarness(dockHarness);
      unmountHarness(stageHarness);
      vi.unstubAllGlobals();
    }
  });
});
