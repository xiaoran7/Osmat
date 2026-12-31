/**
 * Osmat Web — Parallel Model Comparison Tests (`multi-model-compare.test.ts`).
 * Verifies:
 * 1. `@model:` mention provider autocomplete & `parseModelMentionsFromPrompt`.
 * 2. `resolveEffectiveCompareTargets` merges picker + `@model:` mentions, dedupes, caps at 4.
 * 3. `applyCompareSseEvent` multiplexed SSE state reducer (partial failures, independent abort, nullable metrics).
 * 4. `buildCompareSiblingMap` for both explicit `compareGroupId` and legacy `Retry with model…` siblings.
 * 5. `MultiModelCompareGroup` responsive rendering (desktop horizontal/grid/fold, mobile segmented tabs,
 *    browse vs promote separation, honest error states, nullable metrics).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelDescriptor, PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { parseModelMentionsFromPrompt } from '../src/lib/composerMentionProviders';
import { resolveComposerAutocomplete } from '../src/lib/composerAutocompleteEngine';
import { resolveEffectiveCompareTargets } from '../src/components/MultiModelTargetPicker';
import { applyCompareSseEvent, type CompareRunActionsDeps } from '../src/state/compareRunActions';
import {
  buildCompareSiblingMap,
  MultiModelCompareGroup,
} from '../src/components/MultiModelCompareGroup';
import type { ActiveCompareRun } from '../src/types/product';

const SAMPLE_MODELS: ModelDescriptor[] = [
  { id: 'claude-sonnet-4', displayName: 'Claude Sonnet 4', provider: 'anthropic' },
  { id: 'gpt-4o', displayName: 'GPT-4o', provider: 'openai' },
  { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', provider: 'google' },
  { id: 'deepseek-r1', displayName: 'DeepSeek R1', provider: 'deepseek' },
  { id: 'qwen-max', displayName: 'Qwen Max', provider: 'qwen' },
];

const MODEL_BY_ID = new Map<string, ModelDescriptor>(SAMPLE_MODELS.map((m) => [m.id, m]));

describe('@model: mention provider & target resolution', () => {
  it('resolves @model: autocomplete suggestions from configured models', () => {
    const match = resolveComposerAutocomplete({
      text: 'Compare @model:gpt',
      cursor: 'Compare @model:gpt'.length,
      commands: [],
      files: [],
      models: SAMPLE_MODELS,
      isEn: true,
    });
    expect(match).not.toBeNull();
    expect(match?.mode).toBe('mention');
    expect(match?.items.some((item) => item.id === 'mention:model:gpt-4o')).toBe(true);
    expect(match?.items[0]?.insertText).toBe('@model:gpt-4o ');
  });

  it('extracts @model: mentions and cleans prompt text', () => {
    const res = parseModelMentionsFromPrompt(
      '@model:claude-sonnet-4 @model:gpt-4o Explain Raft consensus',
      SAMPLE_MODELS,
    );
    expect(res.mentionedModelIds).toEqual(['claude-sonnet-4', 'gpt-4o']);
    expect(res.cleanedPrompt).toBe('Explain Raft consensus');
  });

  it('merges picker and @model: mentions, dedupes, and caps at 4 targets', () => {
    const merged = resolveEffectiveCompareTargets(
      ['claude-sonnet-4', 'gpt-4o'],
      '@model:gpt-4o @model:gemini-2.5-pro @model:deepseek-r1 @model:qwen-max Summarize',
      SAMPLE_MODELS,
    );
    expect(merged.modelIds).toEqual([
      'claude-sonnet-4',
      'gpt-4o',
      'gemini-2.5-pro',
      'deepseek-r1',
    ]);
    expect(merged.cleanedPrompt).toBe('Summarize');
  });
});

describe('applyCompareSseEvent multiplexed reducer', () => {
  it('routes deltas independently and records honest errors & nullable metrics', () => {
    const base: ActiveCompareRun = {
      compareGroupId: 'cmp_1',
      sessionId: 'sess_1',
      userEntryId: 'u_1',
      prompt: 'Compare',
      startedAtMs: 1000,
      targets: [
        {
          runId: 'r_a',
          modelId: 'claude-sonnet-4',
          targetIndex: 0,
          status: 'streaming',
          entryId: null,
          assistantText: '',
          thinkingText: '',
          activeTools: [],
          startedAtMs: 1000,
          durationMs: null,
          ttftMs: null,
          usage: null,
        },
        {
          runId: 'r_b',
          modelId: 'gpt-4o',
          targetIndex: 1,
          status: 'streaming',
          entryId: null,
          assistantText: '',
          thinkingText: '',
          activeTools: [],
          startedAtMs: 1000,
          durationMs: null,
          ttftMs: null,
          usage: null,
        },
      ],
    };

    let state = applyCompareSseEvent(base, {
      type: 'text_delta',
      runId: 'r_a',
      modelId: 'claude-sonnet-4',
      delta: 'Claude answer',
    });
    state = applyCompareSseEvent(state, {
      type: 'thinking_delta',
      runId: 'r_b',
      modelId: 'gpt-4o',
      delta: 'Thinking...',
    });
    state = applyCompareSseEvent(state, {
      type: 'compare_target_done',
      runId: 'r_a',
      modelId: 'claude-sonnet-4',
      ok: true,
      durationMs: 1250,
      usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
    });
    state = applyCompareSseEvent(state, {
      type: 'compare_target_done',
      runId: 'r_b',
      modelId: 'gpt-4o',
      ok: false,
      errorMessage: 'HTTP 429 rate limited',
      durationMs: 420,
      usage: null,
    });

    expect(state?.targets[0]?.assistantText).toBe('Claude answer');
    expect(state?.targets[0]?.status).toBe('completed');
    expect(state?.targets[0]?.usage?.outputTokens).toBe(40);
    expect(state?.targets[1]?.thinkingText).toBe('Thinking...');
    expect(state?.targets[1]?.status).toBe('failed');
    expect(state?.targets[1]?.errorMessage).toBe('HTTP 429 rate limited');
    expect(state?.targets[1]?.usage).toBeNull();
  });
});

describe('buildCompareSiblingMap', () => {
  it('groups explicit compareGroupId siblings and legacy Retry with model siblings', () => {
    const entries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, kind: 'user', content: 'Q1', timestamp: '2026-01-01T00:00:00Z' },
      { id: 'a1', parentId: 'u1', kind: 'assistant', content: 'A1', modelId: 'claude-sonnet-4', compareGroupId: 'cmp_1', timestamp: '2026-01-01T00:00:01Z' },
      { id: 'a2', parentId: 'u1', kind: 'assistant', content: 'A2', modelId: 'gpt-4o', compareGroupId: 'cmp_1', timestamp: '2026-01-01T00:00:02Z' },
      { id: 'u2', parentId: 'a1', kind: 'user', content: 'Q2', timestamp: '2026-01-01T00:00:03Z' },
      { id: 'b1', parentId: 'u2', kind: 'assistant', content: 'B1', modelId: 'claude-sonnet-4', timestamp: '2026-01-01T00:00:04Z' },
      { id: 'b2', parentId: 'u2', kind: 'assistant', content: 'B2', modelId: 'gemini-2.5-pro', timestamp: '2026-01-01T00:00:05Z' },
    ];

    const map = buildCompareSiblingMap(entries);
    expect(map.get('a1')?.hasExplicitCompareGroup).toBe(true);
    expect(map.get('a1')?.siblings.map((s) => s.id)).toEqual(['a1', 'a2']);
    expect(map.get('a2')?.userEntryId).toBe('u1');
    expect(map.get('b1')?.hasExplicitCompareGroup).toBe(false);
    expect(map.get('b1')?.siblings.map((s) => s.id)).toEqual(['b1', 'b2']);
  });
});

describe('MultiModelCompareGroup responsive rendering & browse-vs-promote', () => {
  const historicalGroup = {
    userEntryId: 'u1',
    compareGroupId: 'cmp_1',
    hasExplicitCompareGroup: true,
    siblings: [
      {
        id: 'a1',
        parentId: 'u1',
        kind: 'assistant' as const,
        content: 'Claude side-by-side output',
        modelId: 'claude-sonnet-4',
        compareGroupId: 'cmp_1',
        timestamp: '2026-01-01T00:00:01.400Z',
      },
      {
        id: 'a2',
        parentId: 'u1',
        kind: 'assistant' as const,
        content: 'Upstream timeout after 30s',
        modelId: 'gpt-4o',
        compareGroupId: 'cmp_1',
        timestamp: '2026-01-01T00:00:02.000Z',
        isError: true,
      },
    ],
  };

  it('renders desktop side-by-side cards with promote state, honest error, and never mutates activeLeafId on render', () => {
    const onPromote = vi.fn();
    const html = renderToStaticMarkup(
      createElement(MultiModelCompareGroup, {
        mode: 'historical',
        historicalGroup,
        userTimestamp: '2026-01-01T00:00:00.000Z',
        modelById: MODEL_BY_ID,
        activeEntryId: 'a1',
        isMobile: false,
        showReasoning: true,
        onPromoteEntry: onPromote,
        onFoldToPager: vi.fn(),
        onRetryTarget: vi.fn(),
      }),
    );

    expect(html).toContain('Claude Sonnet 4');
    expect(html).toContain('GPT-4o');
    expect(html).toContain('Claude side-by-side output');
    expect(html).toContain('Upstream timeout after 30s');
    expect(html).toContain('is-promoted');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('1.4s');
    expect(html).not.toContain('0 tok');
    expect(onPromote).not.toHaveBeenCalled();
  });

  it('renders mobile segmented tabs (role=tablist) and single tabpanel card', () => {
    const html = renderToStaticMarkup(
      createElement(MultiModelCompareGroup, {
        mode: 'historical',
        historicalGroup,
        userTimestamp: '2026-01-01T00:00:00.000Z',
        modelById: MODEL_BY_ID,
        activeEntryId: 'a1',
        isMobile: true,
        showReasoning: true,
        onPromoteEntry: vi.fn(),
      }),
    );

    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tab"');
    expect(html).toContain('role="tabpanel"');
  });

  it('renders live streaming controls (per-card stop and top-level stop all)', () => {
    const liveRun: ActiveCompareRun = {
      compareGroupId: 'cmp_live',
      sessionId: 'sess_1',
      userEntryId: 'u_live',
      prompt: 'Live prompt',
      startedAtMs: Date.now() - 500,
      targets: [
        {
          runId: 'r1',
          modelId: 'claude-sonnet-4',
          targetIndex: 0,
          status: 'streaming',
          entryId: null,
          assistantText: 'Streaming chunk 1',
          thinkingText: '',
          activeTools: [],
          startedAtMs: Date.now() - 500,
          durationMs: null,
          ttftMs: null,
          usage: null,
        },
        {
          runId: 'r2',
          modelId: 'gpt-4o',
          targetIndex: 1,
          status: 'completed',
          entryId: 'e2',
          assistantText: 'Finished chunk 2',
          thinkingText: '',
          activeTools: [],
          startedAtMs: Date.now() - 500,
          durationMs: 450,
          ttftMs: 120,
          usage: null,
        },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(MultiModelCompareGroup, {
        mode: 'live',
        liveRun,
        modelById: MODEL_BY_ID,
        isMobile: false,
        showReasoning: true,
        onStopTarget: vi.fn(),
        onStopAll: vi.fn(),
      }),
    );

    expect(html).toContain('Streaming chunk 1');
    expect(html).toContain('Finished chunk 2');
    expect(html).toContain('compare-stop-all-btn');
    expect(html).toContain('<span>停止</span>');
  });

  it('gates live card Retry on compareGroupId while allowing historical Retry without compareGroupId', () => {
    const baseLiveRun: ActiveCompareRun = {
      compareGroupId: '',
      sessionId: 'sess_1',
      userEntryId: 'u_live',
      prompt: 'Live prompt',
      startedAtMs: Date.now() - 500,
      targets: [
        {
          runId: 'r1',
          modelId: 'claude-sonnet-4',
          targetIndex: 0,
          status: 'completed',
          entryId: 'e1',
          assistantText: 'Done',
          thinkingText: '',
          activeTools: [],
          startedAtMs: Date.now() - 500,
          durationMs: 200,
          ttftMs: 50,
          usage: null,
        },
      ],
    };

    const liveWithoutGroup = renderToStaticMarkup(
      createElement(MultiModelCompareGroup, {
        mode: 'live',
        liveRun: baseLiveRun,
        modelById: MODEL_BY_ID,
        isMobile: false,
        showReasoning: true,
        onRetryTarget: vi.fn(),
      }),
    );
    expect(liveWithoutGroup).not.toContain('<span>重试</span>');

    const liveWithGroup = renderToStaticMarkup(
      createElement(MultiModelCompareGroup, {
        mode: 'live',
        liveRun: { ...baseLiveRun, compareGroupId: 'cmp_live' },
        modelById: MODEL_BY_ID,
        isMobile: false,
        showReasoning: true,
        onRetryTarget: vi.fn(),
      }),
    );
    expect(liveWithGroup).toContain('<span>重试</span>');

    const legacyHistorical = renderToStaticMarkup(
      createElement(MultiModelCompareGroup, {
        mode: 'historical',
        historicalGroup: { ...historicalGroup, compareGroupId: undefined, hasExplicitCompareGroup: false },
        userTimestamp: '2026-01-01T00:00:00.000Z',
        modelById: MODEL_BY_ID,
        isMobile: false,
        showReasoning: true,
        onRetryTarget: vi.fn(),
      }),
    );
    expect(legacyHistorical).toContain('<span>重试</span>');
  });
});

function createControlledSseStream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(ctrl) { controller = ctrl; } });
  return {
    response: new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    push(event: Record<string, unknown>) { controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)); },
    close() { try { controller.close(); } catch { /* already closed */ } },
    error(err: unknown) { try { controller.error(err); } catch { /* already errored */ } },
  };
}

