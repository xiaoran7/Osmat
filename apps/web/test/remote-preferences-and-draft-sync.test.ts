/**
 * Regression Suite for Scoped Remote Preferences (#90) and Shared Draft Sync (#94).
 * Covers gateway/account partitioning, revision & ABA sequence guards, single-POST optimistic writes,
 * business 404 (`session_not_found`/`device_not_found`) non-blacklisting, and old-gateway guards.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { AgentHubComposerDock } from '../src/components/AgentHubComposerDock';
import { SettingsChatPanel } from '../src/components/SettingsChatAndNotifPanels';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import {
  getPendingPreferenceCount,
  getRemoteComposerSyncStatus,
  isUnsupportedComposerGatewayError,
  rememberRemoteSession,
  resetRemoteComposerCapabilities,
  resetRemotePreferenceStateForTest,
  sessionChoice,
  setRemotePreferenceScope,
  subscribeRemoteComposerSyncStatus,
  syncPendingChoices,
  syncSessionChoice,
} from '../src/state/remoteSessionPreferences';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import { computeRemoteEndpointScope, resetRemoteConnectionCaches } from '../src/state/useAgentHubEndpoint';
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
  subscribeDraftEndpointCapability,
  type SharedDraftErrorKind,
  type SharedDraftSnapshot,
  type SharedDraftStatus,
} from '../src/state/useSharedDraft';
import type { OsmatProductStore } from '../src/types/product';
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
    documentElement: { lang: 'zh-CN' },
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

  it('notifies subscribers on capability/scope transitions and renders AgentHubComposer notice only on unsupported gateways', async () => {
    const listener = vi.fn();
    const unsub = subscribeRemoteComposerSyncStatus(listener);
    const baseSession: RemoteSessionInfo = {
      runnerId: 'pc',
      hubSessionId: 'hub-ui-1',
      agent: 'codex',
      workspacePath: '/repo',
      title: 'Composer Notice Check',
      online: true,
      controlConnected: true,
      executionState: 'idle',
      composer: { revision: 1, model: 'o3', effort: 'low', permissionMode: 'auto' },
    };
    const renderComposer = (session: RemoteSessionInfo, isEn = false) => renderToStaticMarkup(createElement(AgentHubComposer, {
      session,
      runnerLabel: 'demo-pc',
      isMobile: false,
      isEn,
      isRemoteRunning: false,
      cmdBusy: false,
      browserOnline: true,
      promptDraft: '',
      queuedPrompt: '',
      attachments: [],
      setAttachments: vi.fn(),
      onPromptDraftChange: vi.fn(),
      onSubmitPrompt: async () => {},
      onInterrupt: vi.fn(),
      onFlushQueuedNow: vi.fn(),
      onEditQueued: vi.fn(),
      onCancelQueued: vi.fn(),
    }));

    setRemotePreferenceScope({ endpoint: 'https://modern.example', account: 'acct-1' });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(renderComposer(baseSession)).not.toContain('data-composer-sync-capability="unsupported"');

    // Business 404s never mark gateway unsupported and never show the unsupported notice
    for (const code of ['session_not_found', 'device_not_found', 'runner_not_found']) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ error: code }, { status: 404 })));
      rememberRemoteSession(baseSession.runnerId, baseSession.hubSessionId, { model: 'o3', custom: false, effort: 'high', permissionMode: 'auto' }, { effort: 'high' });
      await syncSessionChoice(baseSession);
      expect(getRemoteComposerSyncStatus()).toBe('supported');
      expect(renderComposer(baseSession)).not.toContain('data-composer-sync-capability="unsupported"');
    }

    // Omitted session.composer notifies subscribers and renders bilingual local-only notice
    const oldSession: RemoteSessionInfo = { ...baseSession, composer: undefined };
    setRemotePreferenceScope({ endpoint: 'https://legacy-omit.example', account: 'acct-1' });
    const countBeforeOmit = listener.mock.calls.length;
    syncPendingChoices([oldSession]);
    expect(listener.mock.calls.length).toBe(countBeforeOmit + 1);
    const zhHtml = renderComposer(oldSession, false);
    expect(zhHtml).toContain('role="status"');
    expect(zhHtml).toContain('data-composer-sync-capability="unsupported"');
    expect(zhHtml).toContain('仅保存在本机');
    const enHtml = renderComposer(oldSession, true);
    expect(enHtml).toContain('data-composer-sync-capability="unsupported"');
    expect(enHtml).toContain('Model, effort &amp; permission changes stay on this device');

    // HTTP 404 (route_not_found), 405, 501 notify subscribers and render unsupported notice
    for (const [status, code] of [[404, 'route_not_found'], [405, 'method_not_allowed'], [501, 'not_implemented']] as const) {
      setRemotePreferenceScope({ endpoint: `https://legacy-${status}.example`, account: 'acct-1' });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ error: code }, { status })));
      rememberRemoteSession(baseSession.runnerId, baseSession.hubSessionId, { model: 'o3', custom: false, effort: 'high', permissionMode: 'auto' }, { effort: 'high' });
      const countBeforeErr = listener.mock.calls.length;
      await syncSessionChoice(baseSession);
      expect(getRemoteComposerSyncStatus()).toBe('unsupported');
      expect(listener.mock.calls.length).toBeGreaterThan(countBeforeErr);
      expect(renderComposer(baseSession, true)).toContain('data-composer-sync-capability="unsupported"');
    }

    unsub();
    const callsAfterUnsub = listener.mock.calls.length;
    setRemotePreferenceScope({ endpoint: 'https://other.example', account: 'acct-2' });
    expect(listener.mock.calls.length).toBe(callsAfterUnsub);
  });

  it('keeps unsupported sticky across composer: null snapshots/edits, clears scope queue on 404/405/501, and recovers on non-null composer or reset', async () => {
    const makeNullSession = (hubSessionId: string): RemoteSessionInfo => ({
      runnerId: 'pc',
      hubSessionId,
      agent: 'codex',
      workspacePath: '/repo',
      title: `Session ${hubSessionId}`,
      online: true,
      controlConnected: true,
      executionState: 'idle',
      composer: null,
    });

    // Legacy gateway serializing composer: null and rejecting POST /composer with 404/405/501
    for (const [status, code] of [[404, 'route_not_found'], [405, 'method_not_allowed'], [501, 'not_implemented']] as const) {
      const scope = { endpoint: `https://null-legacy-${status}.example`, account: 'acct-1' };
      setRemotePreferenceScope(scope);
      const s1 = makeNullSession('s1');
      const s2 = makeNullSession('s2');
      const fetchMock = vi.fn().mockResolvedValue(Response.json({ error: code }, { status }));
      vi.stubGlobal('fetch', fetchMock);

      // Snapshot with composer: null on an unknown gateway stays unknown (no false unsupported)
      syncPendingChoices([s1, s2]);
      expect(getRemoteComposerSyncStatus()).toBe('unknown');

      // Queue edits on both sibling sessions before POST fails
      rememberRemoteSession('pc', 's1', { model: 'o3', custom: false, effort: 'high', permissionMode: 'auto' }, { effort: 'high' }, { composer: null, observeCapability: true });
      rememberRemoteSession('pc', 's2', { model: 'gpt-5.4', custom: false, effort: 'medium', permissionMode: 'bypassPermissions' }, { effort: 'medium' }, { composer: null, observeCapability: true });
      expect(getRemoteComposerSyncStatus()).toBe('unknown');
      expect(getPendingPreferenceCount()).toBe(2);

      // First POST on s1 fails with unsupported status -> marks unsupported and clears entire scope queue
      await syncSessionChoice(s1);
      expect(getRemoteComposerSyncStatus()).toBe('unsupported');
      expect(getPendingPreferenceCount()).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Subsequent 20s snapshot polls with composer: null never fire sibling POSTs or flip status back to supported
      syncPendingChoices([s1, s2]);
      syncPendingChoices([s1, s2]);
      await Promise.resolve();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(getRemoteComposerSyncStatus()).toBe('unsupported');

      // Subsequent local edits with composer: null stay local-only, never re-enqueue, and never flip status
      rememberRemoteSession('pc', 's2', { model: 'gpt-5.4', custom: false, effort: 'low', permissionMode: 'bypassPermissions' }, { effort: 'low' }, { composer: null, observeCapability: true });
      await syncSessionChoice(s2);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(getPendingPreferenceCount()).toBe(0);
      expect(getRemoteComposerSyncStatus()).toBe('unsupported');

      // Local per-session preferences remain intact
      expect(readRemoteChoice(s1)).toMatchObject({ model: 'o3', effort: 'high', permissionMode: 'auto' });
      expect(readRemoteChoice(s2)).toMatchObject({ model: 'gpt-5.4', effort: 'low', permissionMode: 'bypassPermissions' });
    }

    // Recovery 1: Upgraded gateway returning a non-null SharedComposer promotes back to supported
    const upgradedScope = { endpoint: 'https://null-legacy-501.example', account: 'acct-1' };
    setRemotePreferenceScope(upgradedScope);
    expect(getRemoteComposerSyncStatus()).toBe('unsupported');
    syncPendingChoices([{
      ...makeNullSession('s1'),
      composer: { revision: 1, model: 'o3', effort: 'high', permissionMode: 'auto' },
    }]);
    expect(getRemoteComposerSyncStatus()).toBe('supported');

    // Recovery 2: resetRemoteComposerCapabilities clears cached unsupported state and notifies listeners
    setRemotePreferenceScope({ endpoint: 'https://null-legacy-405.example', account: 'acct-1' });
    expect(getRemoteComposerSyncStatus()).toBe('unsupported');
    const listener = vi.fn();
    const unsub = subscribeRemoteComposerSyncStatus(listener);
    resetRemoteComposerCapabilities();
    expect(getRemoteComposerSyncStatus()).toBe('unknown');
    expect(listener).toHaveBeenCalledTimes(1);
    resetRemoteComposerCapabilities();
    expect(listener).toHaveBeenCalledTimes(1);
    unsub();

    // Modern gateway with initial composer: null stays unknown on business 404 and promotes only after valid POST response
    setRemotePreferenceScope({ endpoint: 'https://modern-null.example', account: 'acct-1' });
    const sModern = makeNullSession('s-modern');
    for (const code of ['session_not_found', 'device_not_found', 'runner_not_found']) {
      const onFail = vi.fn();
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ error: code }, { status: 404 })));
      rememberRemoteSession('pc', 's-modern', { model: 'o3', custom: false, effort: 'high', permissionMode: 'auto' }, { effort: 'high' }, { composer: null, observeCapability: true });
      await syncSessionChoice(sModern, onFail);
      expect(getRemoteComposerSyncStatus()).toBe('unknown');
      expect(onFail).toHaveBeenCalledTimes(1);
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      Response.json({ composer: { revision: 1, model: 'o3', effort: 'high', permissionMode: 'auto' } }),
    ));
    await syncSessionChoice(sModern);
    expect(getRemoteComposerSyncStatus()).toBe('supported');
    expect(getPendingPreferenceCount()).toBe(0);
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

  it('notifies draft capability subscribers and renders inline SettingsChatPanel notice only when active gateway is unsupported', async () => {
    vi.useFakeTimers();
    const endpoint = 'https://settings-gw.example.com';
    const listener = vi.fn();
    const unsub = subscribeDraftEndpointCapability(listener);

    const fakeStore = {
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'web' },
      settings: { startInstruction: '' },
      skills: [],
      pushToast: vi.fn(),
      updateSettings: vi.fn(async () => true),
    } as unknown as OsmatProductStore;

    const renderSettingsChat = (locale: 'zh' | 'en' = 'zh') => renderToStaticMarkup(
      createElement(I18nProvider, {
        locale,
        children: createElement(SettingsChatPanel, {
          store: fakeStore,
          prefs: DEFAULT_UI_PREFS,
          updateUiPrefs: vi.fn(),
          draftEndpoint: endpoint,
        }),
      }),
    );

    expect(renderSettingsChat('zh')).not.toContain('data-draft-capability="unsupported"');

    // Business 404s must never trigger unsupported notice in Settings
    for (const code of ['session_not_found', 'device_not_found', 'runner_not_found']) {
      const engine = createSharedDraftSync({
        path: '/sessions/pc/hub/queue',
        storageKey: buildDraftStorageKey('/sessions/pc/hub/queue', { endpoint, account: 'user:alice' }),
        endpoint,
        getText: () => '',
        setText: () => {},
        onConflict: () => {},
        onStatus: () => {},
        requestFn: async () => { throw Object.assign(new Error(code), { status: 404, code }); },
      });
      engine.start();
      await vi.advanceTimersByTimeAsync(0);
      engine.stop();
      expect(getDraftEndpointCapability(endpoint)).not.toBe('unsupported');
      expect(renderSettingsChat('zh')).not.toContain('data-draft-capability="unsupported"');
    }

    // Marking endpoint unsupported notifies listeners and renders inline notice in Settings
    setDraftEndpointCapability(endpoint, 'unsupported');
    expect(listener).toHaveBeenCalledTimes(1);
    setDraftEndpointCapability(endpoint, 'unsupported');
    expect(listener).toHaveBeenCalledTimes(1);

    const zhHtml = renderSettingsChat('zh');
    expect(zhHtml).toContain('role="status"');
    expect(zhHtml).toContain('data-draft-capability="unsupported"');
    expect(zhHtml).toContain('当前网关不支持草稿同步');

    const enHtml = renderSettingsChat('en');
    expect(enHtml).toContain('data-draft-capability="unsupported"');
    expect(enHtml).toContain('Active gateway does not support shared drafts');

    resetDraftEndpointCapabilities();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(renderSettingsChat('zh')).not.toContain('data-draft-capability="unsupported"');

    unsub();
    setDraftEndpointCapability(endpoint, 'unsupported');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('clears unsupported draft capability on resetRemoteConnectionCaches() so upgraded gateways resume sync on reconnect', async () => {
    vi.useFakeTimers();
    const endpoint = 'https://upgraded-gw.example.com';
    const path = '/sessions/pc/hub-reconnect/queue';
    const scope = { endpoint, account: 'user:alice', explicitAccount: true };
    const storageKey = buildDraftStorageKey(path, scope);
    let serverUpgraded = false;
    let text = 'draft before upgrade';
    let lastStatus: SharedDraftStatus = 'idle';
    let serverDraft: SharedDraftSnapshot = { revision: 0, text: '' };
    const calls: object[] = [];

    const requestFn = async (_p: string, body: object): Promise<SharedDraftSnapshot> => {
      calls.push(body);
      if (!serverUpgraded) {
        throw Object.assign(new Error('HTTP_404'), { status: 404, code: 'HTTP_404' });
      }
      const req = body as { action: string; text?: string; revision?: number };
      if (req.action === 'draft') return { ...serverDraft };
      serverDraft = { revision: serverDraft.revision + 1, text: req.text ?? '' };
      return { ...serverDraft };
    };

    const legacyEngine = createSharedDraftSync({
      path,
      storageKey,
      endpoint,
      getText: () => text,
      setText: (v) => { text = v; },
      onConflict: () => {},
      onStatus: (s) => { lastStatus = s; },
      requestFn,
    });
    legacyEngine.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(getDraftEndpointCapability(endpoint)).toBe('unsupported');
    expect(lastStatus).toBe('unsupported');
    legacyEngine.stop();

    // Gateway upgrades and client reconnects via resetConnection() -> resetRemoteConnectionCaches()
    serverUpgraded = true;
    resetRemoteConnectionCaches();
    expect(getDraftEndpointCapability(endpoint)).toBe('unknown');

    calls.length = 0;
    const reconnectedEngine = createSharedDraftSync({
      path,
      storageKey,
      endpoint,
      getText: () => text,
      setText: (v) => { text = v; },
      onConflict: () => {},
      onStatus: (s) => { lastStatus = s; },
      requestFn,
    });
    reconnectedEngine.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(getDraftEndpointCapability(endpoint)).toBe('supported');
    expect(lastStatus).toBe('synced');
    expect(calls).toEqual([
      { action: 'draft' },
      { action: 'save_draft', text: 'draft before upgrade', revision: 0 },
    ]);
    reconnectedEngine.stop();
  });

  it('clears draft and remote composer unsupported caches on clearPlatformTenantCaches() across account A -> B -> A re-login', async () => {
    vi.useFakeTimers();
    const endpoint = 'https://tenant-reset-gw.example.com';
    const scopeA = { endpoint, account: 'acct-alice', explicitAccount: true };
    const scopeB = { endpoint, account: 'acct-bob', explicitAccount: true };
    const path = '/sessions/pc/hub-tenant/queue';
    const session = { runnerId: 'pc', hubSessionId: 'hub-tenant', composer: null };
    const choice = { model: 'o3', custom: false, effort: 'high', permissionMode: 'auto' as const };
    const noop = () => {};
    setRemotePreferenceScope(scopeA);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ error: 'route_not_found' }, { status: 404 })));
    rememberRemoteSession('pc', 'hub-tenant', choice, { effort: 'high' });
    await syncSessionChoice(session);
    expect(getRemoteComposerSyncStatus(scopeA)).toBe('unsupported');
    let serverUpgraded = false;
    let draftCalls = 0;
    const runDraft = async (text: string) => {
      const eng = createSharedDraftSync({
        path, storageKey: buildDraftStorageKey(path, scopeA), endpoint,
        getText: () => text, setText: noop, onConflict: noop, onStatus: noop,
        requestFn: async (_p, body) => {
          draftCalls += 1;
          if (!serverUpgraded) throw Object.assign(new Error('HTTP_404'), { status: 404, code: 'HTTP_404' });
          const req = body as { action: string; text?: string };
          return req.action === 'draft' ? { revision: 0, text: '' } : { revision: 1, text: req.text ?? '' };
        },
      });
      eng.start();
      await vi.advanceTimersByTimeAsync(0);
      eng.stop();
    };
    await runDraft('alice draft');
    expect(getDraftEndpointCapability(endpoint)).toBe('unsupported');
    setRemotePreferenceScope(scopeB);
    clearPlatformTenantCaches();
    expect(getDraftEndpointCapability(endpoint)).toBe('unknown');
    expect(getRemoteComposerSyncStatus(scopeA)).toBe('unknown');
    expect(getRemoteComposerSyncStatus(scopeB)).toBe('unknown');
    serverUpgraded = true;
    draftCalls = 0;
    setRemotePreferenceScope(scopeA);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ composer: { revision: 1, model: 'o3', effort: 'high', permissionMode: 'auto' } })));
    rememberRemoteSession('pc', 'hub-tenant', choice, { effort: 'high' });
    await syncSessionChoice(session);
    expect(getRemoteComposerSyncStatus(scopeA)).toBe('supported');
    await runDraft('alice upgraded');
    expect(draftCalls).toBe(2);
    expect(getDraftEndpointCapability(endpoint)).toBe('supported');
  });
});
