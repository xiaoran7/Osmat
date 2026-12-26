import { expect, it, vi } from 'vitest';
import {
  flushPendingScrollPersistence, readScrollPosition, readHistoryStart,
  readMessageAnchor, resetScrollMapCacheForTest,
} from '../src/utils/experienceContinuity';

it('preserves session-only scroll fallback on clean flush before hydration', () => {
  const scope = 'chat:demo';
  const key = 'osmat.v25.scroll-positions';
  const persisted = JSON.stringify({ [scope]: { top: 127, historyStart: 4, anchor: { id: 'msg', offset: 12 } } });
  const session = new Map([[key, persisted]]);
  vi.stubGlobal('window', {
    localStorage: { getItem: () => null, setItem: vi.fn() },
    sessionStorage: {
      getItem: (k: string) => session.get(k) ?? null,
      setItem: (k: string, v: string) => { session.set(k, v); },
    },
  });
  resetScrollMapCacheForTest();
  try {
    flushPendingScrollPersistence();
    expect(session.get(key)).toBe(persisted);
    expect(readScrollPosition(scope)).toBe(127);
    expect(readHistoryStart(scope)).toBe(4);
    expect(readMessageAnchor(scope)).toEqual({ id: 'msg', offset: 12 });
  } finally {
    resetScrollMapCacheForTest();
    vi.unstubAllGlobals();
  }
});
