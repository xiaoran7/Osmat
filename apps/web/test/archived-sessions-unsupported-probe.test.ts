/**
 * Regression suite for unsupported archive endpoint probing in archivedSessionsStore:
 * 1) Classifies HTTP 404/405/501 as unsupported while excluding business 404 codes
 * 2) Stops retry loops, clears pending queue, preserves local marks, and notifies once reactively
 * 3) Preserves retry queue on business 404s and transient errors, then syncs on recovery
 * 4) Resets unsupported capability on account switch, gateway origin switch, or disconnect/reconnect
 * Author: Tanner
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  disconnectArchiveSync,
  flushArchiveChanges,
  formatArchiveSyncFailureToast,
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
});
