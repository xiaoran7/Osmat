/**
 * Behavioral regressions for Web gateway cold-start preloading, tenant isolation,
 * and eager import leak elimination (`gateway-cold-start-preload.test.ts`).
 * Author: Tanner
 */
import fs from 'node:fs';
import path from 'node:path';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppEntry as GatewayAppEntry, preloadGatewayApp } from '../src/AppEntryGateway';
import { PlatformGatewayShell } from '../src/components/PlatformGatewayShell';
import { highlightMatch as leafHighlightMatch } from '../src/components/highlightText';
import { highlightMatch as cardHighlightMatch } from '../src/components/TimelineToolGroupCard';
import { copyTextUniversal as leafCopyTextUniversal } from '../src/utils/clipboardCopy';
import { copyTextUniversal as mdCopyTextUniversal } from '../src/components/MarkdownCodeAndBlocks';
import {
  GATEWAY_AUTH_HINT_STORAGE_KEY,
  clearGatewayAuthHint,
  consumeGatewaySessionsPreload,
  discardGatewayBootPreload,
  getGatewaySessionsPreloadRateLimit,
  hasGatewayAuthHint,
  hasMatchingGatewaySessionsPreload,
  isGatewayAuthTokenRoute,
  markGatewayAuthHint,
  maybeStartGatewayBootPreload,
  startGatewaySessionsPreload,
} from '../src/lib/gatewayBootPreload';
import { applyFetchedPlatformAccount, performPlatformSignOut, resolvePlatformTenantScope } from '../src/lib/platformAccountScope';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import type { PlatformAccountView } from '../src/lib/platformGateway';
import { deliverSessionExport } from '../src/lib/sessionExport';
import { readSessionSnapshots } from '../src/state/agentHubSnapshot';

const WEB_SRC_DIR = path.resolve(__dirname, '../src');

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (idx: number) => [...map.keys()][idx] ?? null,
    removeItem: (key: string) => { map.delete(key); },
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
  };
}

