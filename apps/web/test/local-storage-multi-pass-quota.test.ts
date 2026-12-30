import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import {
  LS_PRODUCT_KEYS,
  OSMAT_LOCAL_STORAGE_QUOTA_EVENT,
  onLocalStorageQuotaWarning,
  writeLocalJson,
} from '../src/state/productAndroidBridge';

function makeEntry(id: string, kind: SessionTreeEntry['kind'], content: string, parentId: string | null = null): SessionTreeEntry {
  return {
    id,
    parentId,
    kind,
    content,
    timestamp: '2026-12-26T10:00:00.000Z',
  };
}

function makeSession(overrides: Partial<PersistentChatSession> & { sessionId: string }): PersistentChatSession {
  return {
    title: '新建对话',
    pinned: false,
    archived: false,
    workspaceLabel: '',
    modelId: 'gpt-5',
    harnessMode: 'pi-sovereign',
    executionPlane: 'hybrid-auto',
    createdAt: '2026-12-26T09:00:00.000Z',
    updatedAt: '2026-12-26T10:00:00.000Z',
    entries: [],
    todos: [],
    ...overrides,
  };
}

function createQuotaError(message = 'QuotaExceededError'): Error {
  const err = new Error(message);
  err.name = 'QuotaExceededError';
  return err;
}

