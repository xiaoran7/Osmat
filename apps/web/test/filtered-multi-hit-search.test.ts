/**
 * Unit tests for filtered multi-hit search across web client, remote AgentHub synced messages,
 * SidebarSearchHits expandable multi-hit cards, and CommandPaletteModal jump-to-entry navigation.
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';

interface EffectRecord {
  fn: () => void | (() => void);
  deps?: unknown[];
  cleanup?: () => void;
  pending: boolean;
}

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: EffectRecord[];
  stateIdx: number;
  refIdx: number;
  effectIdx: number;
}

const box = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const scheduleEffect = (fn: () => void | (() => void), deps?: unknown[]) => {
    const h = box.current;
    if (!h) return actual.useEffect(fn, deps);
    const idx = h.effectIdx++;
    const prev = h.effects[idx];
    const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
      || deps.some((d, i) => !Object.is(d, prev.deps![i]));
    if (changed) h.effects[idx] = { fn, deps, cleanup: prev?.cleanup, pending: true };
  };
  return {
    ...actual,
    useId: () => 'filtered-search-test-id',
    useContext: (ctx: { _currentValue?: unknown }) => ctx._currentValue,
    useState(init: unknown) {
      const h = box.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setState = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setState];
    },
    useRef(init: unknown) {
      const h = box.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback: (fn: unknown) => fn,
    useMemo: (fn: () => unknown) => fn(),
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
  };
});

import { searchProductSessions, type SessionSearchHit } from '../src/state/sessionSearchClient';
import { searchSyncedMessages } from '../src/lib/searchSyncedMessages';
import { buildTurnRenderBlocks } from '../src/lib/agenthubTurnBlocks';
import { useRemoteTimelineFind } from '../src/lib/remoteChatFind';
import { TimelineFindBar } from '../src/components/TimelineFindBar';
import { TimelineFindController, type TimelineFindControllerProps } from '../src/components/TimelineFindController';
import { usePendingRemoteFind } from '../src/state/usePendingRemoteFind';
import { CommandPaletteModal } from '../src/components/CommandPaletteAndCheckpoints';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import { SidebarSearchHits, type SidebarSearchHitsProps } from '../src/components/SidebarSearchHits';
import { useSessionSearchJump } from '../src/state/useSessionSearchJump';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { ConversationItem, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import type { OsmatProductStore } from '../src/types/product';

const HitsFn = (SidebarSearchHits as unknown as { type: (p: SidebarSearchHitsProps) => ReactNode }).type;
const originalFetch = globalThis.fetch;

function createHarness(): HookHarness {
  return { states: [], refs: [], effects: [], stateIdx: 0, refIdx: 0, effectIdx: 0 };
}

function flushEffects(h: HookHarness): void {
  for (const eff of h.effects) {
    if (!eff.pending) continue;
    eff.pending = false;
    eff.cleanup?.();
    const cleanup = eff.fn();
    eff.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
  }
}

function findButtons(node: ReactNode, pred: (props: Record<string, unknown>) => boolean, out: ReactElement[] = []): ReactElement[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findButtons(child, pred, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const props = node.props as Record<string, unknown>;
  if (node.type === 'button' && pred(props)) out.push(node);
  findButtons(props.children as ReactNode, pred, out);
  return out;
}

afterEach(() => {
  box.current = null;
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('sessionSearchClient filter forwarding and multi-hit parsing', () => {
  it('forwards role, updatedAfter, workspacePath, groupId, modelId, includeArchived, and hitsPerSession', async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      query: 'config',
      hits: [
        {
          sessionId: 's1',
          title: 'Config Thread',
          updatedAt: '2026-12-20T10:00:00.000Z',
          entryId: 'e3',
          role: 'assistant',
          snippet: 'latest config snippet',
          matchCount: 3,
          matches: [
            { entryId: 'e3', role: 'assistant', snippet: 'latest config snippet' },
            { entryId: 'e1', role: 'assistant', snippet: 'earlier config snippet' },
          ],
        },
      ],
      count: 1,
      offset: 0,
      limit: 20,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const res = await searchProductSessions({
      query: 'config',
      connectionMode: 'server-hub',
      role: 'assistant',
      updatedAfter: '2026-12-01T00:00:00.000Z',
      workspacePath: '/ws/osmat',
      groupId: 'grp-1',
      modelId: 'gpt-5',
      includeArchived: false,
      hitsPerSession: 5,
    });

    const url = new URL(String(fetchSpy.mock.calls[0]?.[0]), 'http://127.0.0.1:4391');
    expect(url.searchParams.get('role')).toBe('assistant');
    expect(url.searchParams.get('updatedAfter')).toBe('2026-12-01T00:00:00.000Z');
    expect(url.searchParams.get('workspacePath')).toBe('/ws/osmat');
    expect(url.searchParams.get('groupId')).toBe('grp-1');
    expect(url.searchParams.get('modelId')).toBe('gpt-5');
    expect(url.searchParams.get('includeArchived')).toBe('false');
    expect(url.searchParams.get('hitsPerSession')).toBe('5');
    expect(res.ok).toBe(true);
    expect(res.hits[0]?.matchCount).toBe(3);
    expect(res.hits[0]?.matches?.map((m) => m.entryId)).toEqual(['e3', 'e1']);
  });
});

describe('searchSyncedMessages dual-track role/time filtering and multi-hit grouping', () => {
  it('filters remote AgentHub sessions by updatedAfterMs and role, returning multiple ordered hits', async () => {
    const now = Date.parse('2026-12-28T12:00:00.000Z');
    const recentSession: RemoteSessionInfo = {
      runnerId: 'r1',
      hubSessionId: 'hub-recent',
      title: 'Recent Remote Session',
      agent: 'codex',
      workspacePath: '/repo',
      executionState: 'idle',
      controlConnected: false,
      hostGeneration: 'gen-1',
      online: true,
      lastActivityAtMs: now - 3_600_000,
    };
    const oldSession: RemoteSessionInfo = {
      ...recentSession,
      hubSessionId: 'hub-old',
      title: 'Old Remote Session',
      lastActivityAtMs: now - 40 * 86_400_000,
    };
    const activeItems: ConversationItem[] = [
      { id: 'i1', kind: 'user', text: 'First deploy config check' },
      { id: 'i2', kind: 'assistant', text: 'First deploy config answer' },
      { id: 'i3', kind: 'tool', text: 'deploy config command output', command: 'cat deploy.conf' },
      { id: 'i4', kind: 'assistant', text: 'Second deploy config answer' },
    ];
    const hub = {
      sessions: [recentSession, oldSession],
      activeSession: recentSession,
      activeItems,
    } as unknown as AgentHubGlobalStore;

    const ctrl = new AbortController();
    const assistantHits = await searchSyncedMessages(hub, 'deploy config', ctrl.signal, {
      role: 'assistant',
      updatedAfterMs: now - 7 * 86_400_000,
      hitsPerSession: 5,
    });
    expect(assistantHits).toHaveLength(1);
    expect(assistantHits[0]!.session.hubSessionId).toBe('hub-recent');
    expect(assistantHits[0]!.matchCount).toBe(2);
    expect(assistantHits[0]!.matches.map((m) => m.itemId)).toEqual(['i4', 'i2']);

    const toolHits = await searchSyncedMessages(hub, 'deploy config', ctrl.signal, {
      role: 'tool',
      hitsPerSession: 5,
    });
    expect(toolHits).toHaveLength(1);
    expect(toolHits[0]!.matches[0]?.itemId).toBe('i3');

    const allHits = await searchSyncedMessages(hub, 'deploy config', ctrl.signal, {
      role: 'all',
      updatedAfterMs: now - 7 * 86_400_000,
      hitsPerSession: 5,
    });
    expect(allHits).toHaveLength(1);
    expect(allHits[0]!.matchCount).toBe(4);
    expect(allHits[0]!.matches.map((m) => m.itemId)).toEqual(['i4', 'i3', 'i2', 'i1']);
  });

  it('includes tool-only remote sessions under All and omitted role filter just like local search', async () => {
    const toolOnlySession: RemoteSessionInfo = {
      runnerId: 'r1',
      hubSessionId: 'hub-tool-only',
      title: 'Tool Only Remote Session',
      agent: 'codex',
      workspacePath: '/repo',
      executionState: 'idle',
      controlConnected: false,
      hostGeneration: 'gen-1',
      online: true,
      lastActivityAtMs: Date.parse('2026-12-28T12:00:00.000Z'),
    };
    const hub = {
      sessions: [toolOnlySession],
      activeSession: toolOnlySession,
      activeItems: [{ id: 'tool-1', kind: 'tool', text: 'needle in tool output' } as ConversationItem],
    } as unknown as AgentHubGlobalStore;

    const ctrl = new AbortController();
    const defaultHits = await searchSyncedMessages(hub, 'needle', ctrl.signal, { hitsPerSession: 5 });
    const allHits = await searchSyncedMessages(hub, 'needle', ctrl.signal, { role: 'all', hitsPerSession: 5 });
    const toolHits = await searchSyncedMessages(hub, 'needle', ctrl.signal, { role: 'tool', hitsPerSession: 5 });
    const userHits = await searchSyncedMessages(hub, 'needle', ctrl.signal, { role: 'user', hitsPerSession: 5 });

    expect(defaultHits).toHaveLength(1);
    expect(defaultHits[0]!.matches[0]?.itemId).toBe('tool-1');
    expect(defaultHits[0]!.matches[0]?.role).toBe('tool');
    expect(allHits).toHaveLength(1);
    expect(allHits[0]!.matches[0]?.itemId).toBe('tool-1');
    expect(toolHits).toHaveLength(1);
    expect(toolHits[0]!.matches[0]?.itemId).toBe('tool-1');
    expect(userHits).toHaveLength(0);
  });
});

describe('Remote multi-hit navigation targets selected match itemId', () => {
  it('passes distinct itemIds from CommandPaletteModal and jumps to earlier vs later remote items', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: new URL('http://127.0.0.1:4391/'),
    });

    const remoteSession: RemoteSessionInfo = {
      runnerId: 'r1',
      hubSessionId: 'hub-multi',
      title: 'Remote Multi Hit',
      agent: 'codex',
      workspacePath: '/repo',
      executionState: 'idle',
      controlConnected: false,
      hostGeneration: 'gen-1',
      online: true,
      lastActivityAtMs: Date.parse('2026-12-28T12:00:00.000Z'),
    };
    const items: ConversationItem[] = [
      { id: 'item-early', kind: 'user', text: 'First deploy config check' },
      { id: 'item-mid', kind: 'assistant', text: 'Middle deploy config answer' },
      { id: 'item-late', kind: 'assistant', text: 'Latest deploy config answer' },
    ];
    const hub = {
      endpointKey: 'ep-1',
      runners: [],
      sessions: [remoteSession],
      activeSession: remoteSession,
      activeItems: items,
      pendingCountForSession: () => 0,
    } as unknown as AgentHubGlobalStore;

    const findCalls: Array<{ runnerId: string; hubSessionId: string; query: string; itemId?: string }> = [];
    const store = {
      commandPaletteOpen: true,
      sessionSearchQuery: 'deploy config',
      connectionMode: 'standalone',
      hostCapabilities: { platform: 'web' },
      sessions: [],
      activeSessionId: '',
      activePage: 'chat',
      models: [],
      selectedModelId: '',
      skills: [],
      checkpoints: [],
      setCommandPaletteOpen: vi.fn(),
      setActivePage: vi.fn(),
      selectSession: vi.fn(),
    } as unknown as OsmatProductStore;

    const h = createHarness();
    box.current = h;
    const renderPalette = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      return CommandPaletteModal({
        store,
        agentHub: hub,
        themeMode: 'dark',
        onToggleQuickTheme: vi.fn(),
        onFindRemote: (runnerId, hubSessionId, query, itemId) => {
          findCalls.push({ runnerId, hubSessionId, query, itemId });
        },
      });
    };

    renderPalette();
    flushEffects(h);
    await vi.advanceTimersByTimeAsync(220);

    const collapsedTree = renderPalette();
    const expandBtns = findButtons(collapsedTree, (p) => String(p.className ?? '').includes('cmdk-hit-expand'));
    expect(expandBtns).toHaveLength(1);
    (expandBtns[0]!.props as { onClick: (e: { stopPropagation: () => void }) => void }).onClick({ stopPropagation: () => {} });

    const expandedTree = renderPalette();
    const optionBtns = findButtons(expandedTree, (p) => p.role === 'option');
    const primaryBtn = optionBtns.find((b) => String(b.props && (b.props as { id?: string }).id).includes('0') || !String((b.props as { className?: string }).className ?? '').includes('cmdk-item-subhit'));
    const subBtns = optionBtns.filter((b) => String((b.props as { className?: string }).className ?? '').includes('cmdk-item-subhit'));
    expect(primaryBtn).toBeDefined();
    expect(subBtns).toHaveLength(2);

    (primaryBtn!.props as { onClick: () => void }).onClick();
    (subBtns[1]!.props as { onClick: () => void }).onClick();

    expect(findCalls).toEqual([
      { runnerId: 'r1', hubSessionId: 'hub-multi', query: 'deploy config', itemId: 'item-late' },
      { runnerId: 'r1', hubSessionId: 'hub-multi', query: 'deploy config', itemId: 'item-early' },
    ]);

    // Verify usePendingRemoteFind + useRemoteTimelineFind jump to the exact selected item
    const turns = items.map((item) => ({
      blocks: buildTurnRenderBlocks([item], { agent: 'codex', mergeAdjacentTools: true, showReasoning: false, showToolActivity: true }),
    }));

    const pendingHarness = createHarness();
    let findOpen = false;
    let findQuery = '';
    const renderPending = (activeKey: string) => {
      const invoke = () => {
        box.current = pendingHarness;
        pendingHarness.stateIdx = 0;
        pendingHarness.refIdx = 0;
        pendingHarness.effectIdx = 0;
        return usePendingRemoteFind(
          activeKey,
          (open) => { findOpen = open; },
          (q) => { findQuery = q; },
        );
      };
      invoke();
      flushEffects(pendingHarness);
      return invoke();
    };

    const remoteKey = 'ah:r1::hub-multi';
    // 1. Cross-session jump to latest item ('item-late')
    const p0 = renderPending('local-1');
    p0.requestRemoteFind('r1', 'hub-multi', 'deploy config', 'item-late');
    const p1 = renderPending(remoteKey);
    expect(findOpen).toBe(true);
    expect(findQuery).toBe('deploy config');
    expect(p1.findInChatTarget?.itemId).toBe('item-late');

    const findHarness = createHarness();
    const expandedTo: number[] = [];
    const renderFind = (target: typeof p1.findInChatTarget, hiddenEarlierCount = 0) => {
      const invoke = () => {
        box.current = findHarness;
        findHarness.stateIdx = 0;
        findHarness.refIdx = 0;
        findHarness.effectIdx = 0;
        return useRemoteTimelineFind({
          turns,
          findInChatOpen: findOpen,
          findInChatQuery: findQuery,
          findInChatTarget: target,
          showReasoning: false,
          showToolActivity: true,
          locale: 'en',
          findLabel: 'Find',
          clearLabel: 'Clear',
          closeLabel: 'Done',
          sessionScopeKey: remoteKey,
          hiddenEarlierCount,
          stageInnerRef: { current: null },
          getScrollHost: () => null,
          viewportStage: {
            jumpToMessage: () => true,
            keepAnchorPosition: () => {},
            keepHistoryPosition: (start) => expandedTo.push(start),
            notifyStreamingFrame: () => {},
          },
          setWindowLimit: () => {},
        });
      };
      invoke();
      flushEffects(findHarness);
      const res = invoke();
      flushEffects(findHarness);
      return res;
    };

    const lateRes = renderFind(p1.findInChatTarget, 1);
    const lateMatch = lateRes.findIndex.matches[lateRes.findBarProps.currentIndex];
    expect(lateMatch?.entryId).toBe('item-late');
    expect(lateRes.findBarProps.currentIndex).toBe(2);

    // 2. Same-session jump to earlier item ('item-early') updates active match and expands hidden history
    p1.requestRemoteFind('r1', 'hub-multi', 'deploy config', 'item-early');
    const p2 = renderPending(remoteKey);
    expect(p2.findInChatTarget?.itemId).toBe('item-early');

    const earlyRes = renderFind(p2.findInChatTarget, 1);
    const earlyMatch = earlyRes.findIndex.matches[earlyRes.findBarProps.currentIndex];
    expect(earlyMatch?.entryId).toBe('item-early');
    expect(earlyRes.findBarProps.currentIndex).toBe(0);
    expect(expandedTo).toContain(0);
  });

  it('prompts and reveals hidden tool hits when showToolActivity=false without falling back to unrelated matches', () => {
    const items: ConversationItem[] = [
      { id: 'msg-assistant', kind: 'assistant', text: 'Shared needle in assistant text' },
      { id: 'tool-unique', kind: 'tool', text: '', command: 'echo unique_tool_token_only', output: 'unique_tool_token_only and Shared needle' },
    ];
    const buildTurns = (showToolActivity: boolean) => items.map((item) => ({
      blocks: buildTurnRenderBlocks([item], { agent: 'codex', mergeAdjacentTools: true, showReasoning: false, showToolActivity }),
    }));

    const runScenario = (query: string, expectedToolIdxAfterReveal: number, expectedCountBeforeReveal: number) => {
      const h = createHarness();
      let revealHiddenTools = false;
      const render = () => {
        const invoke = () => {
          box.current = h;
          h.stateIdx = 0;
          h.refIdx = 0;
          h.effectIdx = 0;
          const effectiveShowTools = revealHiddenTools;
          return useRemoteTimelineFind({
            turns: buildTurns(effectiveShowTools),
            findInChatOpen: true,
            findInChatQuery: query,
            findInChatTarget: { itemId: 'tool-unique', nonce: 1 },
            targetHidden: !effectiveShowTools,
            onRevealHiddenTools: () => { revealHiddenTools = true; },
            showReasoning: false,
            showToolActivity: effectiveShowTools,
            locale: 'en',
            findLabel: 'Find',
            clearLabel: 'Clear',
            closeLabel: 'Done',
            sessionScopeKey: 'ah:r1::hub-hidden-tool',
            hiddenEarlierCount: 0,
            stageInnerRef: { current: null },
            getScrollHost: () => null,
            viewportStage: {
              jumpToMessage: () => true,
              keepAnchorPosition: () => {},
              keepHistoryPosition: () => {},
              notifyStreamingFrame: () => {},
            },
            setWindowLimit: () => {},
          });
        };
        invoke();
        flushEffects(h);
        const res = invoke();
        flushEffects(h);
        return res;
      };

      const hiddenRes = render();
      expect(hiddenRes.findIndex.totalCount).toBe(expectedCountBeforeReveal);
      expect(hiddenRes.findBarProps.hiddenTargetNotice).not.toBeNull();
      expect(hiddenRes.findBarProps.hiddenTargetNotice?.actionLabel).toBe('Show tool activity');
      // Even when an ordinary match exists, do not silently reveal an unrelated item
      expect(hiddenRes.getActivityRevealTarget('turn-0')).toBeUndefined();

      const barHtml = renderToStaticMarkup(
        (TimelineFindBar as unknown as { type: (p: typeof hiddenRes.findBarProps) => ReactNode }).type(hiddenRes.findBarProps),
      );
      expect(barHtml).toContain('Matched tool activity is hidden by display settings.');
      expect(barHtml).toContain('Show tool activity');

      // Explicit user action reveals tool activity and jumps directly to the tool hit
      hiddenRes.findBarProps.hiddenTargetNotice!.onAction();
      const revealedRes = render();
      expect(revealedRes.findBarProps.hiddenTargetNotice).toBeNull();
      expect(revealedRes.findBarProps.currentIndex).toBe(expectedToolIdxAfterReveal);
      const activeMatch = revealedRes.findIndex.matches[revealedRes.findBarProps.currentIndex];
      expect(activeMatch?.toolItemId).toBe('tool-unique');
      expect(revealedRes.getActivityRevealTarget(activeMatch!.blockId)?.toolItemId).toBe('tool-unique');
    };

    // Case 1: query exists ONLY in the hidden tool item (0 visible matches before reveal)
    runScenario('unique_tool_token_only', 0, 0);
    // Case 2: query exists in both assistant message and hidden tool item (1 visible match before reveal, must target tool after reveal)
    runScenario('Shared needle', 1, 1);
  });
});

describe('SidebarSearchHits expandable multi-hit cards & jump-to-entry', () => {
  it('forwards server-side workspacePath/includeArchived, expands earlier hits, and jumps to selected entryId', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: new URL('http://127.0.0.1:4391/'),
    });

    const multiHit: SessionSearchHit = {
      sessionId: 'sess-ws',
      title: 'Workspace Config',
      updatedAt: '2026-12-28T10:00:00.000Z',
      entryId: 'e-latest',
      role: 'assistant',
      snippet: 'Latest config snippet',
      matchCount: 3,
      matches: [
        { entryId: 'e-latest', role: 'assistant', snippet: 'Latest config snippet' },
        { entryId: 'e-earlier', role: 'assistant', snippet: 'Earlier config snippet on inactive branch' },
      ],
    };

    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      query: 'config',
      hits: [multiHit],
      count: 1,
      offset: 0,
      limit: 20,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const selectedHits: SessionSearchHit[] = [];
    const h = createHarness();
    box.current = h;

    const renderHits = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      return HitsFn({
        query: 'config',
        connectionMode: 'server-hub',
        activeSessionId: '',
        hasMetadataMatches: false,
        workspacePath: '/ws/target',
        includeArchived: false,
        isEn: true,
        onSelectHit: (hit) => selectedHits.push(hit),
      });
    };

    renderHits();
    flushEffects(h);
    await vi.advanceTimersByTimeAsync(220);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const reqUrl = String(fetchSpy.mock.calls[0]?.[0]);
    expect(reqUrl).toContain('workspacePath=%2Fws%2Ftarget');
    expect(reqUrl).toContain('includeArchived=false');
    expect(reqUrl).toContain('hitsPerSession=5');

    // Before expanding: earlier snippet is hidden, expand button is visible
    const collapsedTree = renderHits();
    const collapsedHtml = renderToStaticMarkup(collapsedTree);
    expect(collapsedHtml.replace(/<[^>]+>/g, '')).toContain('Latest config snippet');
    expect(collapsedHtml.replace(/<[^>]+>/g, '')).not.toContain('Earlier config snippet on inactive branch');

    const expandBtns = findButtons(collapsedTree, (p) => String(p.className ?? '').includes('ah-sb-hit-expand'));
    expect(expandBtns).toHaveLength(1);
    (expandBtns[0]!.props as { onClick: () => void }).onClick();

    // After expanding: earlier hit is rendered and clicking it selects e-earlier
    const expandedTree = renderHits();
    const expandedHtml = renderToStaticMarkup(expandedTree);
    expect(expandedHtml.replace(/<[^>]+>/g, '')).toContain('Earlier config snippet on inactive branch');

    const subBtns = findButtons(expandedTree, (p) => String(p.className ?? '').includes('ah-sb-hit-subcard'));
    expect(subBtns).toHaveLength(1);
    (subBtns[0]!.props as { onClick: () => void }).onClick();

    expect(selectedHits).toHaveLength(1);
    expect(selectedHits[0]!.sessionId).toBe('sess-ws');
    expect(selectedHits[0]!.entryId).toBe('e-earlier');

    // Verify useSessionSearchJump switches to inactive branch when jumping to e-earlier
    const mk = (id: string, parentId: string | null): SessionTreeEntry => ({
      id,
      parentId,
      timestamp: '2026-12-28T10:00:00.000Z',
      kind: 'assistant',
      harnessMode: 'pi-sovereign',
      content: `content-${id}`,
    });
    const branchedSession: PersistentChatSession = {
      sessionId: 'sess-ws',
      title: 'Workspace Config',
      createdAt: '2026-12-28T09:00:00.000Z',
      updatedAt: '2026-12-28T10:00:00.000Z',
      pinned: false,
      archived: false,
      workspaceLabel: 'target',
      modelId: 'gpt-5',
      harnessMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      activeLeafId: 'e-latest',
      entries: [mk('u1', null), mk('e-earlier', 'u1'), mk('e-latest', 'u1')],
      todos: [],
    };
    const jumpHarness = createHarness();
    box.current = jumpHarness;
    const activeIdRef = { current: 'sess-ws' };
    const switchBranch = vi.fn(async () => true);
    const renderJump = () => {
      jumpHarness.stateIdx = 0;
      jumpHarness.refIdx = 0;
      return useSessionSearchJump({
        applySessionSelection: (sid) => { activeIdRef.current = sid; },
        loadHistory: async () => branchedSession,
        switchSessionBranchLeaf: switchBranch,
        sessionsRef: { current: [branchedSession] },
        activeSessionIdRef: activeIdRef,
        streamingRunRef: { current: null },
      });
    };

    const { jumpToSessionEntry } = renderJump();
    await jumpToSessionEntry(selectedHits[0]!.sessionId, selectedHits[0]!.entryId, 'config');
    expect(switchBranch).toHaveBeenCalledWith('sess-ws', 'e-earlier');
    expect(renderJump().searchJumpTarget).toEqual({
      sessionId: 'sess-ws',
      entryId: 'e-earlier',
      query: 'config',
    });
  });

  it('prompts and reveals hidden local tool_call search jump hits when showToolActivity=false (with or without open find bar)', () => {
    const toolSession: PersistentChatSession = {
      sessionId: 'sess-local-tool',
      title: 'Local Tool Session',
      createdAt: '2026-12-28T09:00:00.000Z',
      updatedAt: '2026-12-28T10:00:00.000Z',
      pinned: false,
      archived: false,
      workspaceLabel: 'osmat',
      modelId: 'gpt-5',
      harnessMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      activeLeafId: 'e-assistant',
      entries: [
        { id: 'e-user', parentId: null, timestamp: '2026-12-28T09:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Run check' },
        { id: 'e-tool', parentId: 'e-user', timestamp: '2026-12-28T09:00:01.000Z', kind: 'tool_call', harnessMode: 'pi-sovereign', toolName: 'bash', content: 'echo local_unique_tool_token' },
        { id: 'e-assistant', parentId: 'e-tool', timestamp: '2026-12-28T09:00:02.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Done.' },
      ],
      todos: [],
    };
    const TimelineFn = (OsmatRemoteTimeline as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const ControllerFn = (TimelineFindController as unknown as { type: (p: TimelineFindControllerProps) => ReactNode }).type;
    const FindBarFn = (TimelineFindBar as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const findPropElement = (node: ReactNode, key: string): ReactElement | null => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findPropElement(child, key);
          if (hit) return hit;
        }
        return null;
      }
      if (!isValidElement(node)) return null;
      const props = node.props as Record<string, unknown>;
      if (key in props) return node;
      return findPropElement(props.children as ReactNode, key);
    };

    const runLocalCase = (findInChatOpen: boolean) => {
      const setFindInChatOpen = vi.fn();
      const chatPrefs = { showToolActivity: false, showReasoning: false, mergeAdjacentTools: true, showTimestamps: false, suggestedReplies: false };
      const store = {
        activeSession: toolSession,
        models: [],
        streamingRun: null,
        activeCompareRun: null,
        findInChatOpen,
        findInChatQuery: findInChatOpen ? 'Done' : '',
        sessionHistory: 'ready',
        connectionMode: 'server-hub',
        searchJumpTarget: { sessionId: 'sess-local-tool', entryId: 'e-tool', query: 'local_unique_tool_token' },
        clearSearchJumpTarget: vi.fn(),
        setFindInChatOpen,
        selectSession: vi.fn(),
        addQuote: vi.fn(),
        sendPrompt: vi.fn(),
      } as unknown as OsmatProductStore;

      const h = createHarness();
      const renderTimeline = () => {
        box.current = h;
        h.stateIdx = 0;
        h.refIdx = 0;
        h.effectIdx = 0;
        return TimelineFn({ store, isMobile: false, chatPrefs });
      };

      const hiddenTree = renderTimeline();
      const hiddenHtml = renderToStaticMarkup(hiddenTree);
      expect(hiddenHtml).not.toContain('data-message-id="e-tool"');

      if (!findInChatOpen) {
        const revealBtns = findButtons(hiddenTree, (p) => String(p.className ?? '').includes('timeline-find-notice-btn'));
        expect(revealBtns).toHaveLength(1);
        (revealBtns[0]!.props as { onClick: () => void }).onClick();
        const revealedTree = renderTimeline();
        expect(findButtons(revealedTree, (p) => String(p.className ?? '').includes('timeline-find-notice-btn'))).toHaveLength(0);
        expect(renderToStaticMarkup(revealedTree)).toContain('data-message-id="e-tool"');
      } else {
        const ctrlEl = findPropElement(hiddenTree, 'hiddenTargetNotice');
        expect(ctrlEl).not.toBeNull();
        const ctrlProps = ctrlEl!.props as TimelineFindControllerProps;
        expect(ctrlProps.hiddenTargetNotice).not.toBeNull();

        const ctrlHarness = createHarness();
        box.current = ctrlHarness;
        const barEl = ControllerFn(ctrlProps) as ReactElement;
        const barHtml = renderToStaticMarkup(FindBarFn(barEl.props as Record<string, unknown>));
        expect(barHtml).toContain('role="search"');
        expect(barHtml).toContain('value="Done"');
        expect(barHtml).toContain('timeline-find-notice-btn');

        ctrlProps.hiddenTargetNotice!.onAction();
        const revealedTree = renderTimeline();
        const nextCtrlEl = findPropElement(revealedTree, 'hiddenTargetNotice');
        expect((nextCtrlEl!.props as TimelineFindControllerProps).hiddenTargetNotice).toBeNull();
        expect(renderToStaticMarkup(revealedTree)).toContain('data-message-id="e-tool"');
      }

      expect(chatPrefs.showToolActivity).toBe(false);
      expect(setFindInChatOpen).not.toHaveBeenCalled();
    };

    runLocalCase(false);
    runLocalCase(true);
  });
});
