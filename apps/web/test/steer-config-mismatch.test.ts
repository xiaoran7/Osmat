/**
 * Regression tests for sending expectedConfig on mid-run steers and keeping
 * config-mismatched prompts queued for the next turn (`productRunActions.ts`,
 * `productSseClient.ts`, `storeToastMessages{En,Zh}.ts`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import { settleSessionQueue } from '../src/state/productSessionTree';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import { STORE_TOAST_MESSAGES_EN } from '../src/i18n/storeToastMessagesEn';
import { STORE_TOAST_MESSAGES_ZH } from '../src/i18n/storeToastMessagesZh';
import type { QueuedFollowUpItem } from '../src/types/product';

const CJK_RE = /[\u4e00-\u9fff]/;

function makeSession(overrides: Partial<PersistentChatSession> = {}): PersistentChatSession {
  const now = '2026-12-28T08:00:00.000Z';
  return {
    sessionId: 'sess_1',
    title: 'Demo',
    createdAt: now,
    updatedAt: now,
    agentId: 'osmat',
    modelId: 'anthropic/claude-opus-4-6',
    effort: 'high',
    harnessMode: 'auto',
    strengthProfile: 'auto',
    executionPlane: 'cloud-hub',
    entries: [],
    todos: [],
    ...overrides,
  };
}

function createHarness(
  sessionOverrides: Partial<PersistentChatSession> = {},
  depOverrides: Partial<ProductRunActionsDeps> = {},
) {
  let sessionsState: PersistentChatSession[] = [makeSession(sessionOverrides)];
  let queuedBySession: Record<string, QueuedFollowUpItem[]> = {};
  const queuedBySessionRef = { current: queuedBySession };
  const pushToast = vi.fn();
  const deps: ProductRunActionsDeps = {
    connectionMode: 'server-hub',
    settings: DEFAULT_PRODUCT_SETTINGS,
    hostCapabilities: {
      platform: 'linux', workspaceRoot: '/tmp', localOnly: false,
      canSpawnTerminal: false, supportsNativeNotifications: false, supportsTray: false,
    } as ProductRunActionsDeps['hostCapabilities'],
    models: [
      { id: 'anthropic/claude-opus-4-6', displayName: 'Claude Opus', provider: 'anthropic', supportedEfforts: ['low', 'medium', 'high'] },
      { id: 'openai/gpt-5', displayName: 'GPT-5', provider: 'openai', supportedEfforts: ['low', 'medium', 'high'] },
    ],
    selectedWorkspacePath: '/tmp',
    selectedAgentId: 'osmat',
    strengthProfile: 'auto',
    selectedModelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'auto',
    permissionPolicy: null,
    executionPlane: 'cloud-hub',
    effortLevel: 'high',
    quotesByScopeRef: { current: {} },
    imagesByScopeRef: { current: {} },
    clearQuotes: vi.fn(),
    clearImageAttachments: vi.fn(),
    pendingApproval: null,
    pendingApprovals: [],
    setPendingApprovals: vi.fn(),
    setActivePageState: vi.fn(),
    setSessions: (updater) => {
      sessionsState = typeof updater === 'function' ? updater(sessionsState) : updater;
      deps.sessionsRef.current = sessionsState;
    },
    setStreamingRun: vi.fn(),
    setLastRunAborted: vi.fn(),
    setQueuedBySession: (updater) => {
      queuedBySession = typeof updater === 'function' ? updater(queuedBySession) : updater;
      queuedBySessionRef.current = queuedBySession;
    },
    setCheckpoints: vi.fn(),
    setCompiledPrompt: vi.fn(),
    setActiveSessionId: vi.fn(),
    enqueuePrompt: vi.fn(),
    removeQueuedPrompt: vi.fn(),
    pushToast,
    refreshAgentHub: vi.fn(async () => {}),
    refreshBootstrap: vi.fn(async () => {}),
    activeSessionIdRef: { current: 'sess_1' },
    sessionsRef: { current: sessionsState },
    streamingRunRef: {
      current: {
        runId: 'run_active',
        sessionId: 'sess_1',
        startedAtMs: Date.now(),
        thinkingText: '',
        assistantText: '',
        activeTools: [],
        todos: [],
      },
    },
    queuedBySessionRef,
    runAbortRef: { current: null },
    manualAbortedRef: { current: false },
    startingRunRef: { current: false },
    runEpochRef: { current: 1 },
    activeRunSettledRef: { current: null },
    deletedSessionIdsRef: { current: new Set() },
    sendPromptRef: { current: vi.fn(async () => false) as ProductRunActionsDeps['sendPromptRef']['current'] },
    ...depOverrides,
  };

  let actions!: ReturnType<typeof useProductRunActions>;
  function Harness() {
    actions = useProductRunActions(deps);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return { actions, deps, pushToast, getQueued: () => queuedBySession };
}

const originalFetch = globalThis.fetch;

function stubLocale(locale: 'en' | 'zh') {
  vi.stubGlobal('document', { documentElement: { lang: locale === 'en' ? 'en' : 'zh-CN' } });
}

beforeEach(() => {
  vi.stubGlobal('window', {
    location: {
      origin: 'http://127.0.0.1:4390',
      hostname: '127.0.0.1',
      port: '4390',
      protocol: 'http:',
      pathname: '/',
      search: '',
      href: 'http://127.0.0.1:4390/',
    },
  });
  stubLocale('en');
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Mid-run steer config validation & mismatch queue fallback', () => {
  it('sends expectedConfig matching sendPrompt resolution including strengthProfile and plan permissionPolicy', async () => {
    const { actions } = createHarness(
      { modelId: 'openai/gpt-5', effort: 'medium', harnessMode: 'auto', strengthProfile: 'strong-pi' },
      { permissionPolicy: 'plan' },
    );

    let capturedBody: Record<string, unknown> | undefined;
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({ ok: true, runId: 'run_active', sessionId: 'sess_1', queuedCount: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const accepted = await actions.steerActiveRun('switch direction');
    expect(accepted).toBe(true);
    expect(capturedBody?.expectedConfig).toEqual({
      modelId: 'openai/gpt-5',
      effort: 'medium',
      harnessMode: 'pi-sovereign',
      permissionPolicy: 'plan',
    });
  });

  it.each(['en', 'zh'] as const)(
    'keeps mismatched direct steer queued for the next turn with localized %s toast',
    async (locale) => {
      stubLocale(locale);
      const { actions, pushToast, getQueued } = createHarness({ modelId: 'openai/gpt-5', effort: 'low' });

      globalThis.fetch = vi.fn(async () =>
        new Response(JSON.stringify({ ok: false, error: 'steer_config_mismatch', mismatchField: 'modelId' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        }),
      ) as typeof fetch;

      const onAccepted = vi.fn();
      const result = await actions.steerActiveRun('run with new model', undefined, { onAccepted });
      expect(result).toBe(true);
      expect(onAccepted).toHaveBeenCalledTimes(1);

      const queued = getQueued().sess_1;
      expect(queued).toHaveLength(1);
      expect(queued![0].text).toBe('run with new model');
      expect(queued![0].steerRunId).toBeUndefined();
      expect(queued![0].paused).toBeUndefined();
      expect(settleSessionQueue(getQueued(), 'sess_1', false).next?.id).toBe(queued![0].id);

      expect(pushToast).toHaveBeenCalledTimes(1);
      const toastMsg = pushToast.mock.calls[0][0] as string;
      if (locale === 'en') {
        expect(toastMsg).toBe(STORE_TOAST_MESSAGES_EN.toastSteerConfigChangedQueued);
        expect(toastMsg).not.toMatch(CJK_RE);
      } else {
        expect(toastMsg).toBe(STORE_TOAST_MESSAGES_ZH.toastSteerConfigChangedQueued);
        expect(toastMsg).toMatch(CJK_RE);
      }
    },
  );

  it('keeps an existing queued item in queue when promoted via queuedId and rejected with steer_config_mismatch', async () => {
    const existingItem: QueuedFollowUpItem = {
      id: 'queued_item_1',
      sessionId: 'sess_1',
      text: 'promoted follow-up',
      createdAt: Date.now(),
    };
    const { actions, deps, pushToast, getQueued } = createHarness({ harnessMode: 'omo-guarded' });
    deps.setQueuedBySession({ sess_1: [existingItem] });

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ ok: false, error: 'steer_config_mismatch', mismatchField: 'harnessMode' }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as typeof fetch;

    // Matches `useProductStore.promoteQueuedPromptToSteer`, which delegates to `steerActiveRun(text, images, itemId)`.
    const promoted = await actions.steerActiveRun(existingItem.text, existingItem.images, existingItem.id);
    expect(promoted).toBe(false);
    expect(getQueued().sess_1).toEqual([existingItem]);
    expect(settleSessionQueue(getQueued(), 'sess_1', false).next?.id).toBe(existingItem.id);
    expect(pushToast).toHaveBeenCalledWith(STORE_TOAST_MESSAGES_EN.toastSteerConfigChangedQueued);
  });
});