function installMockWindow(opts?: {
  initial?: Record<string, string>;
  maxTotalBytes?: number;
}) {
  const store = new Map<string, string>(Object.entries(opts?.initial ?? {}));
  const dispatched: CustomEvent[] = [];
  const totalBytes = () => {
    let sum = 0;
    for (const [k, v] of store.entries()) sum += k.length + v.length;
    return sum;
  };
  const localStorage = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => {
      const str = String(value);
      if (opts?.maxTotalBytes !== undefined) {
        const prevLen = store.has(key) ? key.length + store.get(key)!.length : 0;
        const nextTotal = totalBytes() - prevLen + key.length + str.length;
        if (nextTotal > opts.maxTotalBytes) {
          throw createQuotaError(`Quota exceeded (${nextTotal} > ${opts.maxTotalBytes})`);
        }
      }
      store.set(key, str);
    },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
  };
  vi.stubGlobal('window', {
    localStorage,
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: (ev: CustomEvent) => {
      dispatched.push(ev);
      return true;
    },
    location: { protocol: 'http:', hostname: 'localhost', port: '5173', pathname: '/', search: '', hash: '', origin: 'http://localhost:5173' },
  });
  return { store, dispatched };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('Bounded multi-pass localStorage quota recovery', () => {
  it('recovers session writes across multiple compaction passes when another key consumes most of localStorage without double-counting', () => {
    const oldUnpinned = Array.from({ length: 10 }, (_, idx) =>
      makeSession({
        sessionId: `sess_old_${String(idx).padStart(2, '0')}`,
        title: `Old ${idx}`,
        pinned: false,
        updatedAt: `2026-12-${String(10 + idx).padStart(2, '0')}T00:00:00.000Z`,
        entries: [makeEntry(`e_old_${idx}`, 'user', 'U'.repeat(550))],
      }),
    );
    const pinned = makeSession({
      sessionId: 'sess_pinned',
      title: 'Pinned',
      pinned: true,
      updatedAt: '2026-12-01T00:00:00.000Z',
      entries: [makeEntry('e_pin', 'user', 'P'.repeat(400))],
    });
    const active = makeSession({
      sessionId: 'sess_active',
      title: 'Active',
      pinned: false,
      updatedAt: '2026-12-26T12:00:00.000Z',
      entries: [makeEntry('e_act', 'user', 'A'.repeat(500))],
    });

    const fullPayload = [...oldUnpinned, pinned, active];
    const { store, dispatched } = installMockWindow({
      initial: { 'osmat.other.blob': 'X'.repeat(6500) },
      maxTotalBytes: 12000,
    });
    const setItemSpy = vi.spyOn(window.localStorage, 'setItem');
    const warnings: Array<{ key: string; activeSessionId?: string }> = [];
    const off = onLocalStorageQuotaWarning((detail) => warnings.push(detail));

    try {
      const result = writeLocalJson(LS_PRODUCT_KEYS.sessions, fullPayload, { activeSessionId: 'sess_active' });
      expect(result.ok).toBe(true);
      expect(result.status).toBe('compacted');
      expect(setItemSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(warnings).toHaveLength(0);
      expect(dispatched).toHaveLength(0);

      const saved = JSON.parse(store.get(LS_PRODUCT_KEYS.sessions) ?? '[]') as PersistentChatSession[];
      const savedById = new Map(saved.map((s) => [s.sessionId, s]));
      expect(savedById.get('sess_pinned')?.entries).toHaveLength(1);
      expect(savedById.get('sess_active')?.entries).toHaveLength(1);

      const uniqueTouched = oldUnpinned.filter((s) => {
        const next = savedById.get(s.sessionId);
        return !next || next.entries.length < s.entries.length;
      }).length;
      expect(result.compactedSessions).toBe(uniqueTouched);
      expect(result.compactedSessions).toBeLessThanOrEqual(oldUnpinned.length);
      expect(result.compactedEntries).toBe(uniqueTouched);
    } finally {
      off();
    }
  });

  it('recovers auxiliary key writes across multiple compaction passes while keeping the least-compacted fitting sessions', () => {
    const oldUnpinned = Array.from({ length: 8 }, (_, idx) =>
      makeSession({
        sessionId: `sess_aux_${String(idx).padStart(2, '0')}`,
        title: `Aux ${idx}`,
        pinned: false,
        updatedAt: `2026-12-${String(10 + idx).padStart(2, '0')}T00:00:00.000Z`,
        entries: [makeEntry(`e_aux_${idx}`, 'user', 'M'.repeat(650))],
      }),
    );
    const pinned = makeSession({
      sessionId: 'sess_aux_pinned',
      title: 'Pinned',
      pinned: true,
      updatedAt: '2026-12-01T00:00:00.000Z',
      entries: [makeEntry('e_ap', 'user', 'P'.repeat(300))],
    });
    const active = makeSession({
      sessionId: 'sess_aux_active',
      title: 'Active',
      pinned: false,
      updatedAt: '2026-12-26T12:00:00.000Z',
      entries: [makeEntry('e_aa', 'user', 'A'.repeat(300))],
    });

    const initialSessions = [...oldUnpinned, pinned, active];
    const auxKey = 'osmat.v2.drafts';
    const auxValue = { draft: 'D'.repeat(5500) };
    const { store, dispatched } = installMockWindow({
      initial: { [LS_PRODUCT_KEYS.sessions]: JSON.stringify(initialSessions) },
      maxTotalBytes: 10000,
    });
    const warnings: Array<{ key: string; activeSessionId?: string }> = [];
    const off = onLocalStorageQuotaWarning((detail) => warnings.push(detail));

    try {
      const result = writeLocalJson(auxKey, auxValue, { activeSessionId: 'sess_aux_active' });
      expect(result.ok).toBe(true);
      expect(result.status).toBe('compacted');
      expect(result.key).toBe(auxKey);
      expect(result.compactedSessions).toBeGreaterThan(0);
      expect(result.compactedSessions).toBeLessThanOrEqual(oldUnpinned.length);
      expect(store.get(auxKey)).toBe(JSON.stringify(auxValue));
      expect(warnings).toHaveLength(0);
      expect(dispatched).toHaveLength(0);

      const saved = JSON.parse(store.get(LS_PRODUCT_KEYS.sessions) ?? '[]') as PersistentChatSession[];
      expect(saved.find((s) => s.sessionId === 'sess_aux_pinned')?.entries).toHaveLength(1);
      expect(saved.find((s) => s.sessionId === 'sess_aux_active')?.entries).toHaveLength(1);
      // Binary search keeps unpinned sessions that still fit alongside the auxiliary key
      expect(saved.length).toBeGreaterThan(2);
    } finally {
      off();
    }
  });

  it('restores original sessions cache without evicting unpinned sessions when auxiliary target itself exceeds total quota', () => {
    const unpinned = Array.from({ length: 7 }, (_, idx) =>
      makeSession({
        sessionId: `sess_unpinned_${idx}`,
        title: `Unpinned ${idx}`,
        pinned: false,
        updatedAt: `2026-12-${String(10 + idx).padStart(2, '0')}T00:00:00.000Z`,
        entries: [makeEntry(`e_u_${idx}`, 'user', 'U'.repeat(160))],
      }),
    );
    const pinned = makeSession({
      sessionId: 'sess_pinned_keep',
      title: 'Pinned',
      pinned: true,
      updatedAt: '2026-12-01T00:00:00.000Z',
      entries: [makeEntry('e_p', 'user', 'P'.repeat(160))],
    });

    const initialSessions = [...unpinned, pinned];
    const initialSessionsRaw = JSON.stringify(initialSessions);
    expect(initialSessionsRaw.length).toBeLessThan(4500);

    const auxKey = 'osmat.v2.drafts';
    const auxValue = { draft: 'X'.repeat(4990) }; // JSON.stringify length === 5002 (> 4500 quota)
    expect(JSON.stringify(auxValue).length).toBe(5002);

    const { store, dispatched } = installMockWindow({
      initial: { [LS_PRODUCT_KEYS.sessions]: initialSessionsRaw },
      maxTotalBytes: 4500,
    });
    const warnings: Array<{ key: string; activeSessionId?: string }> = [];
    const off = onLocalStorageQuotaWarning((detail) => warnings.push(detail));

    try {
      const result = writeLocalJson(auxKey, auxValue);
      expect(result.ok).toBe(false);
      expect(result.status).toBe('quota_exceeded');
      expect(result.key).toBe(auxKey);
      expect(result.compactedSessions).toBeUndefined();
      expect(result.compactedEntries).toBeUndefined();
      expect(store.has(auxKey)).toBe(false);
      // All 8 original sessions (including all 7 unpinned sessions) remain intact
      expect(store.get(LS_PRODUCT_KEYS.sessions)).toBe(initialSessionsRaw);
      const saved = JSON.parse(store.get(LS_PRODUCT_KEYS.sessions) ?? '[]') as PersistentChatSession[];
      expect(saved).toHaveLength(8);
      expect(warnings).toEqual([{ key: auxKey, activeSessionId: undefined }]);
      expect(dispatched.some((ev) => ev.type === OSMAT_LOCAL_STORAGE_QUOTA_EVENT)).toBe(true);
    } finally {
      off();
    }
  });

  it('falls back to the least-compacted fitting candidate when restoring raw sessions hits quota due to a concurrent same-origin tab write', () => {
    const unpinned = Array.from({ length: 7 }, (_, idx) =>
      makeSession({
        sessionId: `sess_tab_unpinned_${idx}`,
        title: `Unpinned ${idx}`,
        pinned: false,
        updatedAt: `2026-12-${String(10 + idx).padStart(2, '0')}T00:00:00.000Z`,
        entries: [makeEntry(`e_tu_${idx}`, 'user', 'U'.repeat(160))],
      }),
    );
    const pinned = makeSession({
      sessionId: 'sess_tab_pinned',
      title: 'Pinned',
      pinned: true,
      updatedAt: '2026-12-01T00:00:00.000Z',
      entries: [makeEntry('e_tp', 'user', 'P'.repeat(160))],
    });

    const initialSessions = [...unpinned, pinned];
    const initialSessionsRaw = JSON.stringify(initialSessions);
    expect(initialSessionsRaw.length).toBeLessThan(4500);

    const auxKey = 'osmat.v2.drafts';
    const auxValue = { draft: 'X'.repeat(4990) };
    expect(JSON.stringify(auxValue).length).toBe(5002);

    const { store, dispatched } = installMockWindow({
      initial: { [LS_PRODUCT_KEYS.sessions]: initialSessionsRaw },
      maxTotalBytes: 4500,
    });

    // Simulate another same-origin tab consuming 2200 chars right after the first session probe write
    const origSetItem = window.localStorage.setItem;
    let injectedPeerWrite = false;
    vi.spyOn(window.localStorage, 'setItem').mockImplementation((k: string, v: string) => {
      origSetItem(k, v);
      if (!injectedPeerWrite && k === LS_PRODUCT_KEYS.sessions) {
        injectedPeerWrite = true;
        store.set('osmat.peer.tab', 'T'.repeat(2200));
      }
    });

    const warnings: Array<{ key: string; activeSessionId?: string }> = [];
    const off = onLocalStorageQuotaWarning((detail) => warnings.push(detail));

    try {
      const result = writeLocalJson(auxKey, auxValue);
      expect(injectedPeerWrite).toBe(true);
      expect(result.ok).toBe(false);
      expect(result.status).toBe('quota_exceeded');
      expect(result.key).toBe(auxKey);
      expect(store.has(auxKey)).toBe(false);
      expect(warnings).toEqual([{ key: auxKey, activeSessionId: undefined }]);
      expect(dispatched.some((ev) => ev.type === OSMAT_LOCAL_STORAGE_QUOTA_EVENT)).toBe(true);

      const saved = JSON.parse(store.get(LS_PRODUCT_KEYS.sessions) ?? '[]') as PersistentChatSession[];
      // Instead of leaving only the 1 pinned session from the most-compacted probe,
      // rollback searches candidates and restores the least-compacted fitting version (keeping unpinned sessions).
      expect(saved.length).toBeGreaterThan(1);
      expect(saved.find((s) => s.sessionId === 'sess_tab_pinned')?.entries).toHaveLength(1);

      const savedById = new Map(saved.map((s) => [s.sessionId, s]));
      const uniqueTouched = unpinned.filter((s) => {
        const next = savedById.get(s.sessionId);
        return !next || next.entries.length < s.entries.length;
      }).length;
      expect(result.compactedSessions).toBe(uniqueTouched);
      expect(result.compactedEntries).toBe(uniqueTouched);
    } finally {
      off();
    }
  });

  it('restores original sessions cache and preserves existing auxiliary key when target cannot fit alongside protected sessions', () => {
    const unpinned = Array.from({ length: 4 }, (_, idx) =>
      makeSession({
        sessionId: `sess_u_${idx}`,
        updatedAt: `2026-12-${String(10 + idx).padStart(2, '0')}T00:00:00.000Z`,
        entries: [makeEntry(`eu_${idx}`, 'user', 'U'.repeat(200))],
      }),
    );
    const pinned = makeSession({
      sessionId: 'sess_p',
      pinned: true,
      entries: [makeEntry('ep', 'user', 'P'.repeat(900))],
    });
    const active = makeSession({
      sessionId: 'sess_a',
      entries: [makeEntry('ea', 'user', 'A'.repeat(900))],
    });

    const initialSessionsRaw = JSON.stringify([...unpinned, pinned, active]);
    const auxKey = 'osmat.v2.drafts';
    const existingAuxRaw = JSON.stringify({ draft: 'existing-draft' });
    const hugeAuxValue = { draft: 'H'.repeat(3200) };
    const maxTotalBytes = 5200;
    expect(
      LS_PRODUCT_KEYS.sessions.length + initialSessionsRaw.length + auxKey.length + existingAuxRaw.length,
    ).toBeLessThan(maxTotalBytes);

    const { store } = installMockWindow({
      initial: {
        [LS_PRODUCT_KEYS.sessions]: initialSessionsRaw,
        [auxKey]: existingAuxRaw,
      },
      maxTotalBytes,
    });

    const result = writeLocalJson(auxKey, hugeAuxValue, {
      activeSessionId: 'sess_a',
      silentQuotaWarning: true,
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe('quota_exceeded');
    expect(result.compactedSessions).toBeUndefined();
    expect(store.get(auxKey)).toBe(existingAuxRaw);
    expect(store.get(LS_PRODUCT_KEYS.sessions)).toBe(initialSessionsRaw);
  });

  it('restores original sessions cache when auxiliary retry throws a non-quota error', () => {
    const unpinned = makeSession({
      sessionId: 'sess_u_err',
      entries: [makeEntry('eu_err', 'user', 'U'.repeat(600))],
    });
    const initialSessionsRaw = JSON.stringify([unpinned]);
    const auxKey = 'osmat.v2.drafts';
    const { store, dispatched } = installMockWindow({
      initial: { [LS_PRODUCT_KEYS.sessions]: initialSessionsRaw },
    });

    const securityErr = new Error('Storage access denied');
    securityErr.name = 'SecurityError';
    const origSetItem = window.localStorage.setItem;
    let auxAttempts = 0;
    vi.spyOn(window.localStorage, 'setItem').mockImplementation((k: string, v: string) => {
      if (k === auxKey) {
        auxAttempts += 1;
        if (auxAttempts === 1) throw createQuotaError('Quota exceeded');
        throw securityErr;
      }
      return origSetItem(k, v);
    });

    const warnings: Array<{ key: string; activeSessionId?: string }> = [];
    const off = onLocalStorageQuotaWarning((detail) => warnings.push(detail));

    try {
      const result = writeLocalJson(auxKey, { draft: 'hello' });
      expect(result).toEqual({
        ok: false,
        status: 'error',
        key: auxKey,
        error: securityErr,
      });
      expect(store.get(LS_PRODUCT_KEYS.sessions)).toBe(initialSessionsRaw);
      expect(warnings).toHaveLength(0);
      expect(dispatched).toHaveLength(0);
    } finally {
      off();
    }
  });

  it('preserves existing storage and emits quota warning after multi-pass compaction exhausts all evictable sessions', () => {
    const existingRaw = JSON.stringify([makeSession({ sessionId: 'sess_existing', pinned: true })]);
    const unpinned = Array.from({ length: 3 }, (_, idx) =>
      makeSession({
        sessionId: `sess_evict_${idx}`,
        updatedAt: `2026-12-${String(10 + idx).padStart(2, '0')}T00:00:00.000Z`,
        entries: [makeEntry(`e_ev_${idx}`, 'user', 'E'.repeat(500))],
      }),
    );
    const pinned = makeSession({
      sessionId: 'sess_keep_pinned',
      pinned: true,
      updatedAt: '2026-12-01T00:00:00.000Z',
      entries: [makeEntry('e_kp', 'user', 'P'.repeat(1200))],
    });
    const active = makeSession({
      sessionId: 'sess_keep_active',
      updatedAt: '2026-12-26T12:00:00.000Z',
      entries: [makeEntry('e_ka', 'user', 'A'.repeat(1200))],
    });

    const { store, dispatched } = installMockWindow({
      initial: { [LS_PRODUCT_KEYS.sessions]: existingRaw },
      maxTotalBytes: 2000,
    });
    const warnings: Array<{ key: string; activeSessionId?: string }> = [];
    const off = onLocalStorageQuotaWarning((detail) => warnings.push(detail));

    try {
      const result = writeLocalJson(LS_PRODUCT_KEYS.sessions, [...unpinned, pinned, active], {
        activeSessionId: 'sess_keep_active',
      });
      expect(result.ok).toBe(false);
      expect(result.status).toBe('quota_exceeded');
      expect(result.compactedSessions).toBe(unpinned.length);
      expect(result.compactedEntries).toBe(unpinned.length);
      expect(store.get(LS_PRODUCT_KEYS.sessions)).toBe(existingRaw);
      expect(warnings).toEqual([{ key: LS_PRODUCT_KEYS.sessions, activeSessionId: 'sess_keep_active' }]);
      expect(dispatched.some((ev) => ev.type === OSMAT_LOCAL_STORAGE_QUOTA_EVENT)).toBe(true);
    } finally {
      off();
    }
  });

  it('terminates cleanly on zero progress or when serialized payload length stops shrinking', () => {
    const pinned = makeSession({
      sessionId: 'sess_only_pinned',
      pinned: true,
      entries: [makeEntry('e_p', 'user', 'P'.repeat(600))],
    });
    const active = makeSession({
      sessionId: 'sess_only_active',
      entries: [makeEntry('e_a', 'user', 'A'.repeat(600))],
    });
    installMockWindow({ maxTotalBytes: 200 });
    const zeroProgressSpy = vi.spyOn(window.localStorage, 'setItem');
    const zeroRes = writeLocalJson(LS_PRODUCT_KEYS.sessions, [pinned, active], {
      activeSessionId: 'sess_only_active',
      silentQuotaWarning: true,
    });
    expect(zeroRes.ok).toBe(false);
    expect(zeroRes.status).toBe('quota_exceeded');
    expect(zeroProgressSpy).toHaveBeenCalledTimes(1);

    // Raw unnormalized session whose normalized + compacted JSON is longer than the original payload
    const minimalRaw = [{ sessionId: 's_min', entries: [makeEntry('e_min', 'user', 'x')] }];
    installMockWindow({ maxTotalBytes: 50 });
    const nonShrinkSpy = vi.spyOn(window.localStorage, 'setItem');
    const nonShrinkRes = writeLocalJson(LS_PRODUCT_KEYS.sessions, minimalRaw, {
      silentQuotaWarning: true,
    });
    expect(nonShrinkRes.ok).toBe(false);
    expect(nonShrinkRes.status).toBe('quota_exceeded');
    expect(nonShrinkSpy).toHaveBeenCalledTimes(1);
  });
});
