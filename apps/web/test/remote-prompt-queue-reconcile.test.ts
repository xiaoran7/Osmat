import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ idx: number; create: () => void | (() => void); deps?: unknown[] }>;
};
let activeHarness: HookHarness | null = null;
const depsChanged = (a?: unknown[], b?: unknown[]) =>
  !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: () => (activeHarness ? `id-${activeHarness.cursor++}` : actual.useId()),
    useSyncExternalStore: <T,>(sub: (cb: () => void) => () => void, snap: () => T, serverSnap?: () => T) =>
      (activeHarness ? snap() : actual.useSyncExternalStore(sub, snap, serverSnap)),
    useRef<T>(initial: T) {
      if (!activeHarness) return actual.useRef(initial);
      return (activeHarness.refs[activeHarness.cursor++] ??= { current: initial }) as { current: T };
    },
    useState<T>(initial: T | (() => T)) {
      if (!activeHarness) return actual.useState(initial);
      const h = activeHarness;
      const i = h.cursor++;
      if (!(i in h.states)) h.states[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const set = (next: T | ((p: T) => T)) => {
        h.states[i] = typeof next === 'function' ? (next as (p: T) => T)(h.states[i] as T) : next;
      };
      return [h.states[i] as T, set] as const;
    },
    useMemo<T>(fn: () => T, deps?: unknown[]) {
      if (!activeHarness) return actual.useMemo(fn, deps);
      const i = activeHarness.cursor++;
      const prev = activeHarness.memos[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = fn();
        activeHarness.memos[i] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      if (!activeHarness) return actual.useCallback(fn, deps ?? []);
      const i = activeHarness.cursor++;
      const prev = activeHarness.memos[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        activeHarness.memos[i] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      if (!activeHarness) return actual.useEffect(create, deps);
      activeHarness.pendingEffects.push({ idx: activeHarness.cursor++, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      if (!activeHarness) return actual.useLayoutEffect(create, deps);
      activeHarness.pendingEffects.push({ idx: activeHarness.cursor++, create, deps });
    },
  };
});

import { AgentHubComposer, type AgentHubComposerProps } from '../src/components/AgentHubComposer';
import { AgentHubComposerDock } from '../src/components/AgentHubComposerDock';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import {
  executeRemoteQueueRequest,
  remoteQueuePath,
  useRemotePromptQueue,
  type RemoteQueueEntry,
  type RemoteQueueScope,
} from '../src/state/useRemotePromptQueue';

const target = { runnerId: 'pc', hubSessionId: 'hub' };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Remote prompt queue indeterminate remove and steer reconciliation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reconciles indeterminate remove via refreshed absence and revision advance', async () => {
    const path = remoteQueuePath(target);
    const key = JSON.stringify(['ep', path]);
    const scope: RemoteQueueScope = { key, revision: '4', loading: false, writing: false };
    let items: RemoteQueueEntry[] = [
      { id: 'q-1', state: 'waiting', command: { text: 'edit me' } },
      { id: 'q-2', state: 'waiting', command: { text: 'keep me' } },
    ];
    const toasts: string[] = [];

    let serverRev = '4';
    let serverItems: RemoteQueueEntry[] = [...items];
    let commitWrite = true;

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string; id?: string };
      if (payload.action === 'list') {
        return jsonResponse({ revision: serverRev, items: serverItems });
      }
      if (payload.action === 'remove' && payload.id) {
        if (commitWrite) {
          serverRev = String(Number(serverRev) + 1);
          serverItems = serverItems.filter(item => item.id !== payload.id);
        }
        throw new Error('network_timeout');
      }
      return jsonResponse({ revision: serverRev, items: serverItems });
    }));

    const submit = (body: Parameters<typeof executeRemoteQueueRequest>[2]) =>
      executeRemoteQueueRequest(path, scope, body, {
        isCurrentScope: () => true,
        onSnapshot: (next) => { items = next; },
        toast: (msg) => { toasts.push(msg); },
      });

    expect(await submit({ action: 'remove', id: 'q-1' })).toBe(true);
    expect(scope.revision).toBe('5');
    expect(items.map(i => i.id)).toEqual(['q-2']);
    expect(toasts).toEqual([]);

    commitWrite = false;
    expect(await submit({ action: 'remove', id: 'q-2' })).toBe(false);
    expect(scope.revision).toBe('5');
    expect(items.map(i => i.id)).toEqual(['q-2']);
    expect(toasts).toEqual(['未能确认队列变更，请检查连接后重试']);

    // Initial undefined revision also reconciles remove when refreshed list confirms absence
    const freshScope: RemoteQueueScope = { key, revision: undefined, loading: false, writing: false };
    commitWrite = true;
    toasts.length = 0;
    const freshOk = await executeRemoteQueueRequest(path, freshScope, { action: 'remove', id: 'q-2' }, {
      isCurrentScope: () => true,
      onSnapshot: (next) => { items = next; },
      toast: (msg) => { toasts.push(msg); },
    });
    expect(freshOk).toBe(true);
    expect(freshScope.revision).toBe('6');
    expect(items).toEqual([]);
    expect(toasts).toEqual([]);
  });

  it('keeps indeterminate steer unknown when item disappears due to concurrent deletion or normal consumption', async () => {
    const path = remoteQueuePath(target);
    const key = JSON.stringify(['ep', path]);
    const scope: RemoteQueueScope = { key, revision: '4', loading: false, writing: false };
    let items: RemoteQueueEntry[] = [
      { id: 'q-del', state: 'waiting', command: { text: 'deleted elsewhere' } },
      { id: 'q-consumed', state: 'waiting', command: { text: 'consumed as new turn' } },
      { id: 'q-unrev', state: 'waiting', command: { text: 'unknown revision delete' } },
    ];
    const toasts: string[] = [];
    const detailUrls: string[] = [];

    let serverRev = '4';
    let serverItems: RemoteQueueEntry[] = [...items];
    let serverCommands: Array<Record<string, unknown>> = [];

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') {
        detailUrls.push(url);
        return jsonResponse({ binding: null, cursor: 10, commands: serverCommands });
      }
      const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string; id?: string; turn?: string };
      if (payload.action === 'list') {
        return jsonResponse({ revision: serverRev, items: serverItems });
      }
      if (payload.action === 'steer' && payload.id) {
        serverRev = String(Number(serverRev) + 1);
        serverItems = serverItems.filter(item => item.id !== payload.id);
        throw new Error('network_timeout');
      }
      return jsonResponse({ revision: serverRev, items: serverItems });
    }));

    const submit = (body: Parameters<typeof executeRemoteQueueRequest>[2], targetScope = scope) =>
      executeRemoteQueueRequest(path, targetScope, body, {
        isCurrentScope: () => true,
        onSnapshot: (next) => { items = next; },
        toast: (msg) => { toasts.push(msg); },
      });

    // 1. Concurrent deletion by another client: item disappears and revision advances, but no steer receipt exists
    expect(await submit({ action: 'steer', id: 'q-del', turn: 'turn-1' })).toBe(false);
    expect(scope.revision).toBe('5');
    expect(items.map(i => i.id)).toEqual(['q-consumed', 'q-unrev']);
    expect(toasts).toEqual(['未能确认队列变更，请检查连接后重试']);
    expect(detailUrls).toEqual(['/v3/remote/sessions/pc/hub?osmat_gateway=1']);

    // 2. Normal queue consumption (no expected_turn_id): started a new turn rather than steering turn-1
    toasts.length = 0;
    serverCommands = [{
      command: {
        client_cmd_id: 'q-consumed',
        hub_session_id: 'hub',
        command: { action: 'send_prompt', text: 'consumed as new turn' },
      },
      receipt: { status: 'accepted', result: { turn: { id: 'turn-2' } } },
    }];
    expect(await submit({ action: 'steer', id: 'q-consumed', turn: 'turn-1' })).toBe(false);
    expect(scope.revision).toBe('6');
    expect(toasts).toEqual(['未能确认队列变更，请检查连接后重试']);

    // 3. Unknown initial revision with concurrent deletion also stays unknown
    toasts.length = 0;
    serverCommands = [];
    const unknownRevScope: RemoteQueueScope = { key, revision: undefined, loading: false, writing: false };
    expect(await submit({ action: 'steer', id: 'q-unrev', turn: 'turn-1' }, unknownRevScope)).toBe(false);
    expect(unknownRevScope.revision).toBe('7');
    expect(toasts).toEqual(['未能确认队列变更，请检查连接后重试']);
  });

  it('reconciles indeterminate steer only when attributable acceptance receipt confirms injection into target turn', async () => {
    const path = remoteQueuePath(target);
    const key = JSON.stringify(['ep', path]);
    const scope: RemoteQueueScope = { key, revision: '4', loading: false, writing: false };
    let items: RemoteQueueEntry[] = [
      { id: 'q-steer-ok', state: 'waiting', command: { text: 'steer me now' } },
      { id: 'q-steer-fresh', state: 'waiting', command: { text: 'steer with unknown rev' } },
    ];
    const toasts: string[] = [];

    let serverRev = '4';
    let serverItems: RemoteQueueEntry[] = [...items];
    const serverCommands: Array<Record<string, unknown>> = [];

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResponse({ binding: null, cursor: 12, commands: serverCommands });
      }
      const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string; id?: string; turn?: string };
      if (payload.action === 'list') {
        return jsonResponse({ revision: serverRev, items: serverItems });
      }
      if (payload.action === 'steer' && payload.id && payload.turn) {
        serverRev = String(Number(serverRev) + 1);
        serverItems = serverItems.filter(item => item.id !== payload.id);
        serverCommands.push({
          command: {
            client_cmd_id: payload.id,
            hub_session_id: 'hub',
            command: { action: 'send_prompt', text: 'steer me now', expected_turn_id: payload.turn },
          },
          receipt: { status: 'accepted', result: { turn: { id: payload.turn } } },
        });
        throw new Error('network_timeout');
      }
      return jsonResponse({ revision: serverRev, items: serverItems });
    }));

    expect(await executeRemoteQueueRequest(path, scope, { action: 'steer', id: 'q-steer-ok', turn: 'turn-1' }, {
      isCurrentScope: () => true,
      onSnapshot: (next) => { items = next; },
      toast: (msg) => { toasts.push(msg); },
    })).toBe(true);
    expect(scope.revision).toBe('5');
    expect(items.map(i => i.id)).toEqual(['q-steer-fresh']);
    expect(toasts).toEqual([]);

    // Also succeeds when initial revision was unknown, because acceptance receipt is attributable
    const freshScope: RemoteQueueScope = { key, revision: undefined, loading: false, writing: false };
    expect(await executeRemoteQueueRequest(path, freshScope, { action: 'steer', id: 'q-steer-fresh', turn: 'turn-1' }, {
      isCurrentScope: () => true,
      onSnapshot: (next) => { items = next; },
      toast: (msg) => { toasts.push(msg); },
    })).toBe(true);
    expect(freshScope.revision).toBe('6');
    expect(items).toEqual([]);
    expect(toasts).toEqual([]);
  });
});