function makeAccount(userId: string, workspaceOwnerId: string): PlatformAccountView {
  return {
    user: {
      user_id: userId,
      email: `${userId}@example.com`,
      display_name: userId,
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
    },
    subscription: { plan: 'pro', status: 'active' },
    entitlements: {
      max_devices: 5,
      max_concurrent_tasks: 3,
      history_days: 30,
      remote_tasks: true,
      team_members: 5,
    },
    workspace: {
      workspace_owner_id: workspaceOwnerId,
      name: workspaceOwnerId,
      role: 'owner',
      current: true,
    },
  };
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('gateway cold-start preload and eager leak elimination', () => {
  beforeEach(() => {
    const localStorage = makeMemoryStorage();
    const sessionStorage = makeMemoryStorage();
    vi.stubGlobal('window', {
      localStorage,
      sessionStorage,
      location: { pathname: '/', origin: 'https://osmat.example.invalid', href: 'https://osmat.example.invalid/' },
      dispatchEvent: vi.fn(),
    });
    discardGatewayBootPreload();
    clearGatewayAuthHint();
  });

  afterEach(() => {
    discardGatewayBootPreload();
    clearGatewayAuthHint();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('preheats App on boot, starts single-flight /v3/remote/sessions only after scope verification, and adopts snapshot once', async () => {
    markGatewayAuthHint();
    let resolveSessions!: (res: Response) => void;
    let sessionsCallCount = 0;
    const fetchMock = vi.fn((url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/v3/remote/sessions')) {
        sessionsCallCount += 1;
        if (sessionsCallCount === 1) {
          expect(init?.credentials).toBe('same-origin');
          return new Promise<Response>((resolve) => { resolveSessions = resolve; });
        }
        return Promise.resolve(makeJsonResponse({ cursor: 99, runners: [], sessions: [] }));
      }
      return Promise.resolve(makeJsonResponse({ cursor: 99, runners: [], sessions: [] }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const appPreload = vi.fn();
    expect(maybeStartGatewayBootPreload('/', appPreload)).toBe(true);
    expect(appPreload).toHaveBeenCalledTimes(1);
    // Boot preheat must NOT fetch /v3/remote/sessions before identity scope is confirmed.
    expect(fetchMock).not.toHaveBeenCalled();

    const accountA = makeAccount('user-a', 'ws-a');
    applyFetchedPlatformAccount(accountA);
    const scopeA = resolvePlatformTenantScope(accountA);

    // Once scope is verified, startGatewaySessionsPreload issues a single-flight request bound to scopeA.
    void startGatewaySessionsPreload(scopeA);
    void startGatewaySessionsPreload(scopeA);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveSessions(makeJsonResponse({
      cursor: 7,
      runners: [{ runner_id: 'r-1', online: true, device_name: 'Studio PC' }],
      sessions: [{ runner_id: 'r-1', hub_session_id: 's-1', title: 'Preloaded Session', provider: 'codex' }],
    }));

    const applied: Array<{ cursor: number; sessions: Array<{ title: string }> }> = [];
    const ctrl = new AbortController();
    await readSessionSnapshots(
      ctrl.signal,
      false,
      () => ({ cursor: 0, runners: [], sessions: [] }),
      (snap) => { applied.push({ cursor: snap.cursor, sessions: snap.sessions.map((s) => ({ title: s.title })) }); },
      scopeA,
    );

    // Zero duplicate /v3/remote/sessions requests on initial adoption.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(applied).toEqual([{ cursor: 7, sessions: [{ title: 'Preloaded Session' }] }]);

    // Preload is consumed once; a subsequent snapshot read fetches fresh data normally.
    await readSessionSnapshots(
      ctrl.signal,
      false,
      () => ({ cursor: 7, runners: [], sessions: [] }),
      (snap) => { applied.push({ cursor: snap.cursor, sessions: snap.sessions.map((s) => ({ title: s.title })) }); },
      scopeA,
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(applied[1]?.cursor).toBe(99);
  });

  it('skips App and /v3/remote/sessions preload on unauthenticated visits and auth token routes', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const appPreload = vi.fn();

    // Unauthenticated visitor without auth hint
    expect(hasGatewayAuthHint()).toBe(false);
    expect(maybeStartGatewayBootPreload('/', appPreload)).toBe(false);
    expect(appPreload).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    // Auth token routes never preload even when an auth hint exists
    markGatewayAuthHint();
    for (const route of ['/verify-email', '/verify-email/abc', '/reset-password', '/reset-password/xyz']) {
      expect(isGatewayAuthTokenRoute(route)).toBe(true);
      expect(maybeStartGatewayBootPreload(route, appPreload)).toBe(false);
    }
    expect(appPreload).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never leaks or relabels Account A preload to Account B and discards on 401, sign-out, and cache reset', async () => {
    markGatewayAuthHint();
    let callIdx = 0;
    const fetchMock = vi.fn((url: string | URL) => {
      if (String(url).endsWith('/v1/auth/logout')) return Promise.resolve(new Response(null, { status: 204 }));
      callIdx += 1;
      return Promise.resolve(makeJsonResponse({
        cursor: callIdx,
        runners: [],
        sessions: [{ runner_id: 'r1', hub_session_id: `secret-${callIdx}`, title: `Secret ${callIdx}` }],
      }));
    });
    vi.stubGlobal('fetch', fetchMock);

    // 0. Empty scope never fetches
    expect(await startGatewaySessionsPreload('')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // 1. 401 boot failure clears hint and discards preload
    void startGatewaySessionsPreload('user-a:ws-a');
    applyFetchedPlatformAccount(null);
    expect(hasGatewayAuthHint()).toBe(false);
    expect(window.localStorage.getItem(GATEWAY_AUTH_HINT_STORAGE_KEY)).toBeNull();
    expect(await consumeGatewaySessionsPreload('user-a:ws-a')).toBeNull();

    // 2. Account A preload cannot be consumed by Account B or another workspace
    markGatewayAuthHint();
    await startGatewaySessionsPreload('account-a:workspace-a');
    expect(await consumeGatewaySessionsPreload('account-b:workspace-b')).toBeNull();
    expect(await consumeGatewaySessionsPreload('account-a:workspace-b')).toBeNull();

    // 3. Starting preload for Account B discards Account A's pending preload and fetches fresh data for B
    const accountBPreload = startGatewaySessionsPreload('account-b:workspace-b');
    expect(await consumeGatewaySessionsPreload('account-a:workspace-a')).toBeNull();
    const consumedB = await consumeGatewaySessionsPreload('account-b:workspace-b');
    expect(consumedB?.ok).toBe(true);
    expect(await accountBPreload).toEqual(consumedB);

    // 4. Sign-out clears hint and discards preload
    await startGatewaySessionsPreload('user-a:ws-a');
    await performPlatformSignOut();
    expect(hasGatewayAuthHint()).toBe(false);
    expect(await consumeGatewaySessionsPreload('user-a:ws-a')).toBeNull();

    // 5. clearPlatformTenantCaches() clears hint and discards preload
    markGatewayAuthHint();
    await startGatewaySessionsPreload('user-a:ws-a');
    clearPlatformTenantCaches();
    expect(hasGatewayAuthHint()).toBe(false);
    expect(await consumeGatewaySessionsPreload('user-a:ws-a')).toBeNull();
  });

  it('drops late-arriving in-flight responses from Account A after switching to Account B without clobbering B preload or cooldown', async () => {
    let resolveA!: (res: Response) => void;
    let resolveB!: (res: Response) => void;
    let resolveALate429!: (res: Response) => void;
    let reqIdx = 0;
    vi.stubGlobal('fetch', vi.fn(() => {
      reqIdx += 1;
      if (reqIdx === 1) return new Promise<Response>((resolve) => { resolveA = resolve; });
      if (reqIdx === 2) return new Promise<Response>((resolve) => { resolveB = resolve; });
      return new Promise<Response>((resolve) => { resolveALate429 = resolve; });
    }));

    // 1. Account A starts an in-flight preload; a consumer begins awaiting it.
    const preloadA = startGatewaySessionsPreload('account-a:workspace-a');
    const consumerA = consumeGatewaySessionsPreload('account-a:workspace-a');

    // 2. Before A resolves, tenant switches to Account B and starts B's preload.
    clearPlatformTenantCaches();
    const preloadB = startGatewaySessionsPreload('account-b:workspace-b');

    // 3. Account A's stale 200 response arrives late: must be dropped and never leak into A consumer or B.
    resolveA(makeJsonResponse({
      cursor: 11,
      runners: [],
      sessions: [{ runner_id: 'r-a', hub_session_id: 's-a', title: 'Stale A', provider: 'codex' }],
    }));
    expect(await preloadA).toBeNull();
    expect(await consumerA).toBeNull();

    // 4. Account B's response arrives and is adopted cleanly by readSessionSnapshots.
    resolveB(makeJsonResponse({
      cursor: 22,
      runners: [{ runner_id: 'r-b', online: true, device_name: 'PC B' }],
      sessions: [{ runner_id: 'r-b', hub_session_id: 's-b', title: 'Fresh B', provider: 'codex' }],
    }));
    const appliedB: Array<{ cursor: number; titles: string[] }> = [];
    const ctrl = new AbortController();
    await readSessionSnapshots(
      ctrl.signal,
      false,
      () => ({ cursor: 0, runners: [], sessions: [] }),
      (snap) => { appliedB.push({ cursor: snap.cursor, titles: snap.sessions.map((s) => s.title) }); },
      'account-b:workspace-b',
    );
    expect(await preloadB).toMatchObject({ ok: true, status: 200 });
    expect(appliedB).toEqual([{ cursor: 22, titles: ['Fresh B'] }]);

    // 5. A late-arriving 429 from Account A after cache reset must NOT poison rate-limit cooldown for B.
    const stale429 = startGatewaySessionsPreload('account-a:workspace-a');
    clearPlatformTenantCaches();
    resolveALate429(new Response(JSON.stringify({ error: 'rate_limited' }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '60' },
    }));
    expect(await stale429).toBeNull();
    expect(getGatewaySessionsPreloadRateLimit('account-a:workspace-a')).toBeNull();
    expect(getGatewaySessionsPreloadRateLimit('account-b:workspace-b')).toBeNull();
  });

  it.each([3000, 6000])('accounts for %i ms elapsed before consuming a preloaded 429', async elapsed => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', async () => new Response('{}', { status: 429, headers: { 'retry-after': '5' } }));
      const scope = 'user-a:ws-a';
      await startGatewaySessionsPreload(scope);
      vi.advanceTimersByTime(elapsed);
      const result = await consumeGatewaySessionsPreload(scope);
      if (elapsed < 5000) expect(result?.retryAfterMs).toBe(5000 - elapsed);
      else expect(result).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('honors HTTP 429 Retry-After on preload without immediate duplicate fetches until cooldown expires', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));
      let fetchCalls = 0;
      const fetchMock = vi.fn((url: string | URL) => {
        if (String(url).endsWith('/v3/remote/sessions')) {
          fetchCalls += 1;
          if (fetchCalls === 1) {
            return Promise.resolve(new Response(
              JSON.stringify({ error: 'rate_limited', message: 'Slow down' }),
              {
                status: 429,
                headers: {
                  'content-type': 'application/json',
                  'retry-after': '30',
                },
              },
            ));
          }
          if (fetchCalls === 2) {
            return Promise.resolve(makeJsonResponse({
              cursor: 42,
              runners: [],
              sessions: [{ runner_id: 'r1', hub_session_id: 's-after', title: 'After Cooldown', provider: 'codex' }],
            }));
          }
          return Promise.resolve(new Response(
            JSON.stringify({ error: 'too_many_requests' }),
            {
              status: 429,
              headers: {
                'content-type': 'application/json',
                'retry-after': new Date(Date.now() + 15_000).toUTCString(),
              },
            },
          ));
        }
        return Promise.resolve(makeJsonResponse({ cursor: 0, runners: [], sessions: [] }));
      });
      vi.stubGlobal('fetch', fetchMock);

      const scope = 'user-a:ws-a';
      await startGatewaySessionsPreload(scope);
      expect(fetchCalls).toBe(1);
      expect(getGatewaySessionsPreloadRateLimit(scope)?.retryAfterMs).toBe(30_000);

      // Consuming the 429 preload applies the structured rate-limit snapshot and MUST NOT re-fetch immediately.
      const applied: Array<{ status?: number; retryAfterMs?: number; cursor: number }> = [];
      const ctrl = new AbortController();
      await readSessionSnapshots(
        ctrl.signal,
        false,
        () => ({ cursor: 0, runners: [], sessions: [] }),
        (snap) => { applied.push({ status: snap.gateway?.status, retryAfterMs: snap.gateway?.retryAfterMs, cursor: snap.cursor }); },
        scope,
      );
      expect(fetchCalls).toBe(1);
      expect(applied[0]).toEqual({ status: 429, retryAfterMs: 30_000, cursor: 0 });

      // Subsequent reads or preload calls during the Retry-After window still do not hit the network.
      vi.advanceTimersByTime(10_000);
      const cooledPreload = await startGatewaySessionsPreload(scope);
      expect(cooledPreload?.status).toBe(429);
      expect(cooledPreload?.retryAfterMs).toBe(20_000);
      expect(fetchCalls).toBe(1);

      await readSessionSnapshots(
        ctrl.signal,
        false,
        () => ({ cursor: 0, runners: [], sessions: [] }),
        (snap) => { applied.push({ status: snap.gateway?.status, retryAfterMs: snap.gateway?.retryAfterMs, cursor: snap.cursor }); },
        scope,
      );
      expect(fetchCalls).toBe(1);
      expect(applied[1]).toEqual({ status: 429, retryAfterMs: 20_000, cursor: 0 });

      // Once Retry-After expires, the next read resumes normal fetching.
      vi.advanceTimersByTime(20_000);
      expect(getGatewaySessionsPreloadRateLimit(scope)).toBeNull();
      await readSessionSnapshots(
        ctrl.signal,
        false,
        () => ({ cursor: 0, runners: [], sessions: [] }),
        (snap) => { applied.push({ status: snap.gateway?.status, retryAfterMs: snap.gateway?.retryAfterMs, cursor: snap.cursor }); },
        scope,
      );
      expect(fetchCalls).toBe(2);
      expect(applied[2]).toEqual({ status: undefined, retryAfterMs: undefined, cursor: 42 });

      // HTTP-date Retry-After is also honored and cleared on tenant cache reset.
      await startGatewaySessionsPreload(scope);
      expect(fetchCalls).toBe(3);
      expect(getGatewaySessionsPreloadRateLimit(scope)?.retryAfterMs).toBe(15_000);
      clearPlatformTenantCaches();
      expect(getGatewaySessionsPreloadRateLimit(scope)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not bind shared single-flight preload fetch to a single consumer AbortSignal and keeps preload intact for the next live caller', async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn((_url: string | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => { resolveFetch = resolve; });
    });
    vi.stubGlobal('fetch', fetchMock);

    const scope = 'user-a:ws-a';
    void startGatewaySessionsPreload(scope);

    // 1. Aborting the first caller must neither abort the shared fetch nor discard the pending preload.
    const abortedCtrl = new AbortController();
    const pendingAborted = consumeGatewaySessionsPreload(scope, abortedCtrl.signal);
    abortedCtrl.abort();
    expect(await pendingAborted).toBeNull();
    expect(capturedSignal?.aborted).not.toBe(true);
    expect(hasMatchingGatewaySessionsPreload(scope)).toBe(true);

    // 2. A second live caller adopts the same in-flight preload with only 1 GET /v3/remote/sessions call.
    const applied: Array<{ cursor: number; titles: string[] }> = [];
    const liveCtrl = new AbortController();
    const liveRead = readSessionSnapshots(
      liveCtrl.signal,
      false,
      () => ({ cursor: 0, runners: [], sessions: [] }),
      (snap) => { applied.push({ cursor: snap.cursor, titles: snap.sessions.map((s) => s.title) }); },
      scope,
    );

    resolveFetch(makeJsonResponse({
      cursor: 12,
      runners: [{ runner_id: 'r-1', online: true, device_name: 'Studio PC' }],
      sessions: [{ runner_id: 'r-1', hub_session_id: 's-1', title: 'Recovered Preload', provider: 'codex' }],
    }));
    await liveRead;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(applied).toEqual([{ cursor: 12, titles: ['Recovered Preload'] }]);

    // 3. After live consumption, a subsequent consume returns null.
    expect(hasMatchingGatewaySessionsPreload(scope)).toBe(false);
    expect(await consumeGatewaySessionsPreload(scope)).toBeNull();
  });

  it('allows at most one concurrent live caller to adopt a pending preload and invalidates on discard or non-429 failure', async () => {
    let resolveFirst!: (res: Response) => void;
    let resolveDiscarded!: (res: Response) => void;
    let resolveError!: (res: Response) => void;
    let reqIdx = 0;
    vi.stubGlobal('fetch', vi.fn(() => {
      reqIdx += 1;
      if (reqIdx === 1) return new Promise<Response>((resolve) => { resolveFirst = resolve; });
      if (reqIdx === 2) return new Promise<Response>((resolve) => { resolveDiscarded = resolve; });
      return new Promise<Response>((resolve) => { resolveError = resolve; });
    }));

    const scope = 'user-a:ws-a';

    // 1. Two concurrent live callers racing on the same entry: exactly one adopts it, the other gets null.
    void startGatewaySessionsPreload(scope);
    const caller1 = consumeGatewaySessionsPreload(scope);
    const caller2 = consumeGatewaySessionsPreload(scope);
    resolveFirst(makeJsonResponse({ cursor: 5, runners: [], sessions: [] }));
    const [res1, res2] = await Promise.all([caller1, caller2]);
    expect([res1, res2].filter((r) => r?.ok === true)).toHaveLength(1);
    expect([res1, res2].filter((r) => r === null)).toHaveLength(1);
    expect(hasMatchingGatewaySessionsPreload(scope)).toBe(false);

    // 2. discardGatewayBootPreload() (generation bump) invalidates an awaited pending entry.
    void startGatewaySessionsPreload(scope);
    const awaitedBeforeDiscard = consumeGatewaySessionsPreload(scope);
    discardGatewayBootPreload();
    expect(hasMatchingGatewaySessionsPreload(scope)).toBe(false);
    resolveDiscarded(makeJsonResponse({ cursor: 6, runners: [], sessions: [] }));
    expect(await awaitedBeforeDiscard).toBeNull();

    // 3. A non-429 error response still marks the entry consumed so later readers do not re-await it.
    void startGatewaySessionsPreload(scope);
    const errorConsumer = consumeGatewaySessionsPreload(scope);
    resolveError(new Response('Internal Error', { status: 500, headers: { 'content-type': 'text/plain' } }));
    expect(await errorConsumer).toBeNull();
    expect(hasMatchingGatewaySessionsPreload(scope)).toBe(false);
    expect(await consumeGatewaySessionsPreload(scope)).toBeNull();
  });

  it('wires memoized preloadGatewayApp into PlatformGatewayShell via AppEntryGateway', () => {
    const root = GatewayAppEntry() as ReactElement<{ onBootPreload?: unknown }>;
    expect(root.type).toBe(PlatformGatewayShell);
    expect(root.props.onBootPreload).toBe(preloadGatewayApp);
  });

  it('preserves standalone highlightMatch, clipboard copy, and OsmatRemoteTimeline while removing eager leaks', async () => {
    // 1. Highlight helper parity (leaf + re-export)
    const leafHtml = renderToStaticMarkup(createElement('span', null, leafHighlightMatch('Find alpha and ALPHA', 'alpha')));
    const cardHtml = renderToStaticMarkup(createElement('span', null, cardHighlightMatch('Find alpha and ALPHA', 'alpha')));
    expect(leafHtml).toContain('<mark class="chat-find-mark">alpha</mark>');
    expect(leafHtml).toContain('<mark class="chat-find-mark">ALPHA</mark>');
    expect(cardHtml).toBe(leafHtml);

    // 2. Clipboard copy parity (leaf + re-export + sessionExport)
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    expect(mdCopyTextUniversal).toBe(leafCopyTextUniversal);
    const delivered = await deliverSessionExport('copy-markdown', {
      markdown: '# Exported Session\n',
      json: '{}',
      mdFilename: 'session.md',
      jsonFilename: 'session.json',
    });
    expect(delivered.ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith('# Exported Session\n');

    // 3. OsmatRemoteTimeline lazy module resolves cleanly for standalone mode
    const timelineMod = await import('../src/components/OsmatRemoteTimeline');
    expect(typeof timelineMod.OsmatRemoteTimeline).toBe('object'); // React.memo component

    // 4. Static leak edges are removed from App, SidebarSearchHits, and sessionExport
    const appSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'App.tsx'), 'utf8');
    const searchHitsSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components/SidebarSearchHits.tsx'), 'utf8');
    const sessionExportSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'lib/sessionExport.ts'), 'utf8');
    expect(appSrc).not.toMatch(/^\s*import\s+(?!type\b).*OsmatRemoteTimeline/m);
    expect(searchHitsSrc).not.toMatch(/^\s*import\s+(?!type\b).*TimelineToolGroupCard/m);
    expect(sessionExportSrc).not.toMatch(/^\s*import\s+(?!type\b).*MarkdownCodeAndBlocks/m);
  });
});
