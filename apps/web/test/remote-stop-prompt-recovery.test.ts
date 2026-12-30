import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { promptWithReceipt } from '../src/lib/remoteCommandRetry';
import type { AgentHubControlPhase, OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { createTimerBag } from '../src/state/ephemeralStores';
import { createPromptCancelRegistry, settleCancelledOptimisticPrompt } from '../src/state/remotePromptCancel';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

const hookRuntime = vi.hoisted(() => {
  type EffectSlot = { deps?: unknown[]; cleanup?: void | (() => void) };
  let slots: unknown[] = [];
  let cursor = 0;
  let pendingEffects: Array<() => void> = [];
  let onStateChange: (() => void) | null = null;
  const reset = (changeListener: (() => void) | null = null) => {
    slots = [];
    cursor = 0;
    pendingEffects = [];
    onStateChange = changeListener;
  };
  const beginRender = () => {
    cursor = 0;
    pendingEffects = [];
  };
  const flushEffects = () => {
    const queue = pendingEffects;
    pendingEffects = [];
    for (const run of queue) run();
  };
  return {
    reset,
    beginRender,
    flushEffects,
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = cursor++;
      if (!(idx in slots)) {
        slots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = slots[idx] as T;
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        if (!Object.is(prev, resolved)) {
          slots[idx] = resolved;
          onStateChange?.();
        }
      };
      return [slots[idx] as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = cursor++;
      if (!(idx in slots)) slots[idx] = { current: initial };
      return slots[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T): T {
      cursor++;
      return fn;
    },
    useEffect(effect: () => void | (() => void), deps?: unknown[]) {
      const idx = cursor++;
      const prev = slots[idx] as EffectSlot | undefined;
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        pendingEffects.push(() => {
          prev?.cleanup?.();
          slots[idx] = { deps, cleanup: effect() };
        });
      }
    },
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: hookRuntime.useState,
    useRef: hookRuntime.useRef,
    useCallback: hookRuntime.useCallback,
    useEffect: hookRuntime.useEffect,
  };
});

import { useAgentHubActions } from '../src/state/useAgentHubActions';

const THREAD_UUID = '019a1111-2222-7333-8444-555566667777';

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'pc',
    hostGeneration: 'gen-1',
    online: true,
    workspaces: ['/repo'],
    workspaceLabels: {},
    remoteFsSupported: false,
    connectInitialPrompt: true,
    codexSessionControl: true,
    hasFullDiscovery: true,
    candidates: [
      {
        provider: 'codex',
        providerSessionId: THREAD_UUID,
        workspacePath: '/repo',
        resumable: true,
        desktopActive: false,
        executionState: 'idle',
      },
    ],
    ...overrides,
  };
}

function makeCodexSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'pc',
    hubSessionId: 'hub-1',
    providerSessionId: THREAD_UUID,
    title: 'Codex Session',
    agent: 'codex',
    workspacePath: '/repo',
    executionState: 'idle',
    controlConnected: false,
    hostGeneration: 'gen-1',
    online: true,
    currentTurnId: null,
    desktopActive: false,
    ...overrides,
  };
}

function makeIdleSnapshotResponse(session: RemoteSessionInfo, runner: RemoteRunnerInfo) {
  return Response.json({
    runners: [
      {
        runner_id: runner.id,
        host_generation: runner.hostGeneration,
        online: true,
        workspaces: runner.workspaces,
        capabilities: { connect_initial_prompt: true, codex_session_control: true },
        candidates: [
          {
            provider: 'codex',
            provider_session_id: session.providerSessionId,
            workspace_path: session.workspacePath,
            resumable: true,
            desktop_active: false,
            execution_state: 'idle',
          },
        ],
      },
    ],
    sessions: [
      {
        runner_id: session.runnerId,
        hub_session_id: session.hubSessionId,
        provider_session_id: session.providerSessionId,
        agent: 'codex',
        workspace_path: session.workspacePath,
        execution_state: 'idle',
        control_connected: false,
        host_generation: session.hostGeneration,
        online: true,
        current_turn_id: null,
        desktop_active: false,
      },
    ],
  });
}

