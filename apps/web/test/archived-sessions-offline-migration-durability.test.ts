/**
 * Fault-injection durability tests for offline archive migration:
 * 1) Single-write cleanup failure (OFFLINE_PENDING_KEY fails, .offlineImported succeeds) + cold reload
 * 2) Double-write failure (OFFLINE_PENDING_KEY + .offlineImported fail) while pending + cold reload
 * 3) Persistent double-write failure across server confirmation + second cold reload + storage recovery
 * 4) Source cleanup succeeds while scoped acked marker cleanup fails + cold restart with reused seq
 * 5) Legacy gateway double-write atomic rollback & single-write cross-reload deduplication
 * Author: Tanner
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  disconnectArchiveSync,
  flushArchiveChanges,
  readArchivedRemoteSessionKeys,
  resetArchivedRemoteSessionCacheForTests,
  syncRemoteArchives,
  writeArchivedRemoteSessionKeys,
} from '../src/state/archivedSessionsStore';

const LEGACY_KEY = 'osmat.archivedRemoteSessions.v1';
const OFFLINE_PENDING_KEY = `${LEGACY_KEY}.offlinePending`;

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
  Object.defineProperty(globalThis, 'sessionStorage', { value: mock, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', {
    value: {
      localStorage: mock,
      sessionStorage: mock,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    },
    configurable: true,
    writable: true,
  });
  return bag;
}

describe('archivedSessionsStore — offline migration fault-injection durability', () => {
  beforeEach(() => {
    installMemoryLocalStorage();
    resetArchivedRemoteSessionCacheForTests();
  });

  it('does not replay stale offline delta over newer user archive when OFFLINE_PENDING_KEY cleanup fails (scoped & reload)', async () => {
    const scope = 'acct-cleanup-fail';
    const origin = 'https://gw.example.com';
    const runners = [{ id: 'r1' }];
    const key = 'h:r1:session-cleanup';
    const scopedPendingKey = `${LEGACY_KEY}.${scope}.pending`;
    const importedKey = `${LEGACY_KEY}.${scope}.offlineImported`;

    localStorage.setItem(LEGACY_KEY, JSON.stringify([key]));
    resetArchivedRemoteSessionCacheForTests();
    writeArchivedRemoteSessionKeys(new Set());
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}')).toEqual({
      [key]: { archived: false, seq: 1, opId: expect.any(String) },
    });

    const originalSetItem = localStorage.setItem.bind(localStorage);
    let failOfflineCleanup = true;
    localStorage.setItem = (name, value) => {
      if (failOfflineCleanup && name === OFFLINE_PENDING_KEY) throw new Error('offline cleanup quota error');
      originalSetItem(name, value);
    };

    const serverKeys = new Set<string>([key]);
    let rev = 9;
    let blockSend = true;
    const sendCalls: Array<Record<string, boolean>> = [];
    const sendPatch = async (sc: string, changes: Record<string, boolean>) => {
      sendCalls.push({ ...changes });
      if (blockSend) throw new Error('temporary network error');
      for (const [k, archived] of Object.entries(changes)) {
        if (archived) serverKeys.add(k);
        else serverKeys.delete(k);
      }
      rev += 1;
      return { scope: sc, revision: rev, keys: [...serverKeys] };
    };

    expect(await syncRemoteArchives({ scope, revision: rev, keys: [...serverKeys] }, runners, sendPatch, undefined, origin)).toBe('failed');
    const afterFirstMerge = JSON.parse(localStorage.getItem(scopedPendingKey) || '{}');
    expect(afterFirstMerge[key]?.archived).toBe(false);
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}')[key]?.archived).toBe(false);

    writeArchivedRemoteSessionKeys(new Set([key]));
    await Promise.resolve();
    await Promise.resolve();
    const afterUserArchive = JSON.parse(localStorage.getItem(scopedPendingKey) || '{}');
    expect(afterUserArchive[key]?.archived).toBe(true);
    expect(afterUserArchive[key]?.seq).toBeGreaterThan(afterFirstMerge[key]!.seq);

    expect(await syncRemoteArchives({ scope, revision: rev, keys: [...serverKeys] }, runners, sendPatch, undefined, origin)).toBe('failed');
    const afterRepeatInSession = JSON.parse(localStorage.getItem(scopedPendingKey) || '{}');
    expect(afterRepeatInSession[key]?.archived).toBe(true);
    expect(afterRepeatInSession[key]?.seq).toBe(afterUserArchive[key]!.seq);

    resetArchivedRemoteSessionCacheForTests();
    blockSend = false;
    failOfflineCleanup = false;
    localStorage.setItem = originalSetItem;
    expect(await syncRemoteArchives({ scope, revision: rev, keys: [...serverKeys] }, runners, sendPatch, undefined, origin)).toBe('synced');
    expect(sendCalls[sendCalls.length - 1]).toEqual({ [key]: true });
    expect(readArchivedRemoteSessionKeys().has(key)).toBe(true);
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}')).toEqual({});
    expect(localStorage.getItem(importedKey)).toBeNull();
  });

  it('does not replay stale offline delta after double-write failure (offlinePending + .offlineImported) and cold reload', async () => {
    const scope = 'acct-double-fail-cold';
    const origin = 'https://gw.example.com';
    const runners = [{ id: 'r1' }];
    const key = 'h:r1:session-double-fail';
    const scopedPendingKey = `${LEGACY_KEY}.${scope}.pending`;
    const importedKey = `${LEGACY_KEY}.${scope}.offlineImported`;

    localStorage.setItem(LEGACY_KEY, JSON.stringify([key]));
    resetArchivedRemoteSessionCacheForTests();
    writeArchivedRemoteSessionKeys(new Set());
    const initialOffline = JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}');
    expect(initialOffline).toEqual({
      [key]: { archived: false, seq: 1, opId: expect.any(String) },
    });
    const expectedToken = `0:1:${initialOffline[key].opId}`;

    const originalSetItem = localStorage.setItem.bind(localStorage);
    let failBoth = true;
    localStorage.setItem = (name, value) => {
      if (failBoth && (name === OFFLINE_PENDING_KEY || name === importedKey)) {
        throw new Error('storage full');
      }
      originalSetItem(name, value);
    };

    const serverKeys = new Set<string>([key]);
    let rev = 9;
    let blockSend = true;
    const sendCalls: Array<Record<string, boolean>> = [];
    const sendPatch = async (sc: string, changes: Record<string, boolean>) => {
      sendCalls.push({ ...changes });
      if (blockSend) throw new Error('temporary network error');
      for (const [k, archived] of Object.entries(changes)) {
        if (archived) serverKeys.add(k);
        else serverKeys.delete(k);
      }
      rev += 1;
      return { scope: sc, revision: rev, keys: [...serverKeys] };
    };

    expect(await syncRemoteArchives({ scope, revision: rev, keys: [...serverKeys] }, runners, sendPatch, undefined, origin)).toBe('failed');
    const afterFirstMerge = JSON.parse(localStorage.getItem(scopedPendingKey) || '{}');
    expect(afterFirstMerge[key]?.archived).toBe(false);
    expect(afterFirstMerge[key]?.importedOfflineToken).toBe(expectedToken);
    expect(localStorage.getItem(importedKey)).toBeNull();
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}')[key]?.archived).toBe(false);

    writeArchivedRemoteSessionKeys(new Set([key]));
    await Promise.resolve();
    await Promise.resolve();
    const afterUserArchive = JSON.parse(localStorage.getItem(scopedPendingKey) || '{}');
    expect(afterUserArchive[key]?.archived).toBe(true);
    expect(afterUserArchive[key]?.seq).toBeGreaterThan(afterFirstMerge[key]!.seq);
    expect(afterUserArchive[key]?.importedOfflineToken).toBe(expectedToken);

    resetArchivedRemoteSessionCacheForTests();
    failBoth = false;
    blockSend = false;
    localStorage.setItem = originalSetItem;

    expect(await syncRemoteArchives({ scope, revision: rev, keys: [...serverKeys] }, runners, sendPatch, undefined, origin)).toBe('synced');
    expect(sendCalls[sendCalls.length - 1]).toEqual({ [key]: true });
    expect(readArchivedRemoteSessionKeys().has(key)).toBe(true);
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}')).toEqual({});
    expect(JSON.parse(localStorage.getItem(scopedPendingKey) || '{}')).toEqual({});
    expect(localStorage.getItem(importedKey)).toBeNull();
  });

  it('retains durable acked dedup token when double-write failure persists through confirmation and prevents replay after second cold reload', async () => {
    const scope = 'acct-double-fail-post-ack';
    const origin = 'https://gw.example.com';
    const runners = [{ id: 'r1' }];
    const key = 'h:r1:session-post-ack';
    const scopedPendingKey = `${LEGACY_KEY}.${scope}.pending`;
    const importedKey = `${LEGACY_KEY}.${scope}.offlineImported`;

    // Seed offline unarchive (0:1) while disconnected.
    localStorage.setItem(LEGACY_KEY, JSON.stringify([key]));
    resetArchivedRemoteSessionCacheForTests();
    writeArchivedRemoteSessionKeys(new Set());
    const postAckOffline = JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}');
    expect(postAckOffline).toEqual({
      [key]: { archived: false, seq: 1, opId: expect.any(String) },
    });
    const postAckToken = `0:1:${postAckOffline[key].opId}`;

    // Inject persistent double-write failure (both OFFLINE_PENDING_KEY and .offlineImported fail).
    const originalSetItem = localStorage.setItem.bind(localStorage);
    let failBoth = true;
    localStorage.setItem = (name, value) => {
      if (failBoth && (name === OFFLINE_PENDING_KEY || name === importedKey)) {
        throw new Error('storage full');
      }
      originalSetItem(name, value);
    };

    const serverKeys = new Set<string>([key]);
    let rev = 9;
    let blockSend = true;
    const sendCalls: Array<Record<string, boolean>> = [];
    const sendPatch = async (sc: string, changes: Record<string, boolean>) => {
      sendCalls.push({ ...changes });
      if (blockSend) throw new Error('temporary network error');
      for (const [k, archived] of Object.entries(changes)) {
        if (archived) serverKeys.add(k);
        else serverKeys.delete(k);
      }
      rev += 1;
      return { scope: sc, revision: rev, keys: [...serverKeys] };
    };

    // 1. Initial reconnect: merges false@10 with importedOfflineToken, double-write fails.
    expect(await syncRemoteArchives({ scope, revision: rev, keys: [...serverKeys] }, runners, sendPatch, undefined, origin)).toBe('failed');
    // 2. User re-archives -> true@11 (preserving importedOfflineToken).
    writeArchivedRemoteSessionKeys(new Set([key]));
    await Promise.resolve();
    await Promise.resolve();

    // 3. Cold reload #1: double-write STILL failing, but network recovers and server confirms true@11!
    resetArchivedRemoteSessionCacheForTests();
    blockSend = false;
    expect(await syncRemoteArchives({ scope, revision: rev, keys: [...serverKeys] }, runners, sendPatch, undefined, origin)).toBe('synced');
    expect(sendCalls[sendCalls.length - 1]).toEqual({ [key]: true });
    expect(readArchivedRemoteSessionKeys().has(key)).toBe(true);
    // Durable acked token stays in scopedPendingKey because both OFFLINE_PENDING_KEY and .offlineImported failed.
    const afterAck = JSON.parse(localStorage.getItem(scopedPendingKey) || '{}');
    expect(afterAck[key]?.importedOfflineToken).toBe(postAckToken);
    expect(afterAck[key]?.acked).toBe(true);
    expect(localStorage.getItem(importedKey)).toBeNull();
    // Subsequent flush while acked-only must be a noop (never re-sends confirmed entry).
    const callsAfterAck = sendCalls.length;
    expect(await flushArchiveChanges()).toBe('noop');
    expect(sendCalls).toHaveLength(callsAfterAck);

    // 4. Cold reload #2 + storage recovers: stale offline false@1 must NOT replay as false@12!
    resetArchivedRemoteSessionCacheForTests();
    failBoth = false;
    localStorage.setItem = originalSetItem;
    expect(await syncRemoteArchives({ scope, revision: rev, keys: [...serverKeys] }, runners, sendPatch, undefined, origin)).toBe('noop');
    expect(sendCalls).toHaveLength(callsAfterAck);
    expect(readArchivedRemoteSessionKeys().has(key)).toBe(true);
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}')).toEqual({});
    expect(JSON.parse(localStorage.getItem(scopedPendingKey) || '{}')).toEqual({});
    expect(localStorage.getItem(importedKey)).toBeNull();
  });

  it('does not swallow a new cold-start offline op with reused seq when old source cleaned but acked marker cleanup failed', async () => {
    const scope = 'acct-seq-reuse-after-partial-cleanup';
    const origin = 'https://gw.example.com';
    const runners = [{ id: 'r1' }];
    const key = 'h:r1:session-seq-reuse';
    const scopedPendingKey = `${LEGACY_KEY}.${scope}.pending`;
    const importedKey = `${LEGACY_KEY}.${scope}.offlineImported`;

    // 1. Offline #1: archive (seq: 1) then unarchive (seq: 2) -> false@2 with opId1.
    writeArchivedRemoteSessionKeys(new Set([key]));
    writeArchivedRemoteSessionKeys(new Set());
    const offline1 = JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}');
    expect(offline1[key]).toEqual({ archived: false, seq: 2, opId: expect.any(String) });
    const firstOpId = offline1[key].opId as string;

    // 2. Reconnect with double-write failure -> user re-archives -> confirmed true, leaving acked marker.
    const originalSetItem = localStorage.setItem.bind(localStorage);
    let failOfflineAndImported = true;
    let failScopedPending = false;
    localStorage.setItem = (name, value) => {
      if (failOfflineAndImported && (name === OFFLINE_PENDING_KEY || name === importedKey)) {
        throw new Error('storage full');
      }
      if (failScopedPending && name === scopedPendingKey) {
        throw new Error('scoped cleanup write failed');
      }
      originalSetItem(name, value);
    };

    const serverKeys = new Set<string>([key]);
    let rev = 9;
    let blockSend = true;
    const sendCalls: Array<Record<string, boolean>> = [];
    const sendPatch = async (sc: string, changes: Record<string, boolean>) => {
      sendCalls.push({ ...changes });
      if (blockSend) throw new Error('temporary network error');
      for (const [k, archived] of Object.entries(changes)) {
        if (archived) serverKeys.add(k);
        else serverKeys.delete(k);
      }
      rev += 1;
      return { scope: sc, revision: rev, keys: [...serverKeys] };
    };

    expect(await syncRemoteArchives({ scope, revision: rev, keys: [...serverKeys] }, runners, sendPatch, undefined, origin)).toBe('failed');
    writeArchivedRemoteSessionKeys(new Set([key]));
    await Promise.resolve();
    await Promise.resolve();

    blockSend = false;
    expect(await syncRemoteArchives({ scope, revision: rev, keys: [...serverKeys] }, runners, sendPatch, undefined, origin)).toBe('synced');
    const afterAck = JSON.parse(localStorage.getItem(scopedPendingKey) || '{}');
    expect(afterAck[key]?.acked).toBe(true);
    expect(afterAck[key]?.importedOfflineToken).toBe(`0:2:${firstOpId}`);

    // 3. Partial recovery: old OFFLINE_PENDING_KEY cleanup succeeds, but scopedPendingKey marker cleanup fails.
    failOfflineAndImported = false;
    failScopedPending = true;
    expect(await syncRemoteArchives({ scope, revision: rev, keys: [...serverKeys] }, runners, sendPatch, undefined, origin)).toBe('noop');
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}')).toEqual({});
    const lingeringAcked = JSON.parse(localStorage.getItem(scopedPendingKey) || '{}');
    expect(lingeringAcked[key]?.acked).toBe(true);
    expect(lingeringAcked[key]?.importedOfflineToken).toBe(`0:2:${firstOpId}`);

    // 4. Disconnect + cold restart (nextMutationSeq resets to 0); storage recovers.
    failScopedPending = false;
    localStorage.setItem = originalSetItem;
    disconnectArchiveSync();
    resetArchivedRemoteSessionCacheForTests();

    // 5. Offline #2 from empty OFFLINE_PENDING_KEY: archive (seq: 1) then unarchive (seq: 2) -> new false@2!
    writeArchivedRemoteSessionKeys(new Set([key]));
    writeArchivedRemoteSessionKeys(new Set());
    const offline2 = JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}');
    expect(offline2[key]).toEqual({ archived: false, seq: 2, opId: expect.any(String) });
    expect(offline2[key].opId).not.toBe(firstOpId);

    // 6. Reconnect: new false@2 must NOT collide with stale acked marker; it must flush archived: false!
    expect(await syncRemoteArchives({ scope, revision: rev, keys: [...serverKeys] }, runners, sendPatch, undefined, origin)).toBe('synced');
    expect(sendCalls[sendCalls.length - 1]).toEqual({ [key]: false });
    expect(readArchivedRemoteSessionKeys().has(key)).toBe(false);
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}')).toEqual({});
    expect(JSON.parse(localStorage.getItem(scopedPendingKey) || '{}')).toEqual({});
    expect(localStorage.getItem(importedKey)).toBeNull();
  });

  it('does not replay stale offline delta over newer legacy-gateway archive on cleanup fail + reload, and rolls back on double-write failure', async () => {
    const origin = 'https://legacy-cleanup.example.com';
    const runners = [{ id: 'r1' }];
    const key = 'h:r1:legacy-cleanup';
    const sendPatch = async (sc: string) => ({ scope: sc, revision: 1, keys: [] });

    await syncRemoteArchives(null, runners, sendPatch, undefined, origin, 'acct-a');
    writeArchivedRemoteSessionKeys(new Set([key]));
    expect(readArchivedRemoteSessionKeys().has(key)).toBe(true);

    disconnectArchiveSync();
    localStorage.setItem(LEGACY_KEY, JSON.stringify([key]));
    resetArchivedRemoteSessionCacheForTests();
    writeArchivedRemoteSessionKeys(new Set());
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}')).toEqual({
      [key]: { archived: false, seq: 1, opId: expect.any(String) },
    });

    const originalSetItem = localStorage.setItem.bind(localStorage);
    let failOffline = true;
    let failImported = true;
    localStorage.setItem = (name, value) => {
      if ((failOffline && name === OFFLINE_PENDING_KEY) || (failImported && name.endsWith('.offlineImported'))) {
        throw new Error('storage full');
      }
      originalSetItem(name, value);
    };

    expect(await syncRemoteArchives(null, runners, sendPatch, undefined, origin, 'acct-a')).toBe('unsupported');
    expect(readArchivedRemoteSessionKeys().has(key)).toBe(true);
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}')[key]?.archived).toBe(false);

    failImported = false;
    resetArchivedRemoteSessionCacheForTests();
    expect(await syncRemoteArchives(null, runners, sendPatch, undefined, origin, 'acct-a')).toBe('unsupported');
    expect(readArchivedRemoteSessionKeys().has(key)).toBe(false);
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}')[key]?.archived).toBe(false);

    writeArchivedRemoteSessionKeys(new Set([key]));
    expect(readArchivedRemoteSessionKeys().has(key)).toBe(true);
    resetArchivedRemoteSessionCacheForTests();

    failOffline = false;
    localStorage.setItem = originalSetItem;
    expect(await syncRemoteArchives(null, runners, sendPatch, undefined, origin, 'acct-a')).toBe('unsupported');
    expect(readArchivedRemoteSessionKeys().has(key)).toBe(true);
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}')).toEqual({});
  });
});