describe('Remote prompt queue reconnect sync and composer Send gating', () => {
  afterEach(() => {
    activeHarness = null;
    vi.unstubAllGlobals();
  });

  const runHarness = <T,>(h: HookHarness, render: () => T): T => {
    activeHarness = h;
    h.cursor = 0;
    h.pendingEffects = [];
    try {
      const out = render();
      for (const eff of h.pendingEffects) {
        const prev = h.effects[eff.idx];
        if (!prev || depsChanged(prev.deps, eff.deps)) {
          prev?.cleanup?.();
          const cleanup = eff.create();
          h.effects[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
        }
      }
      return out;
    } finally {
      activeHarness = null;
    }
  };

  it('triggers immediate list refresh on active.online false->true and window online events', async () => {
    const actions: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string };
      actions.push(payload.action);
      return jsonResponse({ revision: `rev-${actions.length}`, items: [] });
    }));
    const winListeners = new Map<string, Set<() => void>>();
    vi.stubGlobal('document', { hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal('window', {
      location: { origin: 'http://localhost', protocol: 'http:', hostname: 'localhost', port: '', pathname: '/', href: 'http://localhost/', search: '' },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      setInterval: vi.fn(() => 1),
      clearInterval: vi.fn(),
      addEventListener: vi.fn((ev: string, fn: () => void) => {
        (winListeners.get(ev) ?? winListeners.set(ev, new Set()).get(ev))!.add(fn);
      }),
      removeEventListener: vi.fn((ev: string, fn: () => void) => {
        winListeners.get(ev)?.delete(fn);
      }),
    });

    const base: RemoteSessionInfo = {
      hubSessionId: 'hub', runnerId: 'pc', title: 'Demo', agent: 'codex', workspacePath: '/repo',
      executionState: 'running', controlConnected: true, hostGeneration: 'g1', online: false, currentTurnId: 'turn-1',
    };
    const h: HookHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
    runHarness(h, () => useRemotePromptQueue('ep', true, base, [], () => {}));
    await vi.waitFor(() => expect(actions).toEqual(['list']));
    await new Promise(r => setTimeout(r, 0));

    // Workstation reconnects while turn is still running (idle stays false)
    runHarness(h, () => useRemotePromptQueue('ep', true, { ...base, online: true }, [], () => {}));
    await vi.waitFor(() => expect(actions).toEqual(['list', 'list']));
    await new Promise(r => setTimeout(r, 0));

    // Browser emits window online event
    for (const fn of winListeners.get('online') ?? []) fn();
    await vi.waitFor(() => expect(actions).toEqual(['list', 'list', 'list']));

    for (const eff of h.effects) eff?.cleanup?.();
  });

  it('gates composer Send button and keyboard submit on queueMutating without blocking while draining an earlier item', () => {
    const session: RemoteSessionInfo = {
      hubSessionId: 'hub', runnerId: 'pc', title: 'Demo', agent: 'codex', workspacePath: '/repo',
      executionState: 'running', controlConnected: true, hostGeneration: 'g1', online: true, currentTurnId: 'turn-1',
    };
    const renderDock = (busy: boolean, items: RemoteQueueEntry[]) => renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {} }, createElement(AgentHubComposerDock, {
        agentHub: {
          startingTurn: false, controlPhase: 'controlled', activeItems: [],
          queue: { items, busy, attachments: [], setAttachments: () => {}, enqueue: async () => true, remove: async () => true, steer: async () => true },
          sendSessionCommand: async () => true,
        } as unknown as AgentHubGlobalStore,
        session, sessionScopeKey: 'ah:pc::hub', runnerLabel: 'pc', modelOptions: [], codexGoal: false, canSendGoalNow: false,
        isMobile: false, isEn: false, isRemoteRunning: true, cmdBusy: false, controlPending: false, browserOnline: true,
        canDeliverNow: false, canEnqueuePrompt: true, canSteer: false, syncDrafts: false, onDispatchPayload: async () => true,
      })),
    );
    expect(renderDock(true, [{ id: 'q1', state: 'sending', command: { text: 'a' } }])).toContain('disabled=""');

    const renderComposer = (queueMutating: boolean, sendingQueued: boolean) => renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {} }, createElement(AgentHubComposer, {
        session, runnerLabel: 'pc', isMobile: false, isEn: false, isRemoteRunning: true, cmdBusy: false, browserOnline: true,
        canDeliverNow: false, canEnqueuePrompt: true, sendingQueued, queueMutating,
        promptDraft: 'next prompt', queuedPrompt: 'draining item', queuedState: 'sending',
        attachments: [], setAttachments: () => {}, onPromptDraftChange: () => {}, onSubmitPrompt: async () => {},
        onInterrupt: () => {}, onFlushQueuedNow: () => {}, onEditQueued: () => {}, onCancelQueued: () => {},
      })),
    );
    const sendBtn = /<button[^>]*class="remote-send-btn"[^>]*>/;
    const stopBtn = /<button[^>]*class="remote-interrupt-btn"[^>]*>/;
    const idleMarkup = renderComposer(false, true);
    expect(idleMarkup.match(sendBtn)?.[0]).not.toContain('disabled');
    expect(idleMarkup).not.toMatch(stopBtn);
    const mutatingMarkup = renderComposer(true, true);
    expect(mutatingMarkup.match(sendBtn)?.[0]).toContain('disabled=""');
    expect(mutatingMarkup).not.toMatch(stopBtn);

    const onSubmitPrompt = vi.fn(async () => {});
    const findNode = (node: unknown, type: string): ReactElement<Record<string, unknown>> | null => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findNode(child, type);
          if (hit) return hit;
        }
        return null;
      }
      const el = node as ReactElement<Record<string, unknown>>;
      return el.type === type ? el : findNode(el.props?.children, type);
    };
    const renderRaw = (queueMutating: boolean) => {
      const h: HookHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
      const Comp = (AgentHubComposer as unknown as { type: (p: AgentHubComposerProps) => ReactElement }).type;
      return runHarness(h, () => Comp({
        session, runnerLabel: 'pc', isMobile: false, isEn: false, isRemoteRunning: true, cmdBusy: false, browserOnline: true,
        canDeliverNow: false, canEnqueuePrompt: true, sendingQueued: true, queueMutating,
        promptDraft: 'keyboard submit', queuedPrompt: 'draining', queuedState: 'sending',
        attachments: [], setAttachments: () => {}, onPromptDraftChange: () => {}, onSubmitPrompt,
        onInterrupt: () => {}, onFlushQueuedNow: () => {}, onEditQueued: () => {}, onCancelQueued: () => {},
      }));
    };
    const enterEvent = {
      key: 'Enter', shiftKey: false, altKey: false, ctrlKey: false, repeat: false,
      preventDefault: vi.fn(), nativeEvent: { isComposing: false },
    };
    (findNode(renderRaw(true), 'textarea')?.props.onKeyDown as (e: unknown) => void)(enterEvent);
    expect(onSubmitPrompt).toHaveBeenCalledTimes(0);
    (findNode(renderRaw(false), 'textarea')?.props.onKeyDown as (e: unknown) => void)(enterEvent);
    expect(onSubmitPrompt).toHaveBeenCalledTimes(1);
  });
});