function makeCompareSession(sessionId: string, agentId?: string): PersistentChatSession {
  return {
    sessionId, title: 'Compare Session', pinned: false, archived: false, workspaceLabel: 'ws', agentId,
    modelId: 'claude-sonnet-4', harnessMode: 'auto', effort: '', executionPlane: 'cloud-hub',
    createdAt: '2026-12-27T00:00:00Z', updatedAt: '2026-12-27T00:00:00Z', entries: [], todos: [],
  };
}

async function mountCompareActions(overrides?: Partial<CompareRunActionsDeps>) {
  vi.resetModules();
  const stateSlots: unknown[] = [];
  const refSlots: Array<{ current: unknown }> = [];
  let stateIdx = 0;
  let refIdx = 0;

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useState: <T,>(initial: T | (() => T)) => {
        const i = stateIdx++;
        if (!(i in stateSlots)) stateSlots[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
        const setter = (next: T | ((prev: T) => T)) => {
          stateSlots[i] = typeof next === 'function' ? (next as (prev: T) => T)(stateSlots[i] as T) : next;
        };
        return [stateSlots[i] as T, setter] as const;
      },
      useRef: <T,>(initial: T) => {
        const i = refIdx++;
        if (!(i in refSlots)) refSlots[i] = { current: initial };
        return refSlots[i] as { current: T };
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    };
  });

  const compareMod = await import('../src/state/compareRunActions');
  const ephemeralMod = await import('../src/state/ephemeralStores');
  const gatewayMod = await import('../src/state/productGatewaySwitch');
  const connMod = await import('../src/state/productBootstrapConn');
  connMod.setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'https://gateway-a.example.com', androidOrigin: null });

  const initialSession = makeCompareSession('sess_1', 'coder');
  const sessionsRef = { current: [initialSession] as PersistentChatSession[] };
  const setSessions = vi.fn((next: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
    sessionsRef.current = typeof next === 'function' ? next(sessionsRef.current) : next;
  });
  const pushToast = vi.fn();
  const deps: CompareRunActionsDeps = {
    connectionMode: 'server-hub', models: SAMPLE_MODELS, selectedWorkspacePath: '/repo', selectedAgentId: 'researcher',
    strengthProfile: 'auto', selectedModelId: 'claude-sonnet-4', harnessMode: 'auto', executionPlane: 'cloud-hub', effortLevel: '',
    quotesByScopeRef: { current: {} }, imagesByScopeRef: { current: {} }, clearQuotes: vi.fn(), clearImageAttachments: vi.fn(),
    setActivePageState: vi.fn(), setSessions, setActiveSessionId: vi.fn(), pushToast,
    activeSessionIdRef: { current: 'sess_1' }, sessionsRef, streamingRunRef: { current: null },
    startingRunRef: { current: false }, runEpochRef: { current: 1 }, deletedSessionIdsRef: { current: new Set<string>() },
    ...overrides,
  };

  const render = () => { stateIdx = 0; refIdx = 0; return compareMod.useCompareRunActions(deps); };
  return { render, deps, setSessions, pushToast, ephemeralMod, gatewayMod };
}

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

