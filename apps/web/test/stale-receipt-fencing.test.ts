/**
 * End-to-end behavioral regression tests for `useAgentHubStore` stale SSE receipt fencing:
 * - A replayed SSE `command_receipt` at `cursor <= snapshotCursorRef` still reconciles matching
 *   optimistic prompts by `client_cmd_id`, but MUST NOT apply `receipt.result.binding` or trigger
 *   redundant `refreshActiveHistory` (preserving active Turn 2 `running / turn-2`).
 * - A fresh SSE `command_receipt` at `cursor > snapshotCursorRef` applies its binding and refreshes history.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

type Cleanup = (() => void) | void;
interface EffectSlot { deps?: unknown[]; cleanup?: Cleanup; }

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

const reactHarness = vi.hoisted(() => {
  let states: unknown[] = [];
  let refs: Array<{ current: unknown }> = [];
  let memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  let effects: EffectSlot[] = [];
  let pendingEffects: Array<{ idx: number; fn: () => Cleanup; deps?: unknown[] }> = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  let renderFn: (() => unknown) | null = null;
  let renderScheduled = false;
  let latestResult: unknown = null;

  const flushEffects = () => {
    const batch = pendingEffects;
    pendingEffects = [];
    for (const item of batch) {
      const slot = effects[item.idx];
      if (slot?.cleanup) slot.cleanup();
      effects[item.idx] = { deps: item.deps, cleanup: item.fn() };
    }
  };
  const render = () => {
    renderScheduled = false;
    if (!renderFn) return latestResult;
    stateIdx = 0; refIdx = 0; memoIdx = 0; effectIdx = 0;
    latestResult = renderFn();
    flushEffects();
    return latestResult;
  };
  const scheduleRender = () => {
    if (renderScheduled || !renderFn) return;
    renderScheduled = true;
    queueMicrotask(() => { if (renderScheduled) render(); });
  };
  return {
    reset() {
      for (const slot of effects) if (slot?.cleanup) slot.cleanup();
      states = []; refs = []; memos = []; effects = []; pendingEffects = [];
      renderFn = null; renderScheduled = false; latestResult = null;
    },
    mount<T>(fn: () => T) {
      this.reset();
      renderFn = fn;
      render();
      return { get: () => latestResult as T, rerender: () => render() as T, unmount: () => this.reset() };
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateIdx++;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = states[idx] as T;
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        if (Object.is(prev, resolved)) return;
        states[idx] = resolved;
        scheduleRender();
      };
      return [states[idx] as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refIdx++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]): T {
      const idx = memoIdx++;
      const slot = memos[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        const value = factory();
        memos[idx] = { deps, value };
        return value;
      }
      return slot.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      return this.useMemo(() => fn, deps);
    },
    useEffect(fn: () => Cleanup, deps?: unknown[]) {
      const idx = effectIdx++;
      const slot = effects[idx];
      if (!slot || depsChanged(slot.deps, deps)) pendingEffects.push({ idx, fn, deps });
    },
    useSyncExternalStore<T>(subscribe: (cb: () => void) => () => void, getSnapshot: () => T): T {
      const snap = getSnapshot();
      this.useEffect(() => subscribe(() => scheduleRender()), [subscribe]);
      return snap;
    },
  };
});

const streamSpy = vi.hoisted(() => ({
  onEvent: null as ((env: Record<string, unknown>) => void) | null,
}));

const preloaderSpy = vi.hoisted(() => ({
  resync: vi.fn(), clear: vi.fn(), update: vi.fn(), warm: vi.fn(), accept: vi.fn(),
  waitInFlight: vi.fn(async () => false),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: reactHarness.useState.bind(reactHarness),
    useRef: reactHarness.useRef.bind(reactHarness),
    useMemo: reactHarness.useMemo.bind(reactHarness),
    useCallback: reactHarness.useCallback.bind(reactHarness),
    useEffect: reactHarness.useEffect.bind(reactHarness),
    useLayoutEffect: reactHarness.useEffect.bind(reactHarness),
    useSyncExternalStore: reactHarness.useSyncExternalStore.bind(reactHarness),
    useContext: (ctx: { _currentValue?: unknown }) => ctx._currentValue,
  };
});

vi.mock('../src/state/agentHubPreload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/agentHubPreload')>();
  return { ...actual, createRemotePreloader: () => preloaderSpy };
});

vi.mock('../src/state/agentHubWake', () => ({
  createAgentHubWakeController: () => ({ attach: () => () => {} }),
}));

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    subscribeRemoteStream: (_after: number, onEvent: (env: Record<string, unknown>) => void) => {
      streamSpy.onEvent = onEvent;
      return () => { if (streamSpy.onEvent === onEvent) streamSpy.onEvent = null; };
    },
    reviveRemoteStreams: vi.fn(() => true),
  };
});

import { useAgentHubStore } from '../src/state/useAgentHubStore';

function setupBrowserGlobals() {
  const ls = new Map<string, string>();
  const mockWin = {
    location: { href: 'https://osmat.example.test/', hostname: 'osmat.example.test', protocol: 'https:', origin: 'https://osmat.example.test', port: '', pathname: '/' },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    localStorage: {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => { ls.set(k, v); },
      removeItem: (k: string) => { ls.delete(k); },
    },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 0; },
    cancelAnimationFrame: vi.fn(),
  };
  vi.stubGlobal('window', mockWin);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: vi.fn(), removeEventListener: vi.fn() });
}

describe('useAgentHubStore stale SSE receipt cursor fencing', () => {
  afterEach(() => {
    reactHarness.reset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    streamSpy.onEvent = null;
  });

  async function queueContinue() {
    setupBrowserGlobals();
    const provider = '01234567-1234-4321-9123-123456789abc';
    const hub = 'queued-thread';
    const binding = {
      hub_session_id: hub, workspace_path: '/repo', host_generation: 'gen-1', provider_session_id: provider,
      execution_state: 'failed', control_connected: false, current_turn_id: null,
    };
    const requests: { client_cmd_id: string; command: Record<string, unknown> }[] = [];
    const commands: unknown[] = [];
    const attachment = { media_type: 'text/plain', name: 'note.txt', encoding: 'utf8' as const, data: 'notes' };
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.includes('/commands')) {
        const body = JSON.parse(String(init.body));
        requests.push(body);
        return Response.json({ client_cmd_id: body.client_cmd_id, hub_session_id: hub, status: 'queued' }, { status: 202 });
      }
      if (url.includes('/events')) return Response.json({ cursor: 50, events: [{
        cursor: 50, runner_id: 'pc', payload: { type: 'event', event: { kind: 'history/snapshot', binding, raw: { params: {
          items: [{ id: 'previous', kind: 'message', role: 'user', text: 'previous task' }],
        } } } },
      }] });
      if (url.includes(`/sessions/pc/${hub}`)) return Response.json({ binding, cursor: 50, commands });
      if (url.includes('/sessions')) return Response.json({
        cursor: 50, runners: [{ runner_id: 'pc', online: true, hello: {
          host_generation: 'gen-1', capabilities: { connect_initial_prompt: true },
          discovery: { candidates: [{ provider_session_id: provider, provider: 'codex', desktop_active: false,
            execution_state: 'idle', resumable: true, workspace_path: '/repo' }] },
        } }],
        sessions: requests.length ? [] : [{ runner_id: 'pc', provider: 'codex', online: true, binding }],
      });
      return Response.json({ ok: true });
    });
    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test', hasAgentHubAuth: true,
      initialTarget: { runnerId: 'pc', hubSessionId: hub }, onToast: vi.fn(),
    }));
    await vi.waitFor(() => expect(mounted.get().activeSession?.providerSessionId).toBe(provider));
    expect(await mounted.get().sendOptimisticPrompt('continue', { model: 'test', permissionMode: 'plan', attachments: [attachment] })).toBe(true);
    expect(mounted.get().controlPhase).toBe('readonly');
    const receipt = { client_cmd_id: requests[0]!.client_cmd_id, hub_session_id: hub, status: 'rejected', code: 'session_not_bound' };
    const emit = (fields: Partial<typeof receipt> = {}) => streamSpy.onEvent?.({
      cursor: 51, runner_id: 'pc', payload: { type: 'command_receipt', receipt: { ...receipt, ...fields } },
    });
    return { mounted, requests, commands, attachment, receipt, emit };
  }

  it.each(['stream', 'history'])('recovers a queued prompt once on a matching explicit rejection via %s', async source => {
    const { mounted, requests, commands, receipt, attachment, emit } = await queueContinue();
    if (source === 'stream') emit();
    else {
      commands.push({ command: requests[0], receipt });
      await mounted.get().refreshActiveHistory(true);
    }
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]!.command).toMatchObject({
      action: 'connect', mode: 'take_control',
      initial_prompt: { text: 'continue', model: 'test', permission_mode: 'plan', attachments: [attachment] },
    });
    expect(requests[1]!.client_cmd_id).not.toBe(receipt.client_cmd_id);
    emit();
    emit({ client_cmd_id: requests[1]!.client_cmd_id });
    await vi.waitFor(() => expect(mounted.get().activeItems.filter(item => item.optimisticStatus === 'failed')).toHaveLength(1));
    expect(mounted.get().hasPendingOptimisticPrompt).toBe(false);
    expect(mounted.get().controlPhase).toBe('readonly');
    expect(requests).toHaveLength(2);
  });

  it.each(['accepted', 'indeterminate', 'failed'])('does not resubmit a queued command on %s', async status => {
    const { requests, emit, mounted } = await queueContinue();
    emit({ hub_session_id: 'other' });
    emit({ client_cmd_id: 'not-this-command' });
    emit({ status });
    await vi.waitFor(() => expect(mounted.get().activeItems.some(item =>
      item.optimisticStatus === (status === 'accepted' ? 'sent' : 'failed'))).toBe(true));
    expect(requests).toHaveLength(1);
  });

  it('ignores a queued rejection from the wrong generation or after leaving the conversation', async () => {
    const { requests, commands, receipt, emit, mounted } = await queueContinue();
    commands.push({ command: { ...requests[0], host_generation: 'other' }, receipt });
    await mounted.get().refreshActiveHistory(true);
    expect(mounted.get().activeItems.some(item => item.optimisticStatus === 'sent')).toBe(true);
    mounted.get().clearRemoteTarget();
    emit();
    await vi.waitFor(() => expect(mounted.get().activeSession).toBeNull());
    expect(requests).toHaveLength(1);
  });

  it('does not restart a failed turn when its accepted HTTP receipt arrives after the quota error', async () => {
    setupBrowserGlobals();
    const binding = {
      hub_session_id: 'hub-1', workspace_path: 'ws-1', host_generation: 'gen-1', provider_session_id: 'thread-1',
      execution_state: 'idle', control_connected: true, current_turn_id: null,
    };
    const failure = { cursor: 51, runner_id: 'pc', payload: { type: 'event', event: {
      kind: 'error', hub_session_id: 'hub-1', raw: { params: {
        turnId: 'early', willRetry: false, error: { message: 'Usage limit reached' },
      } },
    } } };
    let acknowledge: (() => void) | undefined;
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.includes('/commands')) {
        const body = JSON.parse(String(init.body));
        await new Promise<void>(resolve => { acknowledge = resolve; });
        return Response.json({ receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: 'early' } } } });
      }
      if (url.includes('/events')) return Response.json({ cursor: acknowledge ? 51 : 50, events: acknowledge ? [failure] : [] });
      if (url.includes('/sessions/pc/hub-1')) return Response.json({ binding, cursor: acknowledge ? 51 : 50, commands: [] });
      if (url.includes('/sessions')) return Response.json({
        cursor: 50, runners: [{ id: 'pc', online: true, host_generation: 'gen-1', workspaces: ['ws-1'] }],
        sessions: [{ runner_id: 'pc', agent: 'codex', binding }],
      });
      return Response.json({ ok: true });
    });
    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test', hasAgentHubAuth: true,
      initialTarget: { runnerId: 'pc', hubSessionId: 'hub-1' }, onToast: vi.fn(),
    }));
    await vi.waitFor(() => expect(mounted.get().activeSession?.controlConnected).toBe(true));
    const sent = mounted.get().sendOptimisticPrompt('first', { acquireControl: true });
    await vi.waitFor(() => expect(acknowledge).toBeTypeOf('function'));
    streamSpy.onEvent?.(failure);
    await mounted.get().refreshActiveHistory(true);
    await vi.waitFor(() => expect(mounted.get().activeItems.map(item => item.id)).toContain('err:early'));
    acknowledge!();
    expect(await sent).toBe(true);
    await vi.waitFor(() => expect(mounted.get().hasPendingOptimisticPrompt).toBe(false));
    expect(mounted.get().activeSession?.currentTurnId).toBeNull();
    expect(mounted.get().activeSession?.executionState).not.toBe('running');
    expect(mounted.get().activeItems.map(item => item.text)).toEqual(['first', 'Usage limit reached']);
  });

  it('gates replayed receipt bindings and history refresh behind snapshotCursorRef while still clearing matching optimistic prompts', async () => {
    setupBrowserGlobals();
    let historyFetchCount = 0;
    let postedClientCmdId = '';
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.includes('/commands')) {
        const body = JSON.parse(String(init.body ?? '{}')) as { client_cmd_id?: string };
        postedClientCmdId = body.client_cmd_id ?? '';
        return Response.json({ error: 'gateway_timeout' }, { status: 504 });
      }
      if (url.includes('/v3/remote/sessions/pc/hub-1')) {
        historyFetchCount += 1;
        return Response.json({ binding: null, cursor: 50, events: [], commands: [] });
      }
      if (url.includes('/v3/remote/sessions')) {
        return Response.json({
          configured: true,
          cursor: 50,
          runners: [{
            id: 'pc', device_name: 'PC', online: true, host_generation: 'gen-1',
            workspaces: ['ws-1'], workspace_labels: { 'ws-1': 'Repo' },
          }],
          sessions: [{
            runner_id: 'pc',
            title: 'Turn 2 Active',
            agent: 'codex',
            binding: {
              hub_session_id: 'hub-1', workspace_path: 'ws-1', host_generation: 'gen-1',
              execution_state: 'running', control_connected: true, current_turn_id: 'turn-2',
            },
          }],
        });
      }
      return Response.json({ ok: true });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      initialTarget: { runnerId: 'pc', hubSessionId: 'hub-1' },
      onToast: vi.fn(),
    }));

    await vi.waitFor(() => {
      expect(mounted.get().sessions[0]?.currentTurnId).toBe('turn-2');
      expect(streamSpy.onEvent).toBeTypeOf('function');
    });

    // Queue a prompt whose HTTP response timed out (504 -> failed optimistic entry keyed by `clientCmdId`)
    await mounted.get().sendOptimisticPrompt('turn 1 replay check', { acquireControl: true });
    await vi.waitFor(() => {
      expect(postedClientCmdId).not.toBe('');
      expect(mounted.get().activeItems.some((item) => item.text === 'turn 1 replay check' && item.optimisticStatus === 'failed')).toBe(true);
    });
    const historyBeforeStale = historyFetchCount;

    // Emit a replayed SSE command_receipt at cursor 30 (<= snapshotCursorRef 50) carrying Turn 1 idle binding
    streamSpy.onEvent?.({
      cursor: 30,
      runner_id: 'pc',
      payload: {
        type: 'command_receipt',
        receipt: {
          client_cmd_id: postedClientCmdId,
          status: 'accepted',
          hub_session_id: 'hub-1',
          result: {
            turn: { id: 'turn-1' },
            binding: {
              hub_session_id: 'hub-1',
              execution_state: 'idle',
              control_connected: false,
              current_turn_id: null,
            },
          },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    mounted.rerender();

    // Turn 2 MUST remain running / turn-2, no redundant history reload, while optimistic prompt reconciled to sent
    expect(mounted.get().sessions[0]).toMatchObject({
      executionState: 'running',
      currentTurnId: 'turn-2',
      controlConnected: true,
    });
    expect(historyFetchCount).toBe(historyBeforeStale);
    expect(mounted.get().activeItems.some((item) => item.text === 'turn 1 replay check' && item.optimisticStatus === 'sent')).toBe(true);

    // Now emit a fresh receipt at cursor 51 (> snapshotCursorRef 50) -> MUST apply binding and refresh history
    streamSpy.onEvent?.({
      cursor: 51,
      runner_id: 'pc',
      payload: {
        type: 'command_receipt',
        receipt: {
          client_cmd_id: 'cmd-fresh-2',
          status: 'accepted',
          hub_session_id: 'hub-1',
          result: {
            turn: { id: 'turn-2' },
            binding: {
              hub_session_id: 'hub-1',
              execution_state: 'idle',
              control_connected: false,
              current_turn_id: null,
            },
          },
        },
      },
    });
    await vi.waitFor(() => {
      expect(mounted.get().sessions[0]).toMatchObject({
        executionState: 'idle',
        currentTurnId: null,
        controlConnected: false,
      });
      expect(historyFetchCount).toBeGreaterThan(historyBeforeStale);
    });
  });
});
