/**
 * Regression Suite for Scoped Remote Preferences (#90) and Shared Draft Sync (#94).
 * Covers gateway/account partitioning, revision & ABA sequence guards, single-POST optimistic writes,
 * business 404 (`session_not_found`/`device_not_found`) non-blacklisting, and old-gateway guards.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentHubComposerDock } from '../src/components/AgentHubComposerDock';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  getPendingPreferenceCount,
  getRemoteComposerSyncStatus,
  isUnsupportedComposerGatewayError,
  rememberRemoteSession,
  resetRemotePreferenceStateForTest,
  sessionChoice,
  setRemotePreferenceScope,
  syncPendingChoices,
  syncSessionChoice,
} from '../src/state/remoteSessionPreferences';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import { computeRemoteEndpointScope } from '../src/state/useAgentHubEndpoint';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import { readRemoteChoice } from '../src/state/useRemoteComposerPreferences';
import {
  buildDraftStorageKey,
  buildSessionDraftScopeKey,
  classifyDraftError,
  createSharedDraftSync,
  getDraftEndpointCapability,
  legacySessionDraftScopeKey,
  readScopedSessionDraft,
  resetDraftEndpointCapabilities,
  setDraftEndpointCapability,
  type SharedDraftErrorKind,
  type SharedDraftSnapshot,
  type SharedDraftStatus,
} from '../src/state/useSharedDraft';
import { writeSessionDraft } from '../src/utils/experienceContinuity';

function stubStorageWindow() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  const winListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  vi.stubGlobal('window', {
    localStorage: storage,
    sessionStorage: storage,
    location: new URL('http://localhost/'),
    addEventListener: (ev: string, fn: () => void) => { (winListeners.get(ev) ?? winListeners.set(ev, new Set()).get(ev)!).add(fn); },
    removeEventListener: (ev: string, fn: () => void) => { winListeners.get(ev)?.delete(fn); },
  });
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: (ev: string, fn: () => void) => { (docListeners.get(ev) ?? docListeners.set(ev, new Set()).get(ev)!).add(fn); },
    removeEventListener: (ev: string, fn: () => void) => { docListeners.get(ev)?.delete(fn); },
  });
  return { store };
}

describe('Remote preferences (#90) — partitioning, revision/ABA guards & 404 business exclusion', () => {
  beforeEach(() => {
    resetRemotePreferenceStateForTest();
    stubStorageWindow();
  });

  afterEach(() => {
    resetRemotePreferenceStateForTest();
    vi.unstubAllGlobals();
  });

  it('partitions preferences and pending patches by gateway and account with zero cross-account leaks', () => {
    const scopeA = { endpoint: 'https://gw-a.example/', account: 'acct-a' };
    const scopeB = { endpoint: 'https://gw-a.example', account: 'acct-b' };
    const session = {
      runnerId: 'pc',
      hubSessionId: 'hub',
      agent: 'codex',
      workspacePath: '/repo',
      composer: { revision: 2, model: 'gpt-5.4', effort: 'low', permissionMode: 'auto' as const },
    };

    setRemotePreferenceScope(scopeA);
    rememberRemoteSession('pc', 'hub', { model: 'gpt-5.4', custom: false, effort: 'high', permissionMode: 'auto' }, { effort: 'high' });
    expect(getPendingPreferenceCount()).toBe(1);
    expect(readRemoteChoice(session).effort).toBe('high');

    // Switch to Account B: zero leakage from Account A
    setRemotePreferenceScope(scopeB);
    expect(getPendingPreferenceCount()).toBe(0);
    expect(readRemoteChoice({ ...session, composer: { revision: 1, model: 'o3', effort: 'medium', permissionMode: 'bypassPermissions' } }))
      .toMatchObject({ model: 'o3', effort: 'medium', permissionMode: 'bypassPermissions' });

    // Switch back to Account A: pending edit still intact
    setRemotePreferenceScope(scopeA);
    expect(getPendingPreferenceCount()).toBe(1);
    expect(readRemoteChoice(session).effort).toBe('high');
  });

  it('rejects stale lower-revision acks and preserves rapid ABA toggles via monotonic field tokens', async () => {
    setRemotePreferenceScope({ endpoint: 'https://gw.example', account: 'acct-1' });
    const rev5 = { revision: 5, model: 'gpt-5.4', effort: 'xhigh', permissionMode: 'auto' as const };
    const session = { runnerId: 'pc', hubSessionId: 'hub', agent: 'codex', workspacePath: '/repo', composer: rev5 };

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ composer: rev5 }))
      .mockResolvedValueOnce(Response.json({ composer: { revision: 2, model: 'stale', effort: 'low', permissionMode: 'bypassPermissions' } })));

    rememberRemoteSession('pc', 'hub', { model: 'gpt-5.4', custom: false, effort: 'xhigh', permissionMode: 'auto' }, { effort: 'xhigh' });
    await syncSessionChoice(session);

    // Stale rev 2 snapshot never overwrites rev 5 cache
    expect(readRemoteChoice({ ...session, composer: { revision: 2, model: 'stale', effort: 'low', permissionMode: 'bypassPermissions' } }))
      .toMatchObject({ model: 'gpt-5.4', effort: 'xhigh', permissionMode: 'auto' });

    // Delayed rev 2 ack never overwrites rev 5 cache fields or revision
    rememberRemoteSession('pc', 'hub', { model: 'gpt-5.4', custom: false, effort: 'low', permissionMode: 'auto' }, { effort: 'low' });
    await syncSessionChoice(session);
    expect(sessionChoice({ ...session, composer: { revision: 4, model: 'older', effort: 'medium', permissionMode: 'bypassPermissions' } }))
      .toMatchObject({ model: 'gpt-5.4', effort: 'low', permissionMode: 'auto', revision: 5 });

    // Rapid ABA toggle while request is in flight triggers follow-up sync instead of clearing by value equality
    let resolveFirst!: (res: Response) => void;
    const abaFetch = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((r) => { resolveFirst = r; }))
      .mockResolvedValueOnce(Response.json({ composer: { revision: 7, model: 'gpt-5.4', effort: 'high', permissionMode: 'auto' } }));
    vi.stubGlobal('fetch', abaFetch);

    rememberRemoteSession('pc', 'hub', { model: 'gpt-5.4', custom: false, effort: 'high', permissionMode: 'auto' }, { effort: 'high' });
    const pendingSync = syncSessionChoice(session);
    rememberRemoteSession('pc', 'hub', { model: 'gpt-5.4', custom: false, effort: 'low', permissionMode: 'auto' }, { effort: 'low' });
    rememberRemoteSession('pc', 'hub', { model: 'gpt-5.4', custom: false, effort: 'high', permissionMode: 'auto' }, { effort: 'high' });
    resolveFirst(Response.json({ composer: { revision: 6, model: 'gpt-5.4', effort: 'high', permissionMode: 'auto' } }));
    await pendingSync;
    expect(abaFetch).toHaveBeenCalledTimes(2);
    expect(getPendingPreferenceCount()).toBe(0);
  });

  it('excludes business 404 (session_not_found/device_not_found) from blacklisting gateway while halting legacy 404/405/501', async () => {
    expect(isUnsupportedComposerGatewayError(Object.assign(new Error('session_not_found'), { status: 404, code: 'session_not_found' }))).toBe(false);
    expect(isUnsupportedComposerGatewayError(Object.assign(new Error('device_not_found'), { status: 404, code: 'device_not_found' }))).toBe(false);
    expect(isUnsupportedComposerGatewayError(Object.assign(new Error('runner_not_found'), { status: 404, code: 'runner_not_found' }))).toBe(false);
    expect(isUnsupportedComposerGatewayError(Object.assign(new Error('HTTP_404'), { status: 404, code: 'HTTP_404' }))).toBe(true);
    expect(isUnsupportedComposerGatewayError(Object.assign(new Error('not_implemented'), { status: 501, code: 'not_implemented' }))).toBe(true);

    // Business 404 on one unbound session must NOT mark the modern gateway unsupported
    setRemotePreferenceScope({ endpoint: 'https://modern-gw.example', account: 'acct-1' });
    const onFail = vi.fn();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ error: 'session_not_found' }, { status: 404 })));
    const unbound = { runnerId: 'pc', hubSessionId: 'unbound-1', composer: { revision: 1, model: 'o3', effort: 'low', permissionMode: 'auto' as const } };
    rememberRemoteSession(unbound.runnerId, unbound.hubSessionId, { model: 'o3', custom: false, effort: 'high', permissionMode: 'auto' }, { effort: 'high' });
    await syncSessionChoice(unbound, onFail);
    expect(getRemoteComposerSyncStatus()).toBe('supported');
    expect(onFail).toHaveBeenCalledTimes(1);

    // Legacy gateway omitting session.composer stops pending queue growth while saving locally
    setRemotePreferenceScope({ endpoint: 'https://old-gw.example', account: 'acct-old' });
    const oldSession = { runnerId: 'pc', hubSessionId: 'hub', agent: 'codex', workspacePath: '/repo', composer: undefined };
    syncPendingChoices([oldSession as unknown as RemoteSessionInfo]);
    expect(getRemoteComposerSyncStatus()).toBe('unsupported');
    for (let i = 0; i < 10; i += 1) {
      rememberRemoteSession('pc', `hub-${i}`, { model: 'o3', custom: false, effort: 'high', permissionMode: 'auto' }, { effort: 'high' }, { composer: undefined, observeCapability: true });
    }
    expect(getPendingPreferenceCount()).toBe(0);
    expect(readRemoteChoice({ ...oldSession, hubSessionId: 'hub-0' })).toMatchObject({ model: 'o3', effort: 'high' });

    // Legacy gateway HTTP 404 (non-business) / 405 / 501 marks unsupported and drops pending entry
    for (const status of [404, 405, 501]) {
      setRemotePreferenceScope({ endpoint: `https://gw-${status}.example`, account: 'acct' });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ error: 'unsupported_endpoint' }, { status })));
      const s = { runnerId: 'pc', hubSessionId: `hub-${status}`, composer: { revision: 1, model: 'o3', effort: 'low', permissionMode: 'auto' as const } };
      rememberRemoteSession(s.runnerId, s.hubSessionId, { model: 'o3', custom: false, effort: 'high', permissionMode: 'auto' }, { effort: 'high' });
      await syncSessionChoice(s);
      expect(getRemoteComposerSyncStatus()).toBe('unsupported');
      expect(getPendingPreferenceCount()).toBe(0);
    }
  });

  it('derives unified endpoint scope from #56+#84 identity including auth fingerprint and tenant user', () => {
    const anon = computeRemoteEndpointScope({ agentHubBaseUrl: 'https://GW.Example.com/', hasAgentHubAuth: false });
    expect(anon.endpoint).toBe('https://gw.example.com');
    expect(anon.explicitAccount).toBe(false);

    const a = computeRemoteEndpointScope(
      { agentHubBaseUrl: 'https://gw.example.com', hasAgentHubAuth: true, agentHubAuthFingerprint: 'fp-a' },
      { enabled: true, userId: 'u-1', workspaceOwnerId: 'w-1' },
    );
    const b = computeRemoteEndpointScope(
      { agentHubBaseUrl: 'https://gw.example.com', hasAgentHubAuth: true, agentHubAuthFingerprint: 'fp-b' },
      { enabled: true, userId: 'u-2', workspaceOwnerId: 'w-1' },
    );
    expect(a.explicitAccount).toBe(true);
    expect(a.account).toBeTruthy();
    expect(a.account).not.toBe(b.account);
  });
});

describe('Shared draft sync (#94) — scoped isolation, single-POST writes & 404 business exclusion', () => {
  beforeEach(() => {
    resetDraftEndpointCapabilities();
    stubStorageWindow();
  });

  afterEach(() => {
    resetDraftEndpointCapabilities();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('scopes local drafts by normalized endpoint/account with anonymous-only legacy fallback', () => {
    const target = { runnerId: 'pc', hubSessionId: 'hub' };
    const scopeA1 = { endpoint: 'https://GW.Example.com/', account: 'user:alice', explicitAccount: true };
    const scopeA2 = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    const scopeB = { endpoint: 'https://gw.example.com', account: 'user:bob', explicitAccount: true };
    const scopeLocalAnon = { endpoint: 'https://gw.example.com', account: 'hash-local', explicitAccount: false };

    expect(buildSessionDraftScopeKey(target, scopeA1)).toBe(buildSessionDraftScopeKey(target, scopeA2));
    expect(buildDraftStorageKey('/sessions/pc/hub/queue', scopeA1)).not.toBe(buildDraftStorageKey('/sessions/pc/hub/queue', scopeB));

    writeSessionDraft(buildSessionDraftScopeKey(target, scopeA1), 'Alice private draft');
    expect(readScopedSessionDraft(target, scopeB)).toBe('');
    expect(readScopedSessionDraft(target, scopeA2)).toBe('Alice private draft');

    writeSessionDraft(legacySessionDraftScopeKey(target), 'Legacy local draft');
    expect(readScopedSessionDraft(target, scopeLocalAnon)).toBe('Legacy local draft');
    expect(readScopedSessionDraft(target, scopeB)).toBe('');
  });

  it('writes once per effective edit with text-only payload, handles 409 conflicts, excludes business 404, and halts polling on legacy 404/405/501', async () => {
    vi.useFakeTimers();
    const path = '/sessions/pc/hub/queue';
    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    const calls: object[] = [];
    let text = '';
    let conflict: SharedDraftSnapshot | null = null;
    let lastStatus: SharedDraftStatus = 'idle';
    let lastError: SharedDraftErrorKind | null = null;
    let serverDraft: SharedDraftSnapshot = { revision: 0, text: '' };

    const engine = createSharedDraftSync({
      path,
      storageKey: buildDraftStorageKey(path, scope),
      endpoint: scope.endpoint,
      getText: () => text,
      setText: (v) => { text = v; },
      onConflict: (c) => { conflict = c; },
      onStatus: (s, e) => { lastStatus = s; lastError = e; },
      requestFn: async (_p, body) => {
        calls.push(body);
        const req = body as { action: string; text?: string; revision?: number };
        if (req.action === 'draft') return { ...serverDraft };
        if (req.revision !== serverDraft.revision) {
          throw Object.assign(new Error('draft_conflict'), { status: 409, code: 'draft_conflict', payload: { ...serverDraft } });
        }
        serverDraft = { revision: serverDraft.revision + 1, text: req.text ?? '' };
        return { ...serverDraft };
      },
    });

    engine.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([{ action: 'draft' }]);
    expect(lastStatus).toBe('synced');

    // Effective edit sends ONLY 1 save_draft POST with plain text only
    calls.length = 0;
    text = 'hello optimistic draft';
    engine.notifyLocalChange(false);
    await vi.advanceTimersByTimeAsync(650);
    expect(calls).toEqual([{ action: 'save_draft', text: 'hello optimistic draft', revision: 0 }]);

    // 409 conflict surfaces remote draft directly without extra fetch
    serverDraft = { revision: 2, text: 'from other device' };
    calls.length = 0;
    text = 'local diverged edit';
    engine.notifyLocalChange(false);
    await vi.advanceTimersByTimeAsync(650);
    expect(calls).toHaveLength(1);
    expect(conflict).toEqual({ revision: 2, text: 'from other device' });
    expect(lastStatus).toBe('conflict');

    calls.length = 0;
    engine.resolveKeepLocal(2);
    await vi.advanceTimersByTimeAsync(650);
    expect(calls).toEqual([{ action: 'save_draft', text: 'local diverged edit', revision: 2 }]);
    expect(conflict).toBeNull();
    expect(lastStatus).toBe('synced');
    engine.stop();

    // CRITICAL: HTTP 404 session_not_found / device_not_found MUST NOT mark endpoint unsupported!
    expect(classifyDraftError(Object.assign(new Error('session_not_found'), { status: 404, code: 'session_not_found' })).kind).toBe('server');
    expect(classifyDraftError(Object.assign(new Error('device_not_found'), { status: 404, code: 'device_not_found' })).kind).toBe('server');
    const modernEndpoint = 'https://modern-draft.example.com';
    const unboundEngine = createSharedDraftSync({
      path,
      storageKey: buildDraftStorageKey(path, { endpoint: modernEndpoint, account: 'user:alice' }),
      endpoint: modernEndpoint,
      getText: () => 'still local',
      setText: () => {},
      onConflict: () => {},
      onStatus: (s, e) => { lastStatus = s; lastError = e; },
      requestFn: async () => {
        throw Object.assign(new Error('session_not_found'), { status: 404, code: 'session_not_found' });
      },
    });
    unboundEngine.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(getDraftEndpointCapability(modernEndpoint)).not.toBe('unsupported');
    expect(lastStatus).toBe('error');
    expect(lastError).toBe('server');
    unboundEngine.stop();

    // Legacy gateway HTTP 404/405/501 stops 20s polling immediately and preserves local text
    for (const status of [404, 405, 501] as const) {
      resetDraftEndpointCapabilities();
      const oldEndpoint = `https://old-${status}.example.com`;
      let oldText = 'keep local draft';
      let oldCalls = 0;
      const oldEngine = createSharedDraftSync({
        path,
        storageKey: buildDraftStorageKey(path, { endpoint: oldEndpoint, account: 'user:alice' }),
        endpoint: oldEndpoint,
        getText: () => oldText,
        setText: (v) => { oldText = v; },
        onConflict: () => {},
        onStatus: (s, e) => { lastStatus = s; lastError = e; },
        requestFn: async () => {
          oldCalls += 1;
          throw Object.assign(new Error(`HTTP_${status}`), { status, code: `HTTP_${status}` });
        },
      });
      oldEngine.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(oldCalls).toBe(1);
      expect(getDraftEndpointCapability(oldEndpoint)).toBe('unsupported');
      expect(lastStatus).toBe('unsupported');
      expect(oldText).toBe('keep local draft');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(oldCalls).toBe(1);
      oldEngine.stop();
    }
  });

  it('defaults syncDrafts off and shows unsupported notice in AgentHubComposerDock only when enabled on legacy gateway', () => {
    expect(DEFAULT_UI_PREFS.chat.syncDrafts).toBe(false);
    const endpoint = 'https://legacy-gw.example.com';
    const session: RemoteSessionInfo = {
      runnerId: 'dev_pc',
      hubSessionId: 'hub-draft-1',
      agent: 'codex',
      workspacePath: 'ws-demo-123',
      title: 'Draft check',
      online: true,
      controlConnected: true,
      executionState: 'idle',
    };
    const fakeAgentHub = {
      queue: { items: [], busy: false, attachments: [], setAttachments: vi.fn(), enqueue: vi.fn(), remove: vi.fn(), steer: vi.fn() },
      activeItems: [],
      sendSessionCommand: vi.fn(),
      pushToast: vi.fn(),
    } as unknown as AgentHubGlobalStore;

    setDraftEndpointCapability(endpoint, 'unsupported');
    const enabledHtml = renderToStaticMarkup(createElement(AgentHubComposerDock, {
      agentHub: fakeAgentHub,
      session,
      sessionScopeKey: 'ah:test',
      draftScope: { endpoint, account: 'user:alice', explicitAccount: true },
      runnerLabel: 'demo-pc',
      modelOptions: [],
      codexGoal: false,
      canSendGoalNow: false,
      isMobile: false,
      isEn: false,
      isRemoteRunning: false,
      cmdBusy: false,
      controlPending: false,
      browserOnline: true,
      canDeliverNow: true,
      canSteer: false,
      syncDrafts: true,
      onDispatchPayload: async () => true,
    }));
    expect(enabledHtml).toContain('data-draft-capability="unsupported"');
    expect(enabledHtml).toContain('当前网关不支持草稿同步');

    const disabledHtml = renderToStaticMarkup(createElement(AgentHubComposerDock, {
      agentHub: fakeAgentHub,
      session,
      sessionScopeKey: 'ah:test',
      draftScope: { endpoint, account: 'user:alice', explicitAccount: true },
      runnerLabel: 'demo-pc',
      modelOptions: [],
      codexGoal: false,
      canSendGoalNow: false,
      isMobile: false,
      isEn: true,
      isRemoteRunning: false,
      cmdBusy: false,
      controlPending: false,
      browserOnline: true,
      canDeliverNow: true,
      canSteer: false,
      syncDrafts: false,
      onDispatchPayload: async () => true,
    }));
    expect(disabledHtml).not.toContain('data-draft-capability="unsupported"');
  });
});
