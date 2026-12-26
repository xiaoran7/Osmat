/**
 * Regression suite for unsupported archive endpoint probing in archivedSessionsStore:
 * 1) Classifies HTTP 404/405/501 as unsupported while excluding business 404 codes
 * 2) Stops retry loops, clears pending queue, preserves local marks, and notifies once reactively
 * 3) Preserves retry queue on business 404s and transient errors, then syncs on recovery
 * 4) Resets unsupported capability on account switch, gateway origin switch, or disconnect/reconnect
 * Author: Tanner
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import {
  disconnectArchiveSync,
  flushArchiveChanges,
  formatArchiveSyncFailureToast,
  getActiveArchiveScope,
  getArchiveSyncCapability,
  isUnsupportedArchiveGatewayError,
  readArchivedRemoteSessionKeys,
  resetArchivedRemoteSessionCacheForTests,
  subscribeArchiveSyncCapability,
  syncRemoteArchives,
  writeArchivedRemoteSessionKeys,
  type ArchiveFailureKind,
} from '../src/state/archivedSessionsStore';

function installMemoryLocalStorage() {
  const bag = new Map<string, string>();
  const mock = {
    getItem: (k: string) => (bag.has(k) ? bag.get(k)! : null),
    setItem: (k: string, v: string) => { bag.set(k, String(v)); },
    removeItem: (k: string) => { bag.delete(k); },
    clear: () => { bag.clear(); },
    key: (i: number) => Array.from(bag.keys())[i] ?? null,
    get length() { return bag.size; },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: mock, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', {
    value: {
      localStorage: mock,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    },
    configurable: true,
    writable: true,
  });
  return bag;
}

describe('archivedSessionsStore — unsupported gateway endpoint probing', () => {
  beforeEach(() => {
    installMemoryLocalStorage();
    resetArchivedRemoteSessionCacheForTests();
  });

  it('classifies HTTP 404/405/501 as unsupported archive endpoints while excluding business 404 codes', () => {
    expect(isUnsupportedArchiveGatewayError(Object.assign(new Error('HTTP_404'), { status: 404, code: 'HTTP_404' }))).toBe(true);
    expect(isUnsupportedArchiveGatewayError(Object.assign(new Error('HTTP_405'), { status: 405, code: 'method_not_allowed' }))).toBe(true);
    expect(isUnsupportedArchiveGatewayError(Object.assign(new Error('HTTP_501'), { status: 501, code: 'not_implemented' }))).toBe(true);
    for (const bizCode of ['session_not_found', 'device_not_found', 'runner_not_found']) {
      expect(isUnsupportedArchiveGatewayError(Object.assign(new Error(bizCode), { status: 404, code: bizCode }))).toBe(false);
      expect(isUnsupportedArchiveGatewayError(Object.assign(new Error('HTTP_404'), { status: 404, payload: { error: bizCode } }))).toBe(false);
    }
    expect(isUnsupportedArchiveGatewayError(Object.assign(new Error('HTTP_503'), { status: 503, code: 'HTTP_503' }))).toBe(false);
    expect(isUnsupportedArchiveGatewayError(new Error('Failed to fetch'))).toBe(false);
    expect(formatArchiveSyncFailureToast('unsupported')).toBe('当前网关不支持跨设备归档同步，归档仅保存在本机');
    expect(formatArchiveSyncFailureToast('failed')).toBe('归档已保存在本机，稍后重试同步');
    expect(formatArchiveSyncFailureToast()).toBe('归档已保存在本机，稍后重试同步');
  });

  it('stops archive retry loops on HTTP 404/405/501, clears pending queue, preserves local marks, and notifies once reactively', async () => {
    for (const status of [404, 405, 501] as const) {
      installMemoryLocalStorage();
      resetArchivedRemoteSessionCacheForTests();
      const scope = `old-gw-${status}`;
      const runners = [{ id: 'r1' }];
      let attempts = 0;
      const warnings: Array<ArchiveFailureKind | undefined> = [];
      const capEvents: boolean[] = [];
      const unsubscribe = subscribeArchiveSyncCapability(() => {
        capEvents.push(getArchiveSyncCapability().localOnly);
      });
      const sendUnsupported = async () => {
        attempts += 1;
        throw Object.assign(new Error(`HTTP_${status}`), { status, code: `HTTP_${status}` });
      };
      await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, sendUnsupported, (k) => warnings.push(k), 'https://old.example.com');
      expect(getArchiveSyncCapability().localOnly).toBe(false);
      for (let i = 1; i <= 3; i += 1) {
        const next = readArchivedRemoteSessionKeys();
        next.add(`p:r1:s${i}`);
        writeArchivedRemoteSessionKeys(next);
        await Promise.resolve();
      }
      for (let poll = 0; poll < 5; poll += 1) {
        const res = await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, sendUnsupported, (k) => warnings.push(k), 'https://old.example.com');
        expect(res).toBe('unsupported');
      }
      expect(await flushArchiveChanges()).toBe('unsupported');
      unsubscribe();
      expect(attempts).toBe(1);
      expect(warnings).toEqual(['unsupported']);
      expect(JSON.parse(localStorage.getItem(`osmat.archivedRemoteSessions.v1.${scope}.pending`) || '{}')).toEqual({});
      expect([...readArchivedRemoteSessionKeys()].sort()).toEqual(['p:r1:s1', 'p:r1:s2', 'p:r1:s3']);
      expect(getArchiveSyncCapability()).toMatchObject({ status: 'unsupported', localOnly: true, reason: `HTTP_${status}` });
      expect(capEvents).toContain(true);
    }
  });

  it('keeps retry queue intact on business 404s and transient errors, then syncs on recovery', async () => {
    const scope = 'modern-gw';
    const runners = [{ id: 'r1' }];
    const warnings: Array<ArchiveFailureKind | undefined> = [];
    let call = 0;
    const send = async (sc: string, changes: Record<string, boolean>) => {
      call += 1;
      if (call === 1) throw Object.assign(new Error('session_not_found'), { status: 404, code: 'session_not_found' });
      if (call === 2) throw Object.assign(new Error('device_not_found'), { status: 404, code: 'device_not_found' });
      if (call === 3) throw Object.assign(new Error('runner_not_found'), { status: 404, code: 'runner_not_found' });
      return { scope: sc, revision: 1, keys: Object.keys(changes).filter((k) => changes[k]) };
    };
    await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, send, (k) => warnings.push(k), 'https://new.example.com');
    writeArchivedRemoteSessionKeys(new Set(['p:r1:keep']));
    await Promise.resolve();
    expect(getArchiveSyncCapability().status).toBe('unknown');
    expect(getArchiveSyncCapability().localOnly).toBe(false);
    expect(warnings).toEqual(['failed']);
    expect(Object.keys(JSON.parse(localStorage.getItem(`osmat.archivedRemoteSessions.v1.${scope}.pending`) || '{}'))).toEqual(['p:r1:keep']);
    expect(await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, send, (k) => warnings.push(k), 'https://new.example.com')).toBe('failed');
    expect(await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, send, (k) => warnings.push(k), 'https://new.example.com')).toBe('failed');
    expect(await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, send, (k) => warnings.push(k), 'https://new.example.com')).toBe('synced');
    expect(getArchiveSyncCapability()).toMatchObject({ status: 'supported', localOnly: false });
    expect(JSON.parse(localStorage.getItem(`osmat.archivedRemoteSessions.v1.${scope}.pending`) || '{}')).toEqual({});
  });

  it('resets unsupported archive capability when switching account, gateway origin, or reconnecting', async () => {
    const runners = [{ id: 'r1' }];
    const sendUnsupported = async () => {
      throw Object.assign(new Error('HTTP_404'), { status: 404, code: 'HTTP_404' });
    };
    const syncedScopes: string[] = [];
    const sendOk = async (sc: string, changes: Record<string, boolean>) => {
      syncedScopes.push(sc);
      return { scope: sc, revision: 1, keys: Object.keys(changes).filter((k) => changes[k]) };
    };
    await syncRemoteArchives({ scope: 'acct-a', revision: 0, keys: [] }, runners, sendUnsupported, undefined, 'https://old.example.com');
    writeArchivedRemoteSessionKeys(new Set(['p:r1:a1']));
    await Promise.resolve();
    expect(getArchiveSyncCapability().status).toBe('unsupported');
    // Switching to another account clears unsupported capability and resumes sync.
    await syncRemoteArchives({ scope: 'acct-b', revision: 0, keys: [] }, runners, sendOk, undefined, 'https://old.example.com');
    expect(getArchiveSyncCapability().localOnly).toBe(false);
    writeArchivedRemoteSessionKeys(new Set(['p:r1:b1']));
    await Promise.resolve();
    expect(getArchiveSyncCapability().status).toBe('supported');
    // Switching to a newer gateway origin with the same account scope resumes sync.
    await syncRemoteArchives({ scope: 'acct-a', revision: 0, keys: [] }, runners, sendOk, undefined, 'https://new.example.com');
    expect(getArchiveSyncCapability().localOnly).toBe(false);
    writeArchivedRemoteSessionKeys(new Set(['p:r1:a2']));
    await Promise.resolve();
    expect(getArchiveSyncCapability().status).toBe('supported');
    // Returning to old origin still remembers unsupported, until disconnectArchiveSync() resets it.
    await syncRemoteArchives({ scope: 'acct-a', revision: 0, keys: [] }, runners, sendUnsupported, undefined, 'https://old.example.com');
    expect(getArchiveSyncCapability().status).toBe('unsupported');
    disconnectArchiveSync();
    await syncRemoteArchives({ scope: 'acct-a', revision: 0, keys: [] }, runners, sendOk, undefined, 'https://old.example.com');
    expect(getArchiveSyncCapability().localOnly).toBe(false);
    writeArchivedRemoteSessionKeys(new Set(['p:r1:a3']));
    await Promise.resolve();
    expect(getArchiveSyncCapability().status).toBe('supported');
    expect(syncedScopes).toEqual(['acct-b', 'acct-a', 'acct-a']);
  });

  it('flushes immediately on gateway-origin switch with the same scope while previous origin patch is in flight', async () => {
    const scope = 'acct-shared';
    const runners = [{ id: 'runner-1' }];
    let resolveA!: (value: { scope: string; revision: number; keys: string[] }) => void;
    const gwACalls: Array<Record<string, boolean>> = [];
    const sendA = (_sc: string, changes: Record<string, boolean>) => {
      gwACalls.push({ ...changes });
      return new Promise<{ scope: string; revision: number; keys: string[] }>((resolve) => {
        resolveA = resolve;
      });
    };
    const gwBCalls: Array<Record<string, boolean>> = [];
    const sendB = async (sc: string, changes: Record<string, boolean>) => {
      gwBCalls.push({ ...changes });
      const keys = Object.entries(changes).filter(([, archived]) => archived).map(([k]) => k);
      return { scope: sc, revision: gwBCalls.length, keys };
    };

    await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, sendA, undefined, 'https://gw-a.example.com');
    writeArchivedRemoteSessionKeys(new Set(['h:runner-1:s1']));
    await Promise.resolve();
    expect(gwACalls).toEqual([{ 'h:runner-1:s1': true }]);

    // Switch to Gateway B under the same scope while Gateway A is still in flight.
    const switchStatus = await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, sendB, undefined, 'https://gw-b.example.com');
    expect(switchStatus).toBe('synced');
    expect(gwBCalls).toEqual([{ 'h:runner-1:s1': true }]);

    // Queue another archive on Gateway B before Gateway A resolves.
    writeArchivedRemoteSessionKeys(new Set(['h:runner-1:s1', 'h:runner-1:s2']));
    await Promise.resolve();
    await Promise.resolve();
    expect(gwBCalls).toEqual([{ 'h:runner-1:s1': true }, { 'h:runner-1:s2': true }]);

    // Stale Gateway A resolves later with an older key set; it must not clobber Gateway B's state or leave stranded pending keys.
    resolveA({ scope, revision: 99, keys: ['h:runner-1:stale-only'] });
    await Promise.resolve();
    await Promise.resolve();

    expect(JSON.parse(localStorage.getItem(`osmat.archivedRemoteSessions.v1.${scope}.pending`) || '{}')).toEqual({});
    expect([...readArchivedRemoteSessionKeys()].sort()).toEqual(['h:runner-1:s2']);

    // Subsequent polls on Gateway B must not duplicate sends.
    const callsBeforePoll = gwBCalls.length;
    expect(await syncRemoteArchives({ scope, revision: 2, keys: ['h:runner-1:s1', 'h:runner-1:s2'] }, runners, sendB, undefined, 'https://gw-b.example.com')).toBe('noop');
    expect(await flushArchiveChanges()).toBe('noop');
    expect(gwBCalls.length).toBe(callsBeforePoll);
  });

  it('drains pending updates after rapid switch-back (A -> B -> A) while Gateway A first patch is still in flight', async () => {
    const scope = 'acct-shared';
    const runners = [{ id: 'runner-1' }];
    let resolveA1!: (value: { scope: string; revision: number; keys: string[] }) => void;
    const gwACalls: Array<Record<string, boolean>> = [];
    const sendA = (sc: string, changes: Record<string, boolean>) => {
      gwACalls.push({ ...changes });
      if (gwACalls.length === 1) {
        return new Promise<{ scope: string; revision: number; keys: string[] }>((resolve) => {
          resolveA1 = resolve;
        });
      }
      return Promise.resolve({
        scope: sc,
        revision: gwACalls.length,
        keys: ['h:runner-1:s1', ...Object.keys(changes).filter((k) => changes[k])],
      });
    };
    const gwBCalls: Array<Record<string, boolean>> = [];
    const sendB = async (sc: string, changes: Record<string, boolean>) => {
      gwBCalls.push({ ...changes });
      return { scope: sc, revision: 1, keys: Object.keys(changes).filter((k) => changes[k]) };
    };

    await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, sendA, undefined, 'https://gw-a.example.com');
    writeArchivedRemoteSessionKeys(new Set(['h:runner-1:s1']));
    await Promise.resolve();
    expect(gwACalls).toEqual([{ 'h:runner-1:s1': true }]);

    // Switch A -> B (B flushes s1) -> A while A's first patch is still in flight.
    expect(await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, sendB, undefined, 'https://gw-b.example.com')).toBe('synced');
    expect(gwBCalls).toEqual([{ 'h:runner-1:s1': true }]);

    expect(await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, sendA, undefined, 'https://gw-a.example.com')).toBe('noop');
    writeArchivedRemoteSessionKeys(new Set(['h:runner-1:s2']));
    await Promise.resolve();
    expect(gwACalls.length).toBe(1);

    // Once A's first patch finishes and clears capKeyA, s2 must drain immediately.
    resolveA1({ scope, revision: 1, keys: ['h:runner-1:s1'] });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(gwACalls).toEqual([{ 'h:runner-1:s1': true }, { 'h:runner-1:s2': true }]);
    expect(JSON.parse(localStorage.getItem(`osmat.archivedRemoteSessions.v1.${scope}.pending`) || '{}')).toEqual({});
    expect(await flushArchiveChanges()).toBe('noop');
    expect(gwACalls.length).toBe(2);
  });

  it('ignores stale Gateway A rejection after switching to Gateway B without firing onFailure or marking Gateway B unsupported', async () => {
    const scope = 'acct-shared';
    const runners = [{ id: 'runner-1' }];
    const warnings: Array<ArchiveFailureKind | undefined> = [];
    let rejectA!: (reason?: unknown) => void;
    const sendA = () => new Promise<never>((_resolve, reject) => {
      rejectA = reject;
    });
    const gwBCalls: Array<Record<string, boolean>> = [];
    const sendB = async (sc: string, changes: Record<string, boolean>) => {
      gwBCalls.push({ ...changes });
      return { scope: sc, revision: gwBCalls.length, keys: Object.keys(changes).filter((k) => changes[k]) };
    };

    await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, sendA, (k) => warnings.push(k), 'https://gw-a.example.com');
    writeArchivedRemoteSessionKeys(new Set(['h:runner-1:s1']));
    await Promise.resolve();

    // Switch to Gateway B and flush s1 immediately.
    expect(await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, sendB, (k) => warnings.push(k), 'https://gw-b.example.com')).toBe('synced');
    expect(gwBCalls).toEqual([{ 'h:runner-1:s1': true }]);

    // Stale Gateway A rejects with HTTP 404 unsupported; Gateway B must remain supported and silent.
    rejectA(Object.assign(new Error('HTTP_404'), { status: 404, code: 'HTTP_404' }));
    await Promise.resolve();
    await Promise.resolve();

    expect(warnings).toEqual([]);
    expect(getArchiveSyncCapability()).toMatchObject({ status: 'supported', localOnly: false });
    expect(JSON.parse(localStorage.getItem(`osmat.archivedRemoteSessions.v1.${scope}.pending`) || '{}')).toEqual({});

    // Further updates on Gateway B continue syncing normally.
    writeArchivedRemoteSessionKeys(new Set(['h:runner-1:s1', 'h:runner-1:s2']));
    await Promise.resolve();
    await Promise.resolve();
    expect(gwBCalls).toEqual([{ 'h:runner-1:s1': true }, { 'h:runner-1:s2': true }]);
  });

  it('preserves pending entry for Gateway B retry if stale Gateway A resolves while Gateway B transiently fails', async () => {
    const scope = 'acct-shared';
    const runners = [{ id: 'runner-1' }];
    let resolveA!: (value: { scope: string; revision: number; keys: string[] }) => void;
    const sendA = () => new Promise<{ scope: string; revision: number; keys: string[] }>((resolve) => {
      resolveA = resolve;
    });
    let rejectB1!: (reason?: unknown) => void;
    let gwBAttempt = 0;
    const sendB = (sc: string, changes: Record<string, boolean>) => {
      gwBAttempt += 1;
      if (gwBAttempt === 1) {
        return new Promise<never>((_resolve, reject) => {
          rejectB1 = reject;
        });
      }
      return Promise.resolve({ scope: sc, revision: 1, keys: Object.keys(changes).filter((k) => changes[k]) });
    };

    await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, sendA, undefined, 'https://gw-a.example.com');
    writeArchivedRemoteSessionKeys(new Set(['h:runner-1:s1']));
    await Promise.resolve();

    const switchPromise = syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, sendB, undefined, 'https://gw-b.example.com');
    await Promise.resolve();
    expect(gwBAttempt).toBe(1);

    // Stale Gateway A resolves before Gateway B fails; it must not delete Gateway B's pending entry.
    resolveA({ scope, revision: 1, keys: ['h:runner-1:s1'] });
    await Promise.resolve();
    rejectB1(new Error('network_timeout'));
    expect(await switchPromise).toBe('failed');

    expect(Object.keys(JSON.parse(localStorage.getItem(`osmat.archivedRemoteSessions.v1.${scope}.pending`) || '{}'))).toEqual(['h:runner-1:s1']);
    expect(await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, sendB, undefined, 'https://gw-b.example.com')).toBe('synced');
    expect(gwBAttempt).toBe(2);
    expect(JSON.parse(localStorage.getItem(`osmat.archivedRemoteSessions.v1.${scope}.pending`) || '{}')).toEqual({});
  });

  it('preserves pending entry for Gateway B retry after A(S) -> B(S, failed) -> C(T) -> A ACK -> B(S)', async () => {
    const scopeS = 'acct-scope-s';
    const scopeT = 'acct-scope-t';
    const runners = [{ id: 'runner-1' }];
    let resolveA!: (value: { scope: string; revision: number; keys: string[] }) => void;
    const sendA = () => new Promise<{ scope: string; revision: number; keys: string[] }>((resolve) => {
      resolveA = resolve;
    });
    let gwBAttempt = 0;
    const sendB = async (sc: string, changes: Record<string, boolean>) => {
      gwBAttempt += 1;
      if (gwBAttempt === 1) throw new Error('network_timeout');
      return { scope: sc, revision: 1, keys: Object.keys(changes).filter((k) => changes[k]) };
    };
    const sendC = async (sc: string, changes: Record<string, boolean>) => ({
      scope: sc,
      revision: 1,
      keys: Object.keys(changes).filter((k) => changes[k]),
    });

    // 1. Gateway A (scope S) starts flushing s1 and stays in flight.
    await syncRemoteArchives({ scope: scopeS, revision: 0, keys: [] }, runners, sendA, undefined, 'https://gw-a.example.com');
    writeArchivedRemoteSessionKeys(new Set(['h:runner-1:s1']));
    await Promise.resolve();

    // 2. Switch to Gateway B (same scope S); B attempts s1 and fails, leaving pending(S) = { s1: seq1 }.
    expect(await syncRemoteArchives({ scope: scopeS, revision: 0, keys: [] }, runners, sendB, undefined, 'https://gw-b.example.com')).toBe('failed');
    expect(gwBAttempt).toBe(1);
    expect(Object.keys(JSON.parse(localStorage.getItem(`osmat.archivedRemoteSessions.v1.${scopeS}.pending`) || '{}'))).toEqual(['h:runner-1:s1']);

    // 3. Switch to Gateway C on a different scope T.
    expect(await syncRemoteArchives({ scope: scopeT, revision: 0, keys: [] }, runners, sendC, undefined, 'https://gw-c.example.com')).toBe('noop');

    // 4. Stale Gateway A ACK arrives while active scope is T; it must NOT delete Gateway B's pending(S) entry.
    resolveA({ scope: scopeS, revision: 1, keys: ['h:runner-1:s1'] });
    await Promise.resolve();
    await Promise.resolve();
    expect(Object.keys(JSON.parse(localStorage.getItem(`osmat.archivedRemoteSessions.v1.${scopeS}.pending`) || '{}'))).toEqual(['h:runner-1:s1']);

    // 5. Returning to Gateway B (scope S) retries and syncs s1, then clears pending(S).
    expect(await syncRemoteArchives({ scope: scopeS, revision: 0, keys: [] }, runners, sendB, undefined, 'https://gw-b.example.com')).toBe('synced');
    expect(gwBAttempt).toBe(2);
    expect([...readArchivedRemoteSessionKeys()]).toEqual(['h:runner-1:s1']);
    expect(JSON.parse(localStorage.getItem(`osmat.archivedRemoteSessions.v1.${scopeS}.pending`) || '{}')).toEqual({});
  });

  it('clears cached unsupported archive scopes for non-active accounts on clearPlatformTenantCaches()', async () => {
    const origin = 'https://gw.example.com';
    const runners = [{ id: 'r1' }];
    const warnings: Array<ArchiveFailureKind | undefined> = [];
    let legacyCalls = 0;
    const sendUnsupported = async () => {
      legacyCalls += 1;
      throw Object.assign(new Error('HTTP_404'), { status: 404, code: 'HTTP_404' });
    };
    const syncedScopes: string[] = [];
    const sendOk = async (sc: string, changes: Record<string, boolean>) => {
      syncedScopes.push(sc);
      return { scope: sc, revision: 1, keys: Object.keys(changes).filter((k) => changes[k]) };
    };

    // 1. Account A hits unsupported on origin, then user switches to Account B (making B the active scope).
    await syncRemoteArchives({ scope: 'acct-alice', revision: 0, keys: [] }, runners, sendUnsupported, (k) => warnings.push(k), origin);
    writeArchivedRemoteSessionKeys(new Set(['p:r1:a1']));
    await Promise.resolve();
    expect(getArchiveSyncCapability().status).toBe('unsupported');
    expect(warnings).toEqual(['unsupported']);

    await syncRemoteArchives({ scope: 'acct-bob', revision: 0, keys: [] }, runners, sendOk, undefined, origin);
    writeArchivedRemoteSessionKeys(new Set(['p:r1:b1']));
    await Promise.resolve();
    expect(getArchiveSyncCapability().status).toBe('supported');

    // 2. Full tenant reset clears non-active Account A's cached unsupported capability as well.
    clearPlatformTenantCaches();

    // 3. Re-login to Account A on an upgraded gateway probes and syncs on the first call.
    await syncRemoteArchives({ scope: 'acct-alice', revision: 0, keys: [] }, runners, sendOk, undefined, origin);
    expect(getArchiveSyncCapability().status).toBe('unknown');
    expect(getArchiveSyncCapability().localOnly).toBe(false);
    writeArchivedRemoteSessionKeys(new Set(['p:r1:a2']));
    await Promise.resolve();
    expect(getArchiveSyncCapability().status).toBe('supported');
    expect(syncedScopes).toEqual(['acct-bob', 'acct-alice']);

    // 4. After another tenant reset against a genuinely legacy gateway, it downgrades cleanly and notifies once without looping.
    clearPlatformTenantCaches();
    warnings.length = 0;
    legacyCalls = 0;
    await syncRemoteArchives({ scope: 'acct-alice', revision: 0, keys: [] }, runners, sendUnsupported, (k) => warnings.push(k), origin);
    writeArchivedRemoteSessionKeys(new Set(['p:r1:a3']));
    await Promise.resolve();
    expect(await syncRemoteArchives({ scope: 'acct-alice', revision: 0, keys: [] }, runners, sendUnsupported, (k) => warnings.push(k), origin)).toBe('unsupported');
    expect(legacyCalls).toBe(1);
    expect(warnings).toEqual(['unsupported']);
    expect(getArchiveSyncCapability()).toMatchObject({ status: 'unsupported', localOnly: true });
  });

  it('ignores stale in-flight archive sync 404 after clearPlatformTenantCaches() and same-scope re-login', async () => {
    const origin = 'https://inflight-archive-gw.example.com';
    const runners = [{ id: 'r1' }];
    const oldWarnings: Array<ArchiveFailureKind | undefined> = [];
    let rejectOld!: (err: unknown) => void;
    let resolveNew!: (snap: { scope: string; revision: number; keys: string[] }) => void;
    const sendOld = () => new Promise<{ scope: string; revision: number; keys: string[] }>((_resolve, reject) => {
      rejectOld = reject;
    });
    let newCalls = 0;
    const sendNew = () => {
      newCalls += 1;
      return new Promise<{ scope: string; revision: number; keys: string[] }>((resolve) => {
        resolveNew = resolve;
      });
    };

    await syncRemoteArchives({ scope: 'acct-alice', revision: 0, keys: [] }, runners, sendOld, (k) => oldWarnings.push(k), origin);
    writeArchivedRemoteSessionKeys(new Set(['p:r1:old-1']));

    // Reset tenant caches while the previous generation's archive patch is still in-flight.
    clearPlatformTenantCaches();

    // Re-login to the same logical scope and trigger a fresh archive write before the old patch rejects.
    await syncRemoteArchives({ scope: 'acct-alice', revision: 0, keys: [] }, runners, sendNew, undefined, origin);
    writeArchivedRemoteSessionKeys(new Set(['p:r1:new-1']));
    expect(newCalls).toBe(1);

    // Late 404 from the previous generation must not mark unsupported or fire warnings.
    rejectOld(Object.assign(new Error('HTTP_404'), { status: 404, code: 'HTTP_404' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(getArchiveSyncCapability().status).toBe('unknown');
    expect(oldWarnings).toEqual([]);

    resolveNew({ scope: 'acct-alice', revision: 1, keys: ['p:r1:new-1'] });
    await Promise.resolve();
    await Promise.resolve();
    expect(getArchiveSyncCapability().status).toBe('supported');
  });

  it('scopes legacy snapshot === null per gateway/account, notifies unsupported once, and keeps local toggles off pending queue', async () => {
    const runners = [{ id: 'r1' }];
    const warnings: Array<ArchiveFailureKind | undefined> = [];
    const capSnapshots: Array<{ status: string; localOnly: boolean; reason?: string }> = [];
    const unsubscribe = subscribeArchiveSyncCapability(() => {
      const cap = getArchiveSyncCapability();
      capSnapshots.push({ status: cap.status, localOnly: cap.localOnly, reason: cap.reason });
    });
    let sendCalls = 0;
    const send = async (sc: string) => {
      sendCalls += 1;
      return { scope: sc, revision: 1, keys: [] };
    };

    const res1 = await syncRemoteArchives(null, runners, send, (k) => warnings.push(k), 'https://legacy.example.com/', 'acct-a');
    expect(res1).toBe('unsupported');
    const scopedKeyA = getActiveArchiveScope();
    expect(scopedKeyA).toMatch(/^osmat\.archivedRemoteSessions\.v1\.legacy-pfx-[0-9a-f]{16}$/);
    expect(getArchiveSyncCapability()).toEqual({
      scope: scopedKeyA,
      status: 'unsupported',
      localOnly: true,
      reason: 'missing_archives_capability',
    });
    expect(warnings).toEqual(['unsupported']);
    expect(formatArchiveSyncFailureToast(warnings[0])).toBe('当前网关不支持跨设备归档同步，归档仅保存在本机');
    expect(capSnapshots).toContainEqual({
      status: 'unsupported',
      localOnly: true,
      reason: 'missing_archives_capability',
    });

    writeArchivedRemoteSessionKeys(new Set(['h:r1:acct-a-secret-session']));
    expect([...readArchivedRemoteSessionKeys()]).toEqual(['h:r1:acct-a-secret-session']);
    expect(localStorage.getItem('osmat.archivedRemoteSessions.v1')).toBeNull();
    expect(localStorage.getItem(`${scopedKeyA}.pending`)).toBeNull();

    // Repeated polls on the same legacy gateway (including case/trailing-slash variations) do not duplicate warnings or send requests.
    for (let i = 0; i < 3; i += 1) {
      const res = await syncRemoteArchives(null, runners, send, (k) => warnings.push(k), 'https://LEGACY.EXAMPLE.COM', 'acct-a');
      expect(res).toBe('unsupported');
    }
    expect(await flushArchiveChanges()).toBe('unsupported');
    unsubscribe();
    expect(sendCalls).toBe(0);
    expect(warnings).toEqual(['unsupported']);
    expect([...readArchivedRemoteSessionKeys()]).toEqual(['h:r1:acct-a-secret-session']);
  });

  it('isolates legacy snapshot === null local archives across Account A and Account B on the same gateway', async () => {
    const origin = 'https://legacy.example.com';
    const runners = [{ id: 'r1' }];
    const warnings: Array<ArchiveFailureKind | undefined> = [];
    const send = async (sc: string) => ({ scope: sc, revision: 1, keys: [] });

    await syncRemoteArchives(null, runners, send, (k) => warnings.push(k), origin, 'acct-a');
    const scopeA = getActiveArchiveScope();
    writeArchivedRemoteSessionKeys(new Set(['h:r1:acct-a-secret-session']));
    expect([...readArchivedRemoteSessionKeys()]).toEqual(['h:r1:acct-a-secret-session']);
    expect(warnings).toEqual(['unsupported']);

    // Switch to Account B on the same legacy gateway: Account A keys must never leak.
    await syncRemoteArchives(null, runners, send, (k) => warnings.push(k), origin, 'acct-b');
    const scopeB = getActiveArchiveScope();
    expect(scopeB).not.toBe(scopeA);
    expect(scopeB).toMatch(/^osmat\.archivedRemoteSessions\.v1\.legacy-pfx-[0-9a-f]{16}$/);
    expect([...readArchivedRemoteSessionKeys()]).toEqual([]);
    expect(warnings).toEqual(['unsupported', 'unsupported']);

    writeArchivedRemoteSessionKeys(new Set(['h:r1:acct-b-session']));
    expect([...readArchivedRemoteSessionKeys()]).toEqual(['h:r1:acct-b-session']);

    // Switching back to Account A restores Account A marks without duplicating the unsupported notice.
    await syncRemoteArchives(null, runners, send, (k) => warnings.push(k), origin, 'acct-a');
    expect(getActiveArchiveScope()).toBe(scopeA);
    expect([...readArchivedRemoteSessionKeys()]).toEqual(['h:r1:acct-a-secret-session']);
    expect(warnings).toEqual(['unsupported', 'unsupported']);

    // Switching back to Account B restores Account B marks.
    await syncRemoteArchives(null, runners, send, (k) => warnings.push(k), origin, 'acct-b');
    expect(getActiveArchiveScope()).toBe(scopeB);
    expect([...readArchivedRemoteSessionKeys()]).toEqual(['h:r1:acct-b-session']);
  });

  it('preserves disconnectArchiveSync() for real disconnects, tenant resets, and bare snapshot === null calls', async () => {
    const origin = 'https://legacy.example.com';
    const runners = [{ id: 'r1' }];
    const warnings: Array<ArchiveFailureKind | undefined> = [];
    const send = async (sc: string) => ({ scope: sc, revision: 1, keys: [] });

    await syncRemoteArchives(null, runners, send, (k) => warnings.push(k), origin, 'acct-a');
    expect(getArchiveSyncCapability().status).toBe('unsupported');
    expect(warnings).toEqual(['unsupported']);

    // Real disconnect resets to unscoped LEGACY_KEY with disconnected reason and clears unsupported cache.
    disconnectArchiveSync();
    expect(getArchiveSyncCapability()).toEqual({
      scope: 'osmat.archivedRemoteSessions.v1',
      status: 'unknown',
      localOnly: true,
      reason: 'disconnected',
    });

    // Reconnecting to the same legacy gateway notifies unsupported cleanly again.
    await syncRemoteArchives(null, runners, send, (k) => warnings.push(k), origin, 'acct-a');
    expect(warnings).toEqual(['unsupported', 'unsupported']);

    // Bare syncRemoteArchives(null, ...) without origin/account behaves as disconnectArchiveSync().
    syncRemoteArchives(null, runners, send, (k) => warnings.push(k));
    expect(getArchiveSyncCapability()).toEqual({
      scope: 'osmat.archivedRemoteSessions.v1',
      status: 'unknown',
      localOnly: true,
      reason: 'disconnected',
    });
    expect(warnings).toEqual(['unsupported', 'unsupported']);

    // Tenant logout clears legacy scoped storage and cached unsupported state.
    await syncRemoteArchives(null, runners, send, (k) => warnings.push(k), origin, 'acct-a');
    const legacyKey = getActiveArchiveScope();
    writeArchivedRemoteSessionKeys(new Set(['h:r1:before-logout']));
    expect(localStorage.getItem(legacyKey)).not.toBeNull();
    clearPlatformTenantCaches();
    expect(localStorage.getItem(legacyKey)).toBeNull();
    expect(getArchiveSyncCapability()).toEqual({
      scope: 'osmat.archivedRemoteSessions.v1',
      status: 'unknown',
      localOnly: true,
      reason: 'disconnected',
    });
  });

  it('migrates runner-matching keys from both LEGACY_KEY and account legacy scoped key when a gateway upgrades', async () => {
    const origin = 'https://upgrade.example.com';
    const runners = [{ id: 'r1' }];
    const sendCalls: Array<{ scope: string; changes: Record<string, boolean> }> = [];
    const sendOk = async (sc: string, changes: Record<string, boolean>) => {
      sendCalls.push({ scope: sc, changes: { ...changes } });
      return { scope: sc, revision: sendCalls.length, keys: Object.keys(changes).filter((k) => changes[k]) };
    };

    // Pre-seed unscoped LEGACY_KEY with one matching runner key and one unrelated runner key.
    localStorage.setItem(
      'osmat.archivedRemoteSessions.v1',
      JSON.stringify(['h:r1:from-unscoped', 'h:other-runner:stay-unscoped']),
    );

    // Account A saves local archives while gateway is legacy (snapshot === null).
    await syncRemoteArchives(null, runners, sendOk, undefined, origin, 'acct-a');
    const legacyScopeA = getActiveArchiveScope();
    writeArchivedRemoteSessionKeys(new Set(['h:r1:acct-a-local', 'h:other-runner:acct-a-other']));

    // Account B also saves local archives on the same legacy gateway.
    await syncRemoteArchives(null, runners, sendOk, undefined, origin, 'acct-b');
    const legacyScopeB = getActiveArchiveScope();
    writeArchivedRemoteSessionKeys(new Set(['h:r1:acct-b-local']));

    // Gateway upgrades and returns a real ArchiveSnapshot for Account A.
    const upgradeStatus = await syncRemoteArchives(
      { scope: 'server-acct-a', revision: 0, keys: [] },
      runners,
      sendOk,
      undefined,
      origin,
      'acct-a',
    );
    expect(upgradeStatus).toBe('synced');
    expect(sendCalls).toEqual([
      {
        scope: 'server-acct-a',
        changes: {
          'h:r1:from-unscoped': true,
          'h:r1:acct-a-local': true,
        },
      },
    ]);
    expect(getArchiveSyncCapability()).toMatchObject({
      scope: 'osmat.archivedRemoteSessions.v1.server-acct-a',
      status: 'supported',
      localOnly: false,
    });
    expect([...readArchivedRemoteSessionKeys()].sort()).toEqual(['h:r1:acct-a-local', 'h:r1:from-unscoped']);

    // Imported keys are removed from LEGACY_KEY and Account A's legacy key; unrelated runner and Account B keys remain intact.
    expect(JSON.parse(localStorage.getItem('osmat.archivedRemoteSessions.v1') || '[]')).toEqual(['h:other-runner:stay-unscoped']);
    expect(JSON.parse(localStorage.getItem(legacyScopeA) || '[]')).toEqual(['h:other-runner:acct-a-other']);
    expect(JSON.parse(localStorage.getItem(legacyScopeB) || '[]')).toEqual(['h:r1:acct-b-local']);
  });
});
