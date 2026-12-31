/**
 * Regression tests for reconciling active session models across provider profile switches,
 * session restoration, sendPrompt fallback, and ComposerModelList profile switch guards.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelDescriptor, PersistentChatSession } from '@osmat/protocol';
import type { ModelProviderProfile } from '../src/state/modelProviderProfiles';
import type { OsmatProductStore, ProductEffortLevel } from '../src/types/product';
import {
  applyBootstrapModelReconciliation,
  resolveRunModelAndEffort,
} from '../src/state/composerPreferences';

function makeModel(
  id: string,
  provider: string,
  supportedEfforts: ModelDescriptor['supportedEfforts'] = [],
): ModelDescriptor {
  return {
    id,
    displayName: id,
    provider,
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    modalities: { input: ['text'], output: ['text'] },
    reasoning: supportedEfforts.length > 0,
    supportedEfforts,
    preferredWireApi: 'responses',
  };
}

function makeSession(
  sessionId: string,
  modelId: string,
  effort: ProductEffortLevel = '',
): PersistentChatSession {
  return {
    sessionId,
    title: sessionId,
    createdAt: '2026-12-25T00:00:00Z',
    updatedAt: '2026-12-25T00:01:00Z',
    agentId: 'osmat',
    modelId,
    effort,
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    strengthProfile: 'auto',
    entries: [
      {
        id: `e_${sessionId}`,
        parentId: null,
        kind: 'user',
        harnessMode: 'pi-sovereign',
        content: 'hello',
        timestamp: '2026-12-25T00:00:10Z',
      },
    ],
  };
}

function makeBootstrapResponse(params: {
  sessions: PersistentChatSession[];
  models: ModelDescriptor[];
  upstreamBaseUrl: string;
  defaultModelId?: string;
  errorCode?: string;
}) {
  return Response.json({
    ok: true,
    version: '2.11.2',
    sessions: params.sessions,
    memory: { memoryMd: '', userMd: '', memoryEntries: [], userEntries: [] },
    skills: [],
    checkpoints: [],
    settings: {
      upstreamBaseUrl: params.upstreamBaseUrl,
      defaultModelId: params.defaultModelId ?? params.models[0]?.id ?? '',
      defaultHarnessMode: 'pi-sovereign',
      defaultExecutionPlane: 'cloud-hub',
    },
    hostCapabilities: { platform: 'node', workspaceRoot: '/ws' },
    models: params.models,
    magpieConnected: params.models.length > 0,
    ...(params.errorCode
      ? { magpieDiscovery: { connected: false, errorCode: params.errorCode, fallbackUsed: false } }
      : { magpieDiscovery: { connected: params.models.length > 0, fallbackUsed: false } }),
    agents: [{ id: 'osmat', name: 'Osmat', available: true }],
    workspaces: [],
  });
}

function stubBrowserGlobals(fetchImpl: typeof fetch) {
  const storage = new Map<string, string>();
  const mockStorage = {
    get length() { return storage.size; },
    key: (i: number) => Array.from(storage.keys())[i] ?? null,
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
    removeItem: (k: string) => { storage.delete(k); },
    clear: () => { storage.clear(); },
  };
  vi.stubGlobal('window', {
    location: new URL('http://127.0.0.1:4390/'),
    localStorage: mockStorage,
    sessionStorage: mockStorage,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    requestAnimationFrame: (cb: () => void) => { cb(); return 0; },
  });
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
    getElementById: () => null,
  });
  vi.stubGlobal('fetch', fetchImpl);
}

async function createProductStoreHarness(params: {
  fetchImpl: typeof fetch;
  initialLocalSessionId?: string;
  streamProductRunSpy?: ReturnType<typeof vi.fn>;
}) {
  stubBrowserGlobals(params.fetchImpl);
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
        if (!(i in stateSlots)) {
          stateSlots[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
        }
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
      useMemo: <T,>(fn: () => T) => fn(),
      useEffect: () => {},
      useLayoutEffect: () => {},
    };
  });

  if (params.streamProductRunSpy) {
    const spy = params.streamProductRunSpy;
    vi.doMock('../src/state/productSseClient', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/state/productSseClient')>();
      return {
        ...actual,
        streamProductRun: spy,
      };
    });
  }

  const { useProductStore } = await import('../src/state/useProductStore');
  return (): OsmatProductStore => {
    stateIdx = 0;
    refIdx = 0;
    return useProductStore(
      params.initialLocalSessionId ? { initialLocalSessionId: params.initialLocalSessionId } : undefined,
    );
  };
}

describe('profile switch model reconciliation', () => {
  afterEach(() => {
    vi.doUnmock('react');
    vi.doUnmock('../src/state/productSseClient');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('applyBootstrapModelReconciliation syncs active session when composer changes or active session is stale', () => {
    const modelB = makeModel('anthropic/claude-sonnet-4', 'anthropic', ['low', 'medium']);
    const usage = new Map<string, unknown>([['sess_a', { inputTokens: 10 }]]);
    const syncSpy = vi.fn();
    const setModel = vi.fn();
    const setEffort = vi.fn();
    const composerRef = {
      current: { agentId: 'osmat', modelId: 'openai/gpt-5.4', effort: 'high' as ProductEffortLevel },
    };

    applyBootstrapModelReconciliation({
      models: [modelB],
      fallbackModelId: 'anthropic/claude-sonnet-4',
      composerRef,
      activeSessionId: 'sess_a',
      activeSession: { modelId: 'openai/gpt-5.4', effort: 'high' },
      lastUsageBySession: usage,
      setSelectedModelIdState: setModel,
      setEffortLevelState: setEffort,
      syncActiveSessionConfig: syncSpy,
    });

    expect(composerRef.current.modelId).toBe('anthropic/claude-sonnet-4');
    expect(composerRef.current.effort).toBe('');
    expect(setModel).toHaveBeenCalledWith('anthropic/claude-sonnet-4');
    expect(setEffort).toHaveBeenCalledWith('');
    expect(usage.has('sess_a')).toBe(false);
    expect(syncSpy).toHaveBeenCalledWith({ modelId: 'anthropic/claude-sonnet-4', effort: '' });

    // Even when composer already holds the new model, a stale activeSession must still be synced
    syncSpy.mockClear();
    setModel.mockClear();
    usage.set('sess_a', { inputTokens: 20 });
    applyBootstrapModelReconciliation({
      models: [modelB],
      fallbackModelId: 'anthropic/claude-sonnet-4',
      composerRef,
      activeSessionId: 'sess_a',
      activeSession: { modelId: 'openai/gpt-5.4', effort: 'high' },
      lastUsageBySession: usage,
      setSelectedModelIdState: setModel,
      setEffortLevelState: setEffort,
      syncActiveSessionConfig: syncSpy,
    });

    expect(setModel).not.toHaveBeenCalled();
    expect(usage.has('sess_a')).toBe(false);
    expect(syncSpy).toHaveBeenCalledWith({ modelId: 'anthropic/claude-sonnet-4', effort: '' });

    // No-op when both composer and activeSession already match the live catalog
    syncSpy.mockClear();
    applyBootstrapModelReconciliation({
      models: [modelB],
      fallbackModelId: 'anthropic/claude-sonnet-4',
      composerRef,
      activeSessionId: 'sess_a',
      activeSession: { modelId: 'anthropic/claude-sonnet-4', effort: '' },
      lastUsageBySession: usage,
      setSelectedModelIdState: setModel,
      setEffortLevelState: setEffort,
      syncActiveSessionConfig: syncSpy,
    });
    expect(syncSpy).not.toHaveBeenCalled();
  });

  it('resolveRunModelAndEffort guards stale session models against the live catalog', () => {
    const modelB = makeModel('anthropic/claude-sonnet-4', 'anthropic', ['low', 'medium']);
    const modelC = makeModel('anthropic/claude-opus-4', 'anthropic', ['high']);

    // Stale session model falls back to valid selectedModelId and resets effort
    expect(resolveRunModelAndEffort({
      models: [modelB, modelC],
      sessionModelId: 'openai/gpt-5.4',
      sessionEffort: 'high',
      selectedModelId: 'anthropic/claude-opus-4',
      effortLevel: 'high',
      fallbackModelId: 'anthropic/claude-sonnet-4',
    })).toEqual({ modelId: 'anthropic/claude-opus-4', effort: '' });

    // Both sessionModelId and selectedModelId stale -> falls back to catalog fallback
    expect(resolveRunModelAndEffort({
      models: [modelB],
      sessionModelId: 'openai/gpt-5.4',
      sessionEffort: 'high',
      selectedModelId: 'openai/gpt-4.1',
      effortLevel: 'high',
      fallbackModelId: 'anthropic/claude-sonnet-4',
    })).toEqual({ modelId: 'anthropic/claude-sonnet-4', effort: '' });

    // Valid session model keeps model and clamps effort to supportedEfforts
    expect(resolveRunModelAndEffort({
      models: [modelB],
      sessionModelId: 'anthropic/claude-sonnet-4',
      sessionEffort: 'high',
      selectedModelId: 'anthropic/claude-sonnet-4',
      effortLevel: 'low',
      fallbackModelId: 'anthropic/claude-sonnet-4',
    })).toEqual({ modelId: 'anthropic/claude-sonnet-4', effort: '' });

    // Empty catalog preserves raw session model
    expect(resolveRunModelAndEffort({
      models: [],
      sessionModelId: 'openai/gpt-5.4',
      sessionEffort: 'high',
      selectedModelId: '',
      effortLevel: '',
      fallbackModelId: '',
    })).toEqual({ modelId: 'openai/gpt-5.4', effort: '' });
  });

  it.each(['picker', 'catalog'])('keeps billed usage when the %s changes the active model', async (source) => {
    const session = makeSession('sess-usage', 'first');
    const next = makeModel('second', 'openai');
    let models = [makeModel('first', 'openai'), next];
    const renderStore = await createProductStoreHarness({
      initialLocalSessionId: session.sessionId,
      fetchImpl: async (input, init) => {
        if (String(input).includes('/v1/product/bootstrap')) {
          return makeBootstrapResponse({ sessions: [session], models, upstreamBaseUrl: 'https://example.org/v1' });
        }
        if (init?.method === 'PATCH') return Response.json({ ok: true, session: { ...session, modelId: next.id } });
        return Response.json({ ok: true, runs: [] });
      },
    });
    await renderStore().refreshBootstrap();
    const { recordSessionRunUsage, getSessionRunUsage, getLocalUsageAggregate } = await import('../src/state/ephemeralStores');
    const usage = { inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true };
    recordSessionRunUsage(session.sessionId, { turnsExecuted: 1, usage, price: { input: 3, output: 15 } });
    if (source === 'picker') {
      renderStore().setSelectedModelId(next.id);
    } else {
      models = [next];
      await renderStore().refreshBootstrap();
    }
    expect(renderStore().selectedModelId).toBe(next.id);
    expect(getSessionRunUsage(session.sessionId)).toBeUndefined();
    expect(getLocalUsageAggregate()).toMatchObject({
      runCount: 1, reportedRunCount: 1, hasUnreportedRuns: false, totalTokens: 12_000, totalCostUsd: 0.06,
    });

    recordSessionRunUsage(session.sessionId, { turnsExecuted: 1, usage, price: { input: 1, output: 5 } });
    expect(getSessionRunUsage(session.sessionId)?.sessionUsage?.totalCostUsd).toBeCloseTo(0.08);
    expect(getLocalUsageAggregate()).toMatchObject({
      runCount: 2, reportedRunCount: 2, hasUnreportedRuns: false, totalTokens: 24_000,
    });
  });

  it('restores an explicitly chosen level after a fixed model and sends the displayed pair', async () => {
    const models = [makeModel('adjustable', 'openai', ['low', 'high']), makeModel('fixed', 'openai', [])];
    const session = makeSession('sess-active', 'adjustable', 'high');
    const streamSpy = vi.fn(async () => {});
    const patches: unknown[] = [];
    const renderStore = await createProductStoreHarness({
      initialLocalSessionId: session.sessionId,
      streamProductRunSpy: streamSpy,
      fetchImpl: async (input, init) => {
        if (String(input).includes('/v1/product/bootstrap')) {
          return makeBootstrapResponse({ sessions: [session], models, upstreamBaseUrl: 'https://example.org/v1', defaultModelId: 'adjustable' });
        }
        if (init?.method === 'PATCH') {
          const patch = JSON.parse(String(init.body));
          patches.push(patch);
          return Response.json({ ok: true, session: { ...session, ...patch } });
        }
        return Response.json({ ok: true, runs: [] });
      },
    });
    await renderStore().refreshBootstrap();
    renderStore().setSelectedModelId('fixed');
    expect(renderStore().activeSession).toMatchObject({ modelId: 'fixed', effort: '' });
    renderStore().setSelectedModelId('adjustable');
    expect(renderStore().effortLevel).toBe('high');
    renderStore().setEffortLevel('low');
    expect(patches.at(-1)).toEqual({ modelId: 'adjustable', effort: 'low' });
    await renderStore().sendPrompt('confirm choice');
    expect(streamSpy.mock.calls[0]?.[0]).toMatchObject({ sessionId: session.sessionId, modelId: 'adjustable', effort: 'low' });
  });

  it('reconciles activeSession.modelId on profile switch and dispatches the new provider model in sendPrompt', async () => {
    const modelA = makeModel('openai/gpt-5.4', 'openai', ['low', 'medium', 'high']);
    const modelB = makeModel('anthropic/claude-sonnet-4', 'anthropic', ['low', 'medium']);
    const activeSession = makeSession('sess-active', 'openai/gpt-5.4', 'high');
    const patchedBodies: Array<Record<string, unknown>> = [];
    const streamSpy = vi.fn(async () => {});
    let bootCount = 0;

    const renderStore = await createProductStoreHarness({
      initialLocalSessionId: 'sess-active',
      streamProductRunSpy: streamSpy,
      fetchImpl: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/v1/product/bootstrap')) {
          bootCount += 1;
          if (bootCount === 1) {
            return makeBootstrapResponse({
              sessions: [activeSession],
              models: [modelA],
              upstreamBaseUrl: 'https://api.openai.com/v1',
              defaultModelId: 'openai/gpt-5.4',
            });
          }
          return makeBootstrapResponse({
            sessions: [activeSession],
            models: [modelB],
            upstreamBaseUrl: 'https://api.anthropic.com',
            defaultModelId: 'anthropic/claude-sonnet-4',
          });
        }
        if (url.includes('/v1/sessions/sess-active') && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
          patchedBodies.push(body);
          return Response.json({
            ok: true,
            session: { ...activeSession, ...body },
          });
        }
        return Response.json({ ok: true, runs: [] });
      }) as typeof fetch,
    });

    let store = renderStore();
    const firstResult = await store.refreshBootstrap();
    expect(firstResult).toEqual({ ok: true, models: [modelA] });
    store = renderStore();
    expect(store.activeSessionId).toBe('sess-active');
    expect(store.selectedModelId).toBe('openai/gpt-5.4');
    expect(store.activeSession?.modelId).toBe('openai/gpt-5.4');

    // Switch provider profile -> second bootstrap returns Provider B catalog
    const secondResult = await store.refreshBootstrap();
    expect(secondResult).toEqual({ ok: true, models: [modelB] });
    store = renderStore();

    expect(store.selectedModelId).toBe('anthropic/claude-sonnet-4');
    expect(store.effortLevel).toBe('');
    expect(store.activeSession?.modelId).toBe('anthropic/claude-sonnet-4');
    expect(patchedBodies).toContainEqual({ modelId: 'anthropic/claude-sonnet-4', effort: '' });

    // Next prompt dispatches Provider B model, never stale openai/gpt-5.4
    await store.sendPrompt('ping after profile switch');
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(streamSpy.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 'sess-active',
      modelId: 'anthropic/claude-sonnet-4',
      effort: '',
    });
  });

  it('reconciles a restored older session with a stale model against the live catalog', async () => {
    const modelB = makeModel('anthropic/claude-sonnet-4', 'anthropic', ['low', 'medium']);
    const staleSession = makeSession('sess-old', 'openai/gpt-5.4', 'high');
    const currentSession = makeSession('sess-cur', 'anthropic/claude-sonnet-4', 'medium');
    const streamSpy = vi.fn(async () => {});

    const renderStore = await createProductStoreHarness({
      initialLocalSessionId: 'sess-cur',
      streamProductRunSpy: streamSpy,
      fetchImpl: vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/v1/product/bootstrap')) {
          return makeBootstrapResponse({
            sessions: [currentSession, staleSession],
            models: [modelB],
            upstreamBaseUrl: 'https://api.anthropic.com',
            defaultModelId: 'anthropic/claude-sonnet-4',
          });
        }
        return Response.json({ ok: true, session: staleSession, runs: [] });
      }) as typeof fetch,
    });

    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();

    store.selectSession('sess-old');
    store = renderStore();

    expect(store.activeSessionId).toBe('sess-old');
    expect(store.selectedModelId).toBe('anthropic/claude-sonnet-4');
    expect(store.effortLevel).toBe('');

    await store.sendPrompt('send in restored stale session');
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(streamSpy.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 'sess-old',
      modelId: 'anthropic/claude-sonnet-4',
      effort: '',
    });
  });

  it('returns { ok: false, models: [] } when refreshBootstrap is superseded and preserves keepPriorCatalog on timeout', async () => {
    const modelA = makeModel('openai/gpt-5.4', 'openai', ['high']);
    let resolveFirst!: (res: Response) => void;
    let callIdx = 0;

    const renderStore = await createProductStoreHarness({
      fetchImpl: vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/v1/product/bootstrap')) {
          callIdx += 1;
          if (callIdx === 1) {
            return new Promise<Response>((resolve) => { resolveFirst = resolve; });
          }
          if (callIdx === 2) {
            return makeBootstrapResponse({
              sessions: [],
              models: [modelA],
              upstreamBaseUrl: 'https://api.openai.com/v1',
              defaultModelId: 'openai/gpt-5.4',
            });
          }
          return makeBootstrapResponse({
            sessions: [],
            models: [],
            upstreamBaseUrl: 'https://api.openai.com/v1',
            defaultModelId: 'openai/gpt-5.4',
            errorCode: 'UPSTREAM_TIMEOUT',
          });
        }
        return Response.json({ ok: true, runs: [] });
      }) as typeof fetch,
    });

    const { setBootstrapSwrTenantScope } = await import('../src/state/productAndroidBridge');
    let store = renderStore();
    setBootstrapSwrTenantScope('tenant-a');
    const supersededPromise = store.refreshBootstrap();
    setBootstrapSwrTenantScope('tenant-b');
    const winningResult = await store.refreshBootstrap();
    resolveFirst(makeBootstrapResponse({
      sessions: [],
      models: [],
      upstreamBaseUrl: 'https://stale.example.com/v1',
    }));
    const supersededResult = await supersededPromise;

    expect(winningResult).toEqual({ ok: true, models: [modelA] });
    expect(supersededResult).toEqual({ ok: false, models: [] });

    // Transient timeout on same upstream preserves prior catalog
    store = renderStore();
    const timeoutResult = await store.refreshBootstrap();
    expect(timeoutResult).toEqual({ ok: true, models: [modelA] });
  });

  it('ComposerModelList.handleSelectProfile skips defaultModelId on failed, void, or absent-model bootstrap', async () => {
    vi.resetModules();
    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    let stateIdx = 0;
    let refIdx = 0;

    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useState: <T,>(initial: T | (() => T)) => {
          const i = stateIdx++;
          if (!(i in states)) states[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
          return [states[i] as T, (next: T | ((p: T) => T)) => {
            states[i] = typeof next === 'function' ? (next as (p: T) => T)(states[i] as T) : next;
          }] as const;
        },
        useRef: <T,>(initial: T) => {
          const i = refIdx++;
          if (!refs[i]) refs[i] = { current: initial };
          return refs[i] as { current: T };
        },
        useEffect: () => {},
        useContext: <T,>(ctx: Parameters<typeof actual.useContext<T>>[0]) =>
          (ctx as unknown as { _currentValue?: T })._currentValue as T,
      };
    });

    const { ComposerModelList } = await import('../src/components/ComposerModelPopover');
    type ElementNode = ReactElement<{ className?: string; onClick?: () => void; children?: unknown }>;
    const collectButtons = (node: unknown, out: ElementNode[] = []): ElementNode[] => {
      if (!node) return out;
      if (Array.isArray(node)) {
        for (const c of node) collectButtons(c, out);
        return out;
      }
      if (typeof node === 'object' && 'type' in node && 'props' in node) {
        const el = node as ElementNode;
        if (el.type === 'button' && el.props.className?.includes('composer-profile-pill')) out.push(el);
        collectButtons(el.props.children, out);
      }
      return out;
    };

    const profiles: ModelProviderProfile[] = [
      {
        id: 'p-a', name: 'OpenAI', presetId: 'openai', baseUrl: 'https://api.openai.com',
        apiKey: '', hasApiKey: true, apiKeyMasked: 'sk-***', defaultModelId: 'gpt-4.1',
      },
      {
        id: 'p-b', name: 'Anthropic', presetId: 'anthropic', baseUrl: 'https://api.anthropic.com',
        apiKey: '', hasApiKey: true, apiKeyMasked: 'sk-***', defaultModelId: 'claude-deprecated',
      },
    ];

    const runClick = async (refreshResult: unknown) => {
      states.length = 0;
      refs.length = 0;
      stateIdx = 0;
      refIdx = 0;
      const setSelectedModelId = vi.fn();
      const refreshBootstrap = vi.fn().mockResolvedValue(refreshResult);
      const store = {
        models: [makeModel('gpt-4.1', 'openai')],
        selectedModelId: 'gpt-4.1',
        setSelectedModelId,
        agents: [{ id: 'osmat', label: 'Osmat', available: true }],
        selectedAgentId: 'osmat',
        strengthProfile: 'auto',
        setStrengthProfile: vi.fn(),
        setSettingsOpen: vi.fn(),
        updateSettings: vi.fn().mockResolvedValue(true),
        refreshBootstrap,
        settings: {
          startInstruction: '', defaultModelId: 'gpt-4.1', defaultHarnessMode: 'auto',
          defaultExecutionPlane: 'auto', upstreamBaseUrl: 'https://api.openai.com',
          upstreamApiKey: '', sidebarPages: ['chat'],
          modelProfiles: profiles, activeModelProfileId: 'p-a',
        },
      } as unknown as OsmatProductStore;

      const tree = ComposerModelList({
        store,
        advOpen: false,
        onAdvOpenChange: vi.fn(),
        strengthItems: [{ value: 'auto', label: 'Auto', desc: 'Auto' }],
        onSelectAgent: vi.fn(),
        onBack: vi.fn(),
        onClose: vi.fn(),
      });
      collectButtons(tree)[1]?.props.onClick?.();
      await vi.waitFor(() => { expect(refreshBootstrap).toHaveBeenCalledTimes(1); });
      return setSelectedModelId;
    };

    // 1. Failed or superseded refresh -> skip defaultModelId
    expect(await runClick({ ok: false, models: [] })).not.toHaveBeenCalled();
    // 2. Void/undefined refresh -> skip defaultModelId
    expect(await runClick(undefined)).not.toHaveBeenCalled();
    // 3. Succeeded refresh omitting target.defaultModelId -> skip defaultModelId
    expect(await runClick({
      ok: true,
      models: [makeModel('claude-sonnet-4', 'anthropic')],
    })).not.toHaveBeenCalled();
    // 4. Succeeded refresh containing target.defaultModelId -> apply defaultModelId
    expect(await runClick({
      ok: true,
      models: [makeModel('claude-deprecated', 'anthropic')],
    })).toHaveBeenCalledWith('claude-deprecated');
  });
});