function mountStatefulAgentHubActions(
  initialSession: RemoteSessionInfo,
  initialRunner: RemoteRunnerInfo = makeRunner(),
  initialPhase: AgentHubControlPhase = 'readonly',
) {
  let activeSession = initialSession;
  const sessionsRef = { current: [initialSession] };
  let prompts: OptimisticRemotePrompt[] = [];
  let controlPhase: AgentHubControlPhase = initialPhase;
  const toasts: string[] = [];
  const navigationEpochRef = { current: 1 };
  const connectionEpochRef = { current: 1 };
  const idempotencyRef = { current: createIdempotencyGuard() };
  const timersRef = { current: createTimerBag() };
  const onToastRef = { current: (msg: string) => { toasts.push(msg); } };
  let actions!: ReturnType<typeof useAgentHubActions>;
  let rendering = false;

  const render = () => {
    if (rendering) return;
    rendering = true;
    try {
      hookRuntime.beginRender();
      actions = useAgentHubActions({
        runners: [initialRunner],
        sessionsRef,
        navigationEpochRef,
        connectionEpochRef,
        activeSession,
        activeRunner: initialRunner,
        canonicalItems: [],
        optimisticPrompts: prompts,
        setOptimisticPrompts: (updater) => {
          prompts = typeof updater === 'function' ? updater(prompts) : updater;
          render();
        },
        setSessions: (updater) => {
          sessionsRef.current = typeof updater === 'function' ? updater(sessionsRef.current) : updater;
          activeSession = sessionsRef.current.find(
            (s) => s.runnerId === activeSession.runnerId && s.hubSessionId === activeSession.hubSessionId,
          ) ?? activeSession;
          render();
        },
        setActiveTarget: vi.fn(),
        setControlPhase: (updater) => {
          controlPhase = typeof updater === 'function' ? updater(controlPhase) : updater;
        },
        setGlobalApprovals: vi.fn(),
        setGlobalQuestions: vi.fn(),
        refreshSnapshot: vi.fn(async () => {}),
        refreshActiveHistory: vi.fn(async () => {}),
        idempotencyRef,
        timersRef,
        onToastRef,
      });
    } finally {
      rendering = false;
    }
    hookRuntime.flushEffects();
  };

  hookRuntime.reset(() => render());
  render();

  return {
    getActions: () => actions,
    getSession: () => activeSession,
    setLiveSession: (next: RemoteSessionInfo) => {
      sessionsRef.current = [next];
      activeSession = next;
      render();
    },
    getPrompts: () => prompts,
    updatePrompts: (updater: (prev: OptimisticRemotePrompt[]) => OptimisticRemotePrompt[]) => {
      prompts = updater(prompts);
      render();
    },
    getControlPhase: () => controlPhase,
    getToasts: () => toasts,
    rerender: render,
  };
}

function flushMicrotasks() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