describe('useCompareRunActions lifecycle hardening', () => {
  afterEach(() => {
    vi.doUnmock('react');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('aborts active compare stream, clears state/models, and skips post-run session fetch on gateway switch', async () => {
    const sse = createControlledSseStream();
    let capturedSignal: AbortSignal | undefined;
    const sessionFetchUrls: string[] = [];

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1/runs/compare')) {
        capturedSignal = init?.signal ?? undefined;
        capturedSignal?.addEventListener('abort', () => sse.error(new DOMException('Aborted', 'AbortError')));
        return Promise.resolve(sse.response);
      }
      if (url.includes('/v1/sessions/')) {
        sessionFetchUrls.push(url);
        return Promise.resolve(Response.json({ session: makeCompareSession('sess_1') }));
      }
      return Promise.resolve(Response.json({ ok: true }));
    }));

    const { render, deps, setSessions, gatewayMod } = await mountCompareActions();
    let actions = render();
    actions.setCompareModelIds(['claude-sonnet-4', 'gpt-4o']);
    actions = render();
    expect(actions.compareModelIds).toEqual(['claude-sonnet-4', 'gpt-4o']);

    const runPromise = actions.sendComparePrompt(['claude-sonnet-4', 'gpt-4o'], { overrideText: 'Compare A vs B' });
    await flushMicrotasks();

    sse.push({
      type: 'compare_start',
      compareGroupId: 'cmp_1',
      sessionId: 'sess_1',
      userEntryId: 'u_1',
      targets: [
        { runId: 'r_1', modelId: 'claude-sonnet-4', targetIndex: 0 },
        { runId: 'r_2', modelId: 'gpt-4o', targetIndex: 1 },
      ],
    });
    await flushMicrotasks();
    actions = render();
    expect(actions.activeCompareRun?.compareGroupId).toBe('cmp_1');

    // Simulate gateway switch reset wired via resetCompareRun
    const noop = vi.fn();
    gatewayMod.resetStateForGatewaySwitch({
      runEpochRef: deps.runEpochRef, runAbortRef: { current: null }, resetCompareRun: actions.resetCompareRun,
      manualAbortedRef: { current: false }, setLastRunAborted: noop, streamingRunRef: deps.streamingRunRef, setStreamingRun: noop,
      liveEntriesRef: { current: [] }, activeRunSettledRef: { current: null }, queuedBySessionRef: { current: {} }, setQueuedBySession: noop,
      clearAllApprovals: noop, submittingApprovalIdsRef: { current: new Set() }, approvalSnapshotRef: { current: { issued: 0, settled: new Set() } },
      selectSessionAbortRef: { current: null }, selectSessionSeqRef: { current: 0 }, promptCompileSeqRef: { current: 0 },
      setActiveSessionId: noop, sessionsRef: deps.sessionsRef, setSessions: noop, setSessionsUnavailable: noop,
      settingsRef: { current: {} as never }, setSettings: noop, setWorkspaces: noop, setSelectedWorkspacePathState: noop,
      workspaceExplicitlyClearedRef: { current: false }, setHistory: noop, setCheckpoints: noop, setMemory: noop, setSkills: noop, setModels: noop,
      composerRef: { current: { agentId: 'osmat', modelId: '', effort: '', models: [] } },
      imagesByScopeRef: deps.imagesByScopeRef, setImagesByScope: noop, quotesByScopeRef: deps.quotesByScopeRef, setQuotesByScope: noop,
      bootstrappedOnceRef: { current: true }, setSelectedAgentIdState: noop, setSelectedModelIdState: noop, setEffortLevelState: noop,
      setHarnessModeState: noop, setStrengthProfileState: noop, setExecutionPlaneState: noop, setOsmatHome: noop, setCompiledPrompt: noop,
      setServerVersion: noop, setHostCapabilities: noop, setMagpieConnected: noop, setAgents: noop, setAndroidStatus: noop,
      hydratedSessionLruRef: { current: [] }, deletedSessionIdsRef: deps.deletedSessionIdsRef, setGatewayBaseUrl: noop,
    }, 'https://gateway-b.example.com', { persistStorage: false });

    await runPromise;
    actions = render();

    expect(capturedSignal?.aborted).toBe(true);
    expect(actions.activeCompareRun).toBeNull();
    expect(actions.compareModelIds).toEqual([]);
    expect(sessionFetchUrls).toEqual([]);
    expect(setSessions).not.toHaveBeenCalled();
  });

  it('aborts pending fetch before headers arrive on resetCompareRun and preserves composer draft', async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveFetch!: (res: Response) => void;
    const sessionFetchUrls: string[] = [];

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1/runs/compare')) {
        capturedSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      }
      if (url.includes('/v1/sessions/')) {
        sessionFetchUrls.push(url);
      }
      return Promise.resolve(Response.json({ ok: true }));
    }));

    const { render, deps, ephemeralMod } = await mountCompareActions();
    ephemeralMod.setComposerTextValue('Unsent compare draft');
    let actions = render();

    const runPromise = actions.sendComparePrompt(['claude-sonnet-4', 'gpt-4o']);
    await flushMicrotasks();

    // Gateway switch happens while POST /v1/runs/compare headers are still pending
    deps.runEpochRef.current += 1;
    actions.resetCompareRun();
    expect(capturedSignal?.aborted).toBe(true);
    expect(deps.startingRunRef.current).toBe(false);

    // A new request on the new gateway acquires startingRunRef before the old fetch settles
    deps.startingRunRef.current = true;

    // Even if fetch resolves late, epoch fence must skip draft clear and activeCompareRun setup
    resolveFetch(createControlledSseStream().response);
    const ok = await runPromise;
    actions = render();

    expect(ok).toBe(false);
    expect(deps.startingRunRef.current).toBe(true);
    expect(ephemeralMod.getComposerText()).toBe('Unsent compare draft');
    expect(actions.activeCompareRun).toBeNull();
    expect(sessionFetchUrls).toEqual([]);
  });

  it('fences compare_done and finally session reconciliation when runEpochRef changes mid-flight', async () => {
    const sse = createControlledSseStream();
    let resolveSessionFetch!: (res: Response) => void;
    let sessionFetchCount = 0;

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/runs/compare')) {
        return Promise.resolve(sse.response);
      }
      if (url.includes('/v1/sessions/sess_1')) {
        sessionFetchCount += 1;
        return new Promise<Response>((resolve) => {
          resolveSessionFetch = resolve;
        });
      }
      return Promise.resolve(Response.json({ ok: true }));
    }));

    const { render, deps, setSessions } = await mountCompareActions();
    const actions = render();

    const runPromise = actions.sendComparePrompt(['claude-sonnet-4', 'gpt-4o'], { overrideText: 'Hello' });
    await flushMicrotasks();

    sse.push({ type: 'compare_done', compareGroupId: 'cmp_1', sessionId: 'sess_1' });
    await flushMicrotasks();
    expect(sessionFetchCount).toBe(1);

    // Bump epoch while compare_done session fetch is in flight
    deps.runEpochRef.current += 1;
    resolveSessionFetch(Response.json({ session: makeCompareSession('sess_1') }));
    sse.close();

    await runPromise;
    expect(setSessions).not.toHaveBeenCalled();
    expect(sessionFetchCount).toBe(1);
  });

  it('isolates concurrent single-card retry: retains UI until sibling finishes, aborts all on abortCompareGroup, and blocks cross-group runs', async () => {
    const streams = [createControlledSseStream(), createControlledSseStream()];
    const signals: AbortSignal[] = [];
    let compareReqIdx = 0;

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/runs/compare')) {
        const idx = compareReqIdx++;
        const stream = streams[idx]!;
        if (init?.signal) {
          signals.push(init.signal);
          init.signal.addEventListener('abort', () => stream.error(new DOMException('Aborted', 'AbortError')));
        }
        return Promise.resolve(stream.response);
      }
      if (url.includes('/v1/sessions/sess_1')) {
        return Promise.resolve(Response.json({ session: makeCompareSession('sess_1') }));
      }
      return Promise.resolve(Response.json({ ok: true }));
    }));

    const { render, pushToast } = await mountCompareActions();
    let actions = render();

    const mainPromise = actions.sendComparePrompt(['claude-sonnet-4', 'gpt-4o'], { overrideText: 'Test' });
    await flushMicrotasks();
    streams[0]!.push({
      type: 'compare_start',
      compareGroupId: 'cmp_1',
      sessionId: 'sess_1',
      userEntryId: 'u_1',
      targets: [
        { runId: 'r_1', modelId: 'claude-sonnet-4', targetIndex: 0 },
        { runId: 'r_2', modelId: 'gpt-4o', targetIndex: 1 },
      ],
    });
    await flushMicrotasks();

    // New compare run and cross-group/cross-session retries are blocked while cmp_1 is active
    expect(await actions.sendComparePrompt(['claude-sonnet-4', 'gpt-4o'], { overrideText: 'Another' })).toBe(false);
    expect(await actions.retryCompareTarget({
      sessionId: 'sess_1',
      userEntryId: 'u_old',
      compareGroupId: 'cmp_other',
      modelId: 'gpt-4o',
    })).toBe(false);
    expect(await actions.retryCompareTarget({
      sessionId: 'sess_2',
      userEntryId: 'u_1',
      compareGroupId: 'cmp_1',
      modelId: 'gpt-4o',
    })).toBe(false);
    expect(pushToast).toHaveBeenCalledTimes(3);

    // Same-group single-card retry is allowed
    const retryPromise = actions.retryCompareTarget({
      sessionId: 'sess_1',
      userEntryId: 'u_1',
      compareGroupId: 'cmp_1',
      modelId: 'gpt-4o',
      prompt: 'Test',
    });
    await flushMicrotasks();
    expect(signals).toHaveLength(2);

    // Retry finishes before sibling stream: activeCompareRun MUST stay mounted
    streams[1]!.close();
    await retryPromise;
    actions = render();
    expect(actions.activeCompareRun).not.toBeNull();
    expect(actions.activeCompareRun?.compareGroupId).toBe('cmp_1');

    // Sibling stream finishes: now activeCompareRun clears
    streams[0]!.close();
    await mainPromise;
    actions = render();
    expect(actions.activeCompareRun).toBeNull();

    // Verify abortCompareGroup aborts BOTH primary and concurrent retry streams
    const abortStreams = [createControlledSseStream(), createControlledSseStream()];
    const abortSignals: AbortSignal[] = [];
    let abortIdx = 0;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/runs/compare')) {
        const stream = abortStreams[abortIdx++]!;
        if (init?.signal) {
          abortSignals.push(init.signal);
          init.signal.addEventListener('abort', () => stream.error(new DOMException('Aborted', 'AbortError')));
        }
        return Promise.resolve(stream.response);
      }
      if (url.includes('/v1/sessions/sess_1')) {
        return Promise.resolve(Response.json({ session: makeCompareSession('sess_1') }));
      }
      return Promise.resolve(Response.json({ ok: true }));
    }));

    const p1 = actions.sendComparePrompt(['claude-sonnet-4', 'gpt-4o'], { overrideText: 'Abort test' });
    await flushMicrotasks();
    abortStreams[0]!.push({
      type: 'compare_start',
      compareGroupId: 'cmp_2',
      sessionId: 'sess_1',
      userEntryId: 'u_2',
      targets: [
        { runId: 'r_3', modelId: 'claude-sonnet-4', targetIndex: 0 },
        { runId: 'r_4', modelId: 'gpt-4o', targetIndex: 1 },
      ],
    });
    await flushMicrotasks();
    const p2 = actions.retryCompareTarget({
      sessionId: 'sess_1',
      userEntryId: 'u_2',
      compareGroupId: 'cmp_2',
      modelId: 'gpt-4o',
    });
    await flushMicrotasks();
    expect(abortSignals).toHaveLength(2);

    await actions.abortCompareGroup('cmp_2');
    await Promise.all([p1, p2]);
    expect(abortSignals[0]?.aborted).toBe(true);
    expect(abortSignals[1]?.aborted).toBe(true);
  });

  it('treats an expanded template as literal compare input but still expands direct commands', async () => {
    const prompts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith('/v1/runs/compare')) return Response.json({ ok: true });
      prompts.push(JSON.parse(String(init?.body)).prompt);
      return new Response('', { headers: { 'Content-Type': 'text/event-stream' } });
    }));
    const commandsRef = { current: [{ id: 'translate', body: 'Translate $ARGUMENTS' }] };
    const overrideText = '/translate README.md';
    for (const alreadyExpanded of [true, false]) {
      const { render } = await mountCompareActions({ commandsRef });
      await render().sendComparePrompt(['claude-sonnet-4', 'gpt-4o'], { overrideText, alreadyExpanded });
    }
    expect(prompts).toEqual([overrideText, 'Translate README.md']);
  });

  it('sends resolved agentId (targetSession.agentId -> selectedAgentId -> osmat) to /v1/runs/compare', async () => {
    const sentAgentIds: string[] = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/runs/compare')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { agentId?: string };
        sentAgentIds.push(body.agentId ?? '');
        const s = createControlledSseStream();
        s.close();
        return Promise.resolve(s.response);
      }
      return Promise.resolve(Response.json({ ok: true }));
    }));

    // 1. targetSession.agentId takes precedence over selectedAgentId
    let mounted = await mountCompareActions({ selectedAgentId: 'researcher' });
    await mounted.render().sendComparePrompt(['claude-sonnet-4', 'gpt-4o'], { overrideText: 'P1' });

    // 2. Falls back to selectedAgentId when targetSession.agentId is unset
    const noAgentSession = makeCompareSession('sess_1', undefined);
    mounted = await mountCompareActions({
      selectedAgentId: 'researcher',
      sessionsRef: { current: [noAgentSession] },
    });
    await mounted.render().sendComparePrompt(['claude-sonnet-4', 'gpt-4o'], { overrideText: 'P2' });

    // 3. Falls back to 'osmat' when both are unset/empty
    mounted = await mountCompareActions({
      selectedAgentId: '',
      sessionsRef: { current: [noAgentSession] },
    });
    await mounted.render().sendComparePrompt(['claude-sonnet-4', 'gpt-4o'], { overrideText: 'P3' });

    expect(sentAgentIds).toEqual(['coder', 'researcher', 'osmat']);
  });
});
