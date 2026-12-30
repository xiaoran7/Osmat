/**
 * Behavioral regression tests for preserving preview-bound hub session IDs
 * in `ContextSubagentsPanel` and `readSubagentPreviewWithSession`.
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { hookState, resetHooks } = vi.hoisted(() => {
  type Cleanup = (() => void) | void;
  const states: Array<{ value: unknown; setter: (next: unknown) => void }> = [];
  const refs: Array<{ current: unknown }> = [];
  const memos: Array<{ value: unknown; deps: unknown[] | undefined }> = [];
  const effects: Array<{ deps: unknown[] | undefined; cleanup?: Cleanup }> = [];
  let sIdx = 0;
  let rIdx = 0;
  let mIdx = 0;
  let eIdx = 0;

  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined) => {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true;
    return false;
  };

  return {
    hookState: {
      states,
      refs,
      memos,
      effects,
      depsChanged,
      beginRender: () => { sIdx = 0; rIdx = 0; mIdx = 0; eIdx = 0; },
      nextState: () => sIdx++,
      nextRef: () => rIdx++,
      nextMemo: () => mIdx++,
      nextEffect: () => eIdx++,
      unmount: () => {
        for (const eff of effects) {
          if (typeof eff.cleanup === 'function') eff.cleanup();
          eff.cleanup = undefined;
        }
      },
    },
    resetHooks: () => {
      for (const eff of effects) {
        if (typeof eff.cleanup === 'function') eff.cleanup();
      }
      states.length = 0;
      refs.length = 0;
      memos.length = 0;
      effects.length = 0;
      sIdx = 0; rIdx = 0; mIdx = 0; eIdx = 0;
    },
  };
});

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const runEffect = (fn: () => (() => void) | void, deps?: unknown[]) => {
    const idx = hookState.nextEffect();
    const prev = hookState.effects[idx];
    if (!prev || hookState.depsChanged(prev.deps, deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      const cleanup = fn();
      hookState.effects[idx] = { deps, cleanup };
    }
  };
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => {
      const idx = hookState.nextState();
      if (!hookState.states[idx]) {
        const initVal = typeof initial === 'function' ? (initial as () => T)() : initial;
        const slot = {
          value: initVal as unknown,
          setter: (updater: unknown) => {
            slot.value = typeof updater === 'function'
              ? (updater as (prev: unknown) => unknown)(slot.value)
              : updater;
          },
        };
        hookState.states[idx] = slot;
      }
      return [hookState.states[idx]!.value as T, hookState.states[idx]!.setter] as const;
    },
    useRef: <T>(initial: T) => {
      const idx = hookState.nextRef();
      if (!hookState.refs[idx]) hookState.refs[idx] = { current: initial };
      return hookState.refs[idx] as { current: T };
    },
    useMemo: <T>(factory: () => T, deps?: unknown[]) => {
      const idx = hookState.nextMemo();
      const prev = hookState.memos[idx];
      if (!prev || hookState.depsChanged(prev.deps, deps)) {
        const value = factory();
        hookState.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useEffect: runEffect,
    useLayoutEffect: runEffect,
  };
});

import {
  foldRemoteEvents,
  type RemoteDiscoveryCandidate,
  type RemoteEventEnvelope,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
  type RemoteTranscriptItem,
} from '../src/lib/agenthubRemoteClient';
import type { AgentHubSidebarSubItem } from '../src/lib/agenthubSessionTree';
import {
  ContextSubagentsPanel,
  readSubagentPreview,
  readSubagentPreviewWithSession,
} from '../src/components/ContextSubagentsPanel';
import { consumeTopOverlayBack } from '../src/components/Primitives';
import {
  cachePreparedTranscript,
  clearCachedRemoteSessionEvents,
  setCachedRemoteSessionEvents,
} from '../src/state/agentHubPreload';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

type AnyEl = ReactElement<Record<string, unknown>>;

const RUNNER_ID = 'desk-1';
const WORKSPACE = 'ws-subagent-test';
const PARENT_PROVIDER_ID = 'codex-parent-1';
const CHILD_PROVIDER_ID = 'codex-child-1';

function makeRunner(hostGeneration = 'gen-1', extra?: Partial<RemoteRunnerInfo>): RemoteRunnerInfo {
  const parentCandidate: RemoteDiscoveryCandidate = {
    provider: 'codex',
    providerSessionId: PARENT_PROVIDER_ID,
    title: 'Parent Task',
    workspacePath: WORKSPACE,
    executionState: 'idle',
    lastActivityAtMs: 5_000,
    subagents: [
      {
        id: 'sub-1',
        providerSessionId: CHILD_PROVIDER_ID,
        title: 'Research Worker',
        executionState: 'idle',
        lastActivityAtMs: 5_100,
      },
    ],
  };
  const childCandidate: RemoteDiscoveryCandidate = {
    provider: 'codex',
    providerSessionId: CHILD_PROVIDER_ID,
    parentProviderSessionId: PARENT_PROVIDER_ID,
    title: 'Research Worker',
    workspacePath: WORKSPACE,
    executionState: 'idle',
    lastActivityAtMs: 5_100,
  };
  return {
    id: RUNNER_ID,
    deviceName: 'Workstation 1',
    online: true,
    hostGeneration,
    universalPreview: true,
    hasFullDiscovery: true,
    workspaces: [WORKSPACE],
    candidates: [parentCandidate, childCandidate],
    ...extra,
  };
}

function makeHub(overrides?: Partial<AgentHubGlobalStore>): AgentHubGlobalStore {
  return {
    runners: [makeRunner()],
    sessions: [],
    activeSession: null,
    activeItems: [],
    browserOnline: true,
    fromCache: false,
    pendingCountForSession: () => 0,
    ...overrides,
  } as unknown as AgentHubGlobalStore;
}

function makeEvent(cursor: number, hubSessionId: string, text: string): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind: 'item/completed',
        hub_session_id: hubSessionId,
        raw: {
          params: {
            turnId: `turn-${cursor}`,
            item: { type: 'agentMessage', id: `msg-${cursor}`, text, phase: 'final_answer' },
          },
        },
      },
    },
  };
}

function makeDetail(hubSessionId: string, hostGeneration = 'gen-1', cursor = 10) {
  return {
    provider: 'codex',
    cursor,
    replay_epoch: 'epoch-1',
    commands: [],
    resume: { transcript: null, approvals: null },
    binding: {
      hub_session_id: hubSessionId,
      provider_session_id: CHILD_PROVIDER_ID,
      execution_state: 'idle',
      control_connected: true,
      current_turn_id: null,
      workspace_path: WORKSPACE,
      host_generation: hostGeneration,
    },
  };
}

function installBrowserStubs() {
  const storage = new Map<string, string>();
  const localStorageStub = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, String(v)); },
    removeItem: (k: string) => { storage.delete(k); },
    clear: () => { storage.clear(); },
  };
  vi.stubGlobal('localStorage', localStorageStub);
  vi.stubGlobal('window', {
    localStorage: localStorageStub,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    location: { origin: 'https://osmat.test', href: 'https://osmat.test/', protocol: 'https:', port: '', hostname: 'osmat.test', pathname: '/' },
  });
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
}

function collectElements(node: ReactNode, predicate: (el: AnyEl) => boolean, out: AnyEl[] = []): AnyEl[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as AnyEl;
  if (predicate(el)) out.push(el);
  collectElements(el.props.children as ReactNode, predicate, out);
  return out;
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement(node)) return textOf((node as AnyEl).props.children as ReactNode);
  return '';
}

function renderPanel(props: Parameters<typeof ContextSubagentsPanel>[0]) {
  hookState.beginRender();
  return ContextSubagentsPanel(props);
}

function findButtonByText(tree: ReactNode, label: string) {
  return collectElements(tree, el => el.type === 'button' && textOf(el).includes(label))[0];
}

function findButtonByAriaLabel(tree: ReactNode, label: string) {
  return collectElements(tree, el => el.type === 'button' && el.props['aria-label'] === label)[0];
}

function findSubrowButton(tree: ReactNode) {
  return collectElements(
    tree,
    el => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('ah-tree-subrow'),
  )[0];
}

async function flushMicrotasks() {
  for (let i = 0; i < 4; i++) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

describe('ContextSubagentsPanel preview-bound session preservation', () => {
  beforeEach(() => {
    resetHooks();
    clearCachedRemoteSessionEvents();
    installBrowserStubs();
    while (consumeTopOverlayBack()) { /* drain overlay stack */ }
  });

  afterEach(() => {
    hookState.unmount();
    vi.unstubAllGlobals();
    clearCachedRemoteSessionEvents();
    while (consumeTopOverlayBack()) { /* drain overlay stack */ }
  });

  it('returns { items, session } from readSubagentPreviewWithSession only after readSyncedTranscript validates and keeps readSubagentPreview backward-compatible', async () => {
    const hub = makeHub();
    const child = {
      runnerId: RUNNER_ID,
      providerSessionId: CHILD_PROVIDER_ID,
      canOpen: true,
      candidate: {
        provider: 'codex',
        providerSessionId: CHILD_PROVIDER_ID,
        title: 'Research Worker',
        workspacePath: WORKSPACE,
      },
    } as AgentHubSidebarSubItem;

    let detailHubId = 'hub-preview-1';
    const commands: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (init?.body) {
        const body = JSON.parse(String(init.body));
        commands.push(body.command);
        return Response.json({
          hub_session_id: 'hub-preview-1',
          receipt: {
            client_cmd_id: body.client_cmd_id,
            status: 'accepted',
            result: {
              binding: {
                hub_session_id: 'hub-preview-1',
                provider_session_id: CHILD_PROVIDER_ID,
                host_generation: 'gen-1',
              },
            },
          },
        });
      }
      if (String(input).includes('/sessions/')) {
        return Response.json(makeDetail(detailHubId, 'gen-1', 10));
      }
      return Response.json({
        cursor: 10,
        has_more: false,
        events: [makeEvent(10, 'hub-preview-1', 'Verified preview output')],
      });
    }));

    const controller = new AbortController();
    const withSession = await readSubagentPreviewWithSession(hub, child, controller.signal);
    expect(withSession?.session.hubSessionId).toBe('hub-preview-1');
    expect(withSession?.session.hostGeneration).toBe('gen-1');
    expect(withSession?.items.map(item => item.text)).toEqual(['Verified preview output']);
    expect(commands).toHaveLength(1);

    const compatItems = await readSubagentPreview(hub, child, controller.signal);
    expect(compatItems?.map(item => item.text)).toEqual(['Verified preview output']);

    // Binding mismatch during readSyncedTranscript must return undefined (no session returned)
    detailHubId = 'hub-replaced-elsewhere';
    expect(await readSubagentPreviewWithSession(hub, child, controller.signal)).toBeUndefined();
  });

  it('exposes Open full session immediately after previewing an unbound candidate and skips duplicate connect on refresh or reopen', async () => {
    const hub = makeHub();
    const onOpenSession = vi.fn();
    let connectCount = 0;
    let messageSeq = 1;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (init?.body) {
        connectCount++;
        const body = JSON.parse(String(init.body));
        return Response.json({
          hub_session_id: 'hub-bound-cand-1',
          receipt: {
            client_cmd_id: body.client_cmd_id,
            status: 'accepted',
            result: {
              binding: {
                hub_session_id: 'hub-bound-cand-1',
                provider_session_id: CHILD_PROVIDER_ID,
                host_generation: 'gen-1',
              },
            },
          },
        });
      }
      if (String(input).includes('/sessions/')) {
        return Response.json(makeDetail('hub-bound-cand-1', 'gen-1', messageSeq));
      }
      const seq = messageSeq++;
      return Response.json({
        cursor: seq,
        has_more: false,
        events: [makeEvent(seq, 'hub-bound-cand-1', `Snapshot ${seq}`)],
      });
    }));

    const parentKey = `${RUNNER_ID}/${PARENT_PROVIDER_ID}`;
    const listTree = renderPanel({ hub, parentKey, isEn: true, onOpenSession });
    const rowBtn = findSubrowButton(listTree);
    expect(rowBtn).toBeDefined();

    // 1. Open preview for unbound candidate
    (rowBtn!.props.onClick as () => void)();
    await flushMicrotasks();

    const previewTree = renderPanel({ hub, parentKey, isEn: true, onOpenSession });
    const openBtn = findButtonByText(previewTree, 'Open full session');
    expect(openBtn).toBeDefined();
    expect(connectCount).toBe(1);

    // Clicking Open full session passes the preview-bound hubSessionId
    (openBtn!.props.onClick as () => void)();
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession).toHaveBeenCalledWith(RUNNER_ID, 'hub-bound-cand-1');

    // 2. Refresh preview: must reuse remembered session without sending another connect
    const refreshBtn = findButtonByAriaLabel(previewTree, 'Refresh preview');
    expect(refreshBtn).toBeDefined();
    (refreshBtn!.props.onClick as () => void)();
    await flushMicrotasks();

    const refreshedTree = renderPanel({ hub, parentKey, isEn: true, onOpenSession });
    expect(connectCount).toBe(1);
    expect(findButtonByText(refreshedTree, 'Open full session')).toBeDefined();

    // 3. Navigate back to list and reopen: reuses currentHistory(session) cached items & skips connect
    const cachedEvents = [makeEvent(99, 'hub-bound-cand-1', 'Cached transcript line')];
    const cachedCommands: never[] = [];
    setCachedRemoteSessionEvents(
      RUNNER_ID,
      'hub-bound-cand-1',
      cachedEvents,
      99,
      {
        commands: cachedCommands,
        bindingSnapshot: makeDetail('hub-bound-cand-1', 'gen-1', 99),
      },
    );
    cachePreparedTranscript(
      RUNNER_ID,
      'hub-bound-cand-1',
      cachedEvents,
      cachedCommands,
      null,
      foldRemoteEvents(cachedEvents, 'hub-bound-cand-1', cachedCommands),
    );
    expect(consumeTopOverlayBack()).toBe(true);
    const backListTree = renderPanel({ hub, parentKey, isEn: true, onOpenSession });
    const reopenRow = findSubrowButton(backListTree);
    expect(reopenRow).toBeDefined();

    let resolveSecondFetch!: () => void;
    const pendingEvents = new Promise<void>(resolve => { resolveSecondFetch = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (init?.body) {
        connectCount++;
        return Response.json({ error: 'unexpected connect' }, { status: 500 });
      }
      if (String(input).includes('/sessions/')) {
        await pendingEvents;
        return Response.json(makeDetail('hub-bound-cand-1', 'gen-1', 100));
      }
      return Response.json({
        cursor: 100,
        has_more: false,
        events: [makeEvent(100, 'hub-bound-cand-1', 'Fresh after reopen')],
      });
    }));

    (reopenRow!.props.onClick as () => void)();
    const loadingTree = renderPanel({ hub, parentKey, isEn: true, onOpenSession });
    // Cached items from currentHistory(rememberedSession) are shown immediately while loading
    const markdownViews = collectElements(loadingTree, el => el.props.content === 'Cached transcript line');
    expect(markdownViews).toHaveLength(1);
    expect(findButtonByText(loadingTree, 'Open full session')).toBeDefined();

    resolveSecondFetch();
    await flushMicrotasks();
    expect(connectCount).toBe(1);

    // 4. When hub.activeSession matches the preview-bound hubSessionId, isActive uses hub.activeItems
    const activeItems: RemoteTranscriptItem[] = [
      { id: 'live-1', kind: 'assistant', text: 'Live active stream', ts: 1 } as RemoteTranscriptItem,
    ];
    const activeHub = makeHub({
      activeSession: {
        runnerId: RUNNER_ID,
        hubSessionId: 'hub-bound-cand-1',
      } as RemoteSessionInfo,
      activeItems,
    });
    const activeTree = renderPanel({ hub: activeHub, parentKey, isEn: true, onOpenSession });
    expect(collectElements(activeTree, el => el.props.content === 'Live active stream')).toHaveLength(1);
  });

  it('ignores remembered sessions after hostGeneration changes and evicts replaced bindings on refresh failure', async () => {
    let currentGen = 'gen-1';
    let resolvedHubId = 'hub-gen1';
    let detailHubId = 'hub-gen1';
    let connectCount = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (init?.body) {
        connectCount++;
        const body = JSON.parse(String(init.body));
        return Response.json({
          hub_session_id: resolvedHubId,
          receipt: {
            client_cmd_id: body.client_cmd_id,
            status: 'accepted',
            result: {
              binding: {
                hub_session_id: resolvedHubId,
                provider_session_id: CHILD_PROVIDER_ID,
                host_generation: currentGen,
              },
            },
          },
        });
      }
      if (String(input).includes('/sessions/')) {
        return Response.json(makeDetail(detailHubId, currentGen, 1));
      }
      return Response.json({
        cursor: 1,
        has_more: false,
        events: [makeEvent(1, resolvedHubId, `Msg for ${resolvedHubId}`)],
      });
    }));

    const parentKey = `${RUNNER_ID}/${PARENT_PROVIDER_ID}`;
    const onOpenSession = vi.fn();
    let hub = makeHub({ runners: [makeRunner(currentGen)] });

    // Initial preview binds hub-gen1
    const listTree = renderPanel({ hub, parentKey, isEn: true, onOpenSession });
    (findSubrowButton(listTree)!.props.onClick as () => void)();
    await flushMicrotasks();
    let previewTree = renderPanel({ hub, parentKey, isEn: true, onOpenSession });
    expect(connectCount).toBe(1);
    expect(findButtonByText(previewTree, 'Open full session')).toBeDefined();

    // Case A: Replaced binding fails readSyncedTranscript validation on refresh -> evicts remembered session
    detailHubId = 'hub-replaced-by-server';
    (findButtonByAriaLabel(previewTree, 'Refresh preview')!.props.onClick as () => void)();
    await flushMicrotasks();
    previewTree = renderPanel({ hub, parentKey, isEn: true, onOpenSession });
    expect(connectCount).toBe(1);
    expect(findButtonByText(previewTree, 'Open full session')).toBeUndefined();

    // Next refresh re-binds cleanly to the new hubSessionId
    resolvedHubId = 'hub-rebound-2';
    detailHubId = 'hub-rebound-2';
    (findButtonByAriaLabel(previewTree, 'Refresh preview')!.props.onClick as () => void)();
    await flushMicrotasks();
    previewTree = renderPanel({ hub, parentKey, isEn: true, onOpenSession });
    expect(connectCount).toBe(2);
    const reboundOpenBtn = findButtonByText(previewTree, 'Open full session');
    expect(reboundOpenBtn).toBeDefined();
    (reboundOpenBtn!.props.onClick as () => void)();
    expect(onOpenSession).toHaveBeenLastCalledWith(RUNNER_ID, 'hub-rebound-2');

    // Case B: Runner hostGeneration changes -> stale remembered session is ignored and re-bound on next preview
    currentGen = 'gen-2';
    resolvedHubId = 'hub-gen2';
    detailHubId = 'hub-gen2';
    hub = makeHub({ runners: [makeRunner(currentGen)] });
    const gen2ListTree = renderPanel({ hub, parentKey, isEn: true, onOpenSession });
    const gen2Row = findSubrowButton(gen2ListTree);
    expect(gen2Row).toBeDefined();
    (gen2Row!.props.onClick as () => void)();
    await flushMicrotasks();
    const gen2PreviewTree = renderPanel({ hub, parentKey, isEn: true, onOpenSession });
    expect(connectCount).toBe(3);
    const gen2OpenBtn = findButtonByText(gen2PreviewTree, 'Open full session');
    expect(gen2OpenBtn).toBeDefined();
    (gen2OpenBtn!.props.onClick as () => void)();
    expect(onOpenSession).toHaveBeenLastCalledWith(RUNNER_ID, 'hub-gen2');
  });

  it('never stores a binding when connect fails, readSyncedTranscript returns undefined, or the request is aborted', async () => {
    const parentKey = `${RUNNER_ID}/${PARENT_PROVIDER_ID}`;
    const onOpenSession = vi.fn();
    const hub = makeHub();

    // 1. connect fails
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'connect_failed' }, { status: 500 })));
    let tree = renderPanel({ hub, parentKey, isEn: true, onOpenSession });
    (findSubrowButton(tree)!.props.onClick as () => void)();
    await flushMicrotasks();
    tree = renderPanel({ hub, parentKey, isEn: true, onOpenSession });
    expect(findButtonByText(tree, 'Open full session')).toBeUndefined();

    // 2. connect succeeds, but readSyncedTranscript fails binding validation (returns undefined)
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (init?.body) {
        const body = JSON.parse(String(init.body));
        return Response.json({
          hub_session_id: 'hub-unvalidated',
          receipt: {
            client_cmd_id: body.client_cmd_id,
            status: 'accepted',
            result: {
              binding: {
                hub_session_id: 'hub-unvalidated',
                provider_session_id: CHILD_PROVIDER_ID,
                host_generation: 'gen-1',
              },
            },
          },
        });
      }
      if (String(input).includes('/sessions/')) {
        return Response.json(makeDetail('hub-mismatch', 'gen-1', 1));
      }
      return Response.json({ cursor: 1, has_more: false, events: [] });
    }));
    (findButtonByAriaLabel(tree, 'Refresh preview')!.props.onClick as () => void)();
    await flushMicrotasks();
    tree = renderPanel({ hub, parentKey, isEn: true, onOpenSession });
    expect(findButtonByText(tree, 'Open full session')).toBeUndefined();

    // 3. Aborted in-flight preview never stores a binding
    let resolveInFlight!: () => void;
    const inFlight = new Promise<void>(resolve => { resolveInFlight = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (init?.body) {
        const body = JSON.parse(String(init.body));
        return Response.json({
          hub_session_id: 'hub-aborted',
          receipt: {
            client_cmd_id: body.client_cmd_id,
            status: 'accepted',
            result: {
              binding: {
                hub_session_id: 'hub-aborted',
                provider_session_id: CHILD_PROVIDER_ID,
                host_generation: 'gen-1',
              },
            },
          },
        });
      }
      if (String(input).includes('/sessions/')) {
        await inFlight;
        return Response.json(makeDetail('hub-aborted', 'gen-1', 1));
      }
      return Response.json({
        cursor: 1,
        has_more: false,
        events: [makeEvent(1, 'hub-aborted', 'Should not be stored')],
      });
    }));

    (findButtonByAriaLabel(tree, 'Refresh preview')!.props.onClick as () => void)();
    await Promise.resolve();
    // Trigger unmount / back cleanup while request is in flight (aborts controller)
    hookState.unmount();
    resolveInFlight();
    await flushMicrotasks();
    tree = renderPanel({ hub, parentKey, isEn: true, onOpenSession });
    expect(findButtonByText(tree, 'Open full session')).toBeUndefined();
  });
});