describe('Per-session Stop cancellation for remote prompt recovery', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('unit: PromptCancelRegistry scopes aborts per session and settleCancelledOptimisticPrompt preserves confirmed turns', () => {
    const registry = createPromptCancelRegistry();
    const ctrlA = registry.begin('pc::hub-a');
    const ctrlB = registry.begin('pc::hub-b');

    expect(registry.abort('pc::hub-a')).toBe(true);
    expect(ctrlA.signal.aborted).toBe(true);
    expect(ctrlB.signal.aborted).toBe(false);
    expect(registry.abort('pc::hub-a')).toBe(false);

    // Replacing entry for hub-b and finishing stale controller does not remove the newer controller.
    const ctrlB2 = registry.begin('pc::hub-b');
    registry.finish('pc::hub-b', ctrlB);
    expect(registry.abort('pc::hub-b')).toBe(true);
    expect(ctrlB2.signal.aborted).toBe(true);

    const sending: OptimisticRemotePrompt = {
      id: 'opt_1', runnerId: 'pc', hubSessionId: 'hub-a', text: 'hi', clientCmdId: 'c1', createdAt: 1, status: 'sending',
    };
    const confirmed: OptimisticRemotePrompt = {
      id: 'opt_2', runnerId: 'pc', hubSessionId: 'hub-a', text: 'confirmed', clientCmdId: 'c2', createdAt: 2, status: 'sent', turnId: 'turn-ok',
    };
    expect(settleCancelledOptimisticPrompt([sending, confirmed], 'opt_1', 'c1')).toEqual([confirmed]);
    expect(settleCancelledOptimisticPrompt([confirmed], 'opt_2', 'c2')).toEqual([confirmed]);
  });

  it('1) early Stop before 409 session_not_bound aborts recovery, sends 0 recovery writes, and settles cleanly without toast', async () => {
    const runner = makeRunner();
    const session = makeCodexSession({ controlConnected: false });
    const harness = mountStatefulAgentHubActions(session, runner, 'readonly');

    const actionsSent: string[] = [];
    let snapshotCalls = 0;
    let resolveFirst!: (res: Response) => void;
    let firstCmdId = '';

    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url.includes('/v3/remote/sessions')) {
        snapshotCalls += 1;
        return Promise.resolve(makeIdleSnapshotResponse(session, runner));
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string; command: { action: string } };
      actionsSent.push(body.command.action);
      if (actionsSent.length === 1) {
        firstCmdId = body.client_cmd_id;
        return new Promise<Response>((resolve) => { resolveFirst = resolve; });
      }
      return Promise.resolve(Response.json({
        receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: 'turn-unwanted' } } },
      }));
    }));

    const promptPromise = harness.getActions().sendOptimisticPrompt('do not recover');
    await flushMicrotasks();
    expect(actionsSent).toEqual(['send_prompt']);

    // User clicks Stop before cmd1 receipt returns.
    const stopPromise = harness.getActions().sendSessionCommand({ action: 'interrupt' }, '中断当前轮次');

    resolveFirst(Response.json({
      error: 'session_not_bound',
      client_cmd_id: firstCmdId,
      hub_session_id: session.hubSessionId,
      receipt: { client_cmd_id: firstCmdId, status: 'rejected', code: 'session_not_bound' },
    }, { status: 409 }));

    const [promptOk, stopOk] = await Promise.all([promptPromise, stopPromise]);
    expect(promptOk).toBe(false);
    expect(stopOk).toBe(false);
    expect(actionsSent).toEqual(['send_prompt']);
    expect(snapshotCalls).toBe(0);
    expect(harness.getSession().currentTurnId).toBeNull();
    expect(harness.getControlPhase()).toBe('readonly');
    expect(harness.getPrompts()).toEqual([]);
    expect(harness.getToasts()).toEqual([]);
  });

  it('2) early Stop before 409 session_control_lost with expectedTurnId blocks recovery send_prompt', async () => {
    const runner = makeRunner();
    const session = makeCodexSession({ controlConnected: true, executionState: 'running', currentTurnId: 'turn-1' });
    const harness = mountStatefulAgentHubActions(session, runner, 'controlled');

    const commandPayloads: Array<Record<string, unknown>> = [];
    let snapshotCalls = 0;
    let resolveSteer!: (res: Response) => void;
    let steerCmdId = '';

    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url.includes('/v3/remote/sessions')) {
        snapshotCalls += 1;
        return Promise.resolve(makeIdleSnapshotResponse(session, runner));
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string; command: Record<string, unknown> };
      commandPayloads.push(body.command);
      if (body.command.action === 'send_prompt' && body.command.expected_turn_id === 'turn-1') {
        steerCmdId = body.client_cmd_id;
        return new Promise<Response>((resolve) => { resolveSteer = resolve; });
      }
      return Promise.resolve(Response.json({
        receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted' },
      }));
    }));

    const steerPromise = harness.getActions().sendOptimisticPrompt('steer msg', {
      acquireControl: false,
      expectedTurnId: 'turn-1',
    });
    await flushMicrotasks();

    const stopOk = await harness.getActions().sendSessionCommand({ action: 'interrupt' }, '中断当前轮次');
    expect(stopOk).toBe(true);

    resolveSteer(Response.json({
      error: 'session_control_lost',
      client_cmd_id: steerCmdId,
      hub_session_id: session.hubSessionId,
      receipt: { client_cmd_id: steerCmdId, status: 'rejected', code: 'session_control_lost' },
    }, { status: 409 }));

    expect(await steerPromise).toBe(false);
    expect(snapshotCalls).toBe(0);
    // Only the initial steer send_prompt + interrupt were sent; no recovery send_prompt without expected_turn_id.
    expect(commandPayloads.map((c) => c.action)).toEqual(['send_prompt', 'interrupt']);
    expect(harness.getPrompts()).toEqual([]);
    expect(harness.getToasts()).toEqual([]);
  });

  it('3) Stop during readIdleCodex aborts the in-flight fetch, skips recovery write, sends 0 remote interrupts, and settles controlPhase', async () => {
    for (const controlConnected of [false, true]) {
      const runner = makeRunner();
      const session = makeCodexSession({ controlConnected });
      const harness = mountStatefulAgentHubActions(session, runner, controlConnected ? 'controlled' : 'readonly');

      const actionsSent: string[] = [];
      let capturedSignal: AbortSignal | null | undefined;
      let readIdleStarted!: () => void;
      const readIdleGate = new Promise<void>((resolve) => { readIdleStarted = resolve; });

      vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
        if (url.includes('/v3/remote/sessions')) {
          capturedSignal = init?.signal;
          readIdleStarted();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            }, { once: true });
          });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string; command: { action: string } };
        actionsSent.push(body.command.action);
        return Promise.resolve(Response.json({
          error: 'session_not_bound',
          client_cmd_id: body.client_cmd_id,
          hub_session_id: session.hubSessionId,
          receipt: { client_cmd_id: body.client_cmd_id, status: 'rejected', code: 'session_not_bound' },
        }, { status: 409 }));
      }));

      const promptPromise = harness.getActions().sendOptimisticPrompt('hello during readIdleCodex');
      await readIdleGate;
      expect(capturedSignal?.aborted).toBe(false);

      // start has already left commands; Stop must still cancel readIdleCodex locally without sending remote interrupt.
      const stopOk = await harness.getActions().sendSessionCommand({ action: 'interrupt' }, '中断当前轮次');
      expect(stopOk).toBe(true);
      expect(capturedSignal?.aborted).toBe(true);

      expect(await promptPromise).toBe(false);
      expect(actionsSent).toEqual(['send_prompt']);
      expect(harness.getControlPhase()).toBe(controlConnected ? 'controlled' : 'readonly');
      expect(harness.getPrompts()).toEqual([]);
      expect(harness.getToasts()).toEqual([]);
    }
  });

  it('4) Stop before delayed 202 SSE rejection clears queuedPrompt so SSE rejection does not restart the prompt', async () => {
    const runner = makeRunner();
    const session = makeCodexSession({ controlConnected: false });
    const harness = mountStatefulAgentHubActions(session, runner, 'readonly');

    const actionsSent: string[] = [];
    let snapshotCalls = 0;
    let queuedCmdId = '';

    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url.includes('/v3/remote/sessions')) {
        snapshotCalls += 1;
        return Promise.resolve(makeIdleSnapshotResponse(session, runner));
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string; command: { action: string } };
      actionsSent.push(body.command.action);
      if (body.command.action === 'send_prompt') {
        queuedCmdId = body.client_cmd_id;
        return Promise.resolve(Response.json({
          status: 'queued',
          client_cmd_id: body.client_cmd_id,
          hub_session_id: session.hubSessionId,
        }, { status: 202 }));
      }
      return Promise.resolve(Response.json({
        receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted' },
      }));
    }));

    expect(await harness.getActions().sendOptimisticPrompt('queued prompt')).toBe(true);
    expect(actionsSent).toEqual(['send_prompt']);

    // User clicks Stop after 202 queued, before delayed SSE rejection arrives.
    expect(await harness.getActions().sendSessionCommand({ action: 'interrupt' }, '中断当前轮次')).toBe(true);
    expect(actionsSent).toEqual(['send_prompt', 'interrupt']);

    // Delayed SSE rejection arrives and flips the queued prompt to failed + rejectedByRunner.
    harness.updatePrompts((prev) =>
      prev.map((item) =>
        promptWithReceipt(item, {
          client_cmd_id: queuedCmdId,
          hub_session_id: session.hubSessionId,
          status: 'rejected',
          code: 'session_not_bound',
        }),
      ),
    );
    await flushMicrotasks();

    // Recovery must NOT run.
    expect(snapshotCalls).toBe(0);
    expect(actionsSent).toEqual(['send_prompt', 'interrupt']);
    expect(harness.getSession().currentTurnId).toBeNull();
  });

  it('5) normal early Stop when cmd1 creates a turn (200 accepted or indeterminate with live turn) still dispatches remote interrupt', async () => {
    // 5a: 200 accepted creates turn-live
    {
      const runner = makeRunner();
      const session = makeCodexSession({ controlConnected: false });
      const harness = mountStatefulAgentHubActions(session, runner, 'readonly');
      const actionsSent: string[] = [];
      let resolveFirst!: (res: Response) => void;
      let firstCmdId = '';

      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string; command: { action: string } };
        actionsSent.push(body.command.action);
        if (body.command.action === 'send_prompt') {
          firstCmdId = body.client_cmd_id;
          return new Promise<Response>((resolve) => { resolveFirst = resolve; });
        }
        return Promise.resolve(Response.json({
          receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted' },
        }));
      }));

      const promptPromise = harness.getActions().sendOptimisticPrompt('starts a real turn');
      await flushMicrotasks();
      const stopPromise = harness.getActions().sendSessionCommand({ action: 'interrupt' }, '中断当前轮次');

      resolveFirst(Response.json({
        receipt: { client_cmd_id: firstCmdId, status: 'accepted', result: { turn: { id: 'turn-live' } } },
      }));

      const [promptOk, stopOk] = await Promise.all([promptPromise, stopPromise]);
      expect(promptOk).toBe(true);
      expect(stopOk).toBe(true);
      expect(actionsSent).toEqual(['send_prompt', 'interrupt']);
      expect(harness.getPrompts()[0]).toMatchObject({ status: 'sent', turnId: 'turn-live' });
    }

    // 5b: indeterminate 504 with live SSE turn still allows interrupt via canInterruptAfterStart
    {
      const runner = makeRunner();
      const session = makeCodexSession({ controlConnected: false });
      const harness = mountStatefulAgentHubActions(session, runner, 'readonly');
      const actionsSent: string[] = [];
      let resolveFirst!: (res: Response) => void;

      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string; command: { action: string } };
        actionsSent.push(body.command.action);
        if (body.command.action === 'send_prompt') {
          return new Promise<Response>((resolve) => { resolveFirst = resolve; });
        }
        return Promise.resolve(Response.json({
          receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted' },
        }));
      }));

      const promptPromise = harness.getActions().sendOptimisticPrompt('indeterminate start');
      await flushMicrotasks();
      const stopPromise = harness.getActions().sendSessionCommand({ action: 'interrupt' }, '中断当前轮次');

      // SSE delivers live turn before 504 returns.
      harness.setLiveSession({ ...session, controlConnected: true, executionState: 'running', currentTurnId: 'turn-sse' });
      resolveFirst(Response.json({ error: 'command_outcome_unknown' }, { status: 504 }));

      const [promptOk, stopOk] = await Promise.all([promptPromise, stopPromise]);
      expect(promptOk).toBe(false);
      expect(stopOk).toBe(true);
      expect(actionsSent).toEqual(['send_prompt', 'interrupt']);
    }
  });

  it('6) N=20 behavioral verification: 0/20 unwanted post-Stop turns, 0 duplicates, 0 wrong cancels, 0 dropped Stops', async () => {
    let unwantedTurns = 0;
    let duplicateCommands = 0;
    let wrongCancels = 0;
    let droppedStops = 0;
    let totalWrites = 0;
    const feedbackLatenciesMs: number[] = [];
    const confirmLatenciesMs: number[] = [];
    const drainStart = performance.now();

    for (let i = 0; i < 20; i += 1) {
      const runner = makeRunner();
      const session = makeCodexSession({ hubSessionId: `hub-n20-${i}`, controlConnected: false });
      const harness = mountStatefulAgentHubActions(session, runner, 'readonly');
      const seenCmdIds = new Set<string>();
      const actionsSent: string[] = [];
      let resolveFirst!: (res: Response) => void;
      let firstCmdId = '';

      vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
        if (url.includes('/v3/remote/sessions')) {
          return Promise.resolve(makeIdleSnapshotResponse(session, runner));
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string; command: { action: string } };
        totalWrites += 1;
        if (seenCmdIds.has(body.client_cmd_id)) duplicateCommands += 1;
        seenCmdIds.add(body.client_cmd_id);
        actionsSent.push(body.command.action);
        if (actionsSent.length === 1) {
          firstCmdId = body.client_cmd_id;
          return new Promise<Response>((resolve) => { resolveFirst = resolve; });
        }
        return Promise.resolve(Response.json({
          receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: `turn-unwanted-${i}` } } },
        }));
      }));

      const promptPromise = harness.getActions().sendOptimisticPrompt(`prompt-${i}`);
      await flushMicrotasks();

      const clickT0 = performance.now();
      const stopPromise = harness.getActions().sendSessionCommand({ action: 'interrupt' }, '中断当前轮次');
      feedbackLatenciesMs.push(performance.now() - clickT0);

      resolveFirst(Response.json({
        error: 'session_not_bound',
        client_cmd_id: firstCmdId,
        hub_session_id: session.hubSessionId,
        receipt: { client_cmd_id: firstCmdId, status: 'rejected', code: 'session_not_bound' },
      }, { status: 409 }));

      await Promise.all([promptPromise, stopPromise]);
      confirmLatenciesMs.push(performance.now() - clickT0);

      if (harness.getSession().currentTurnId !== null || actionsSent.length !== 1) unwantedTurns += 1;
      if (harness.getControlPhase() !== 'readonly') droppedStops += 1;
      if (harness.getPrompts().length !== 0) wrongCancels += 1;
    }

    const drainMs = performance.now() - drainStart;
    const writesPerCommand = totalWrites / 20;
    expect(unwantedTurns).toBe(0);
    expect(duplicateCommands).toBe(0);
    expect(wrongCancels).toBe(0);
    expect(droppedStops).toBe(0);
    expect(writesPerCommand).toBe(1);
    expect(feedbackLatenciesMs).toHaveLength(20);
    expect(confirmLatenciesMs).toHaveLength(20);
    expect(drainMs).toBeGreaterThanOrEqual(0);
  });
});
