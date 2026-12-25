/**
 * Behavioral regression tests for draft persistence:
 * - LRU recency promotion in writeSessionDraft and migrateSessionDraft under MAX_STORED_DRAFTS (36)
 * - No-op skip for unchanged tail writes and unchanged mount renders
 * - Stable global listener registration in useDraftPersistence across repeated keystrokes
 * - Immediate synchronous flush on pagehide, visibilitychange (hidden), and flushPreReleaseSync()
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  refs: Array<{ current: unknown }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return { cursor: 0, refs: [], effects: [], pendingEffects: [] };
}

function flushEffects(h: HookHarness) {
  const queue = h.pendingEffects.splice(0);
  for (const item of queue) {
    const prev = h.effects[item.index];
    if (prev?.cleanup) prev.cleanup();
    const cleanup = item.create();
    h.effects[item.index] = { deps: item.deps, cleanup };
  }
}

function unmountHarness(h: HookHarness) {
  for (const eff of h.effects) {
    if (eff?.cleanup) eff.cleanup();
  }
  h.effects.length = 0;
  h.pendingEffects.length = 0;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef<T>(initial: T) {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingEffects.push({ index: idx, create, deps });
      }
    },
  };
});

import {
  flushPreReleaseSync,
  migrateSessionDraft,
  readSessionDraft,
  useDraftPersistence,
  writeSessionDraft,
} from '../src/utils/experienceContinuity';

const DRAFTS_KEY = 'osmat.v25.session-drafts';

interface TestEnv {
  store: Map<string, string>;
  setItemSpy: ReturnType<typeof vi.fn>;
  winAddSpy: ReturnType<typeof vi.fn>;
  winRemoveSpy: ReturnType<typeof vi.fn>;
  docAddSpy: ReturnType<typeof vi.fn>;
  docRemoveSpy: ReturnType<typeof vi.fn>;
  doc: {
    hidden: boolean;
    addEventListener: (type: string, fn: () => void) => void;
    removeEventListener: (type: string, fn: () => void) => void;
  };
  triggerPagehide: () => void;
  triggerVisibilityHidden: () => void;
}

function installTestBrowserEnv(): TestEnv {
  const store = new Map<string, string>();
  const winListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();

  const setItemSpy = vi.fn((key: string, value: string) => {
    store.set(key, value);
  });
  const winAddSpy = vi.fn((type: string, fn: () => void) => {
    let set = winListeners.get(type);
    if (!set) {
      set = new Set();
      winListeners.set(type, set);
    }
    set.add(fn);
  });
  const winRemoveSpy = vi.fn((type: string, fn: () => void) => {
    winListeners.get(type)?.delete(fn);
  });
  const docAddSpy = vi.fn((type: string, fn: () => void) => {
    let set = docListeners.get(type);
    if (!set) {
      set = new Set();
      docListeners.set(type, set);
    }
    set.add(fn);
  });
  const docRemoveSpy = vi.fn((type: string, fn: () => void) => {
    docListeners.get(type)?.delete(fn);
  });

  const doc = {
    hidden: false,
    addEventListener: docAddSpy,
    removeEventListener: docRemoveSpy,
  };

  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: setItemSpy,
      removeItem: (key: string) => { store.delete(key); },
      clear: () => { store.clear(); },
    },
    sessionStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: winAddSpy,
    removeEventListener: winRemoveSpy,
  };
  (globalThis as { document?: unknown }).document = doc;

  return {
    store,
    setItemSpy,
    winAddSpy,
    winRemoveSpy,
    docAddSpy,
    docRemoveSpy,
    doc,
    triggerPagehide: () => {
      for (const fn of Array.from(winListeners.get('pagehide') ?? [])) fn();
    },
    triggerVisibilityHidden: () => {
      doc.hidden = true;
      for (const fn of Array.from(docListeners.get('visibilitychange') ?? [])) fn();
    },
  };
}

describe('draft persistence LRU order and listener stability', () => {
  const origWindow = (globalThis as { window?: unknown }).window;
  const origDocument = (globalThis as { document?: unknown }).document;
  let env: TestEnv;
  let harness: HookHarness | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    env = installTestBrowserEnv();
  });

  afterEach(() => {
    if (harness) {
      unmountHarness(harness);
      harness = null;
    }
    activeHarness = null;
    vi.useRealTimers();
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = origWindow;
    if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = origDocument;
  });

  it('preserves recently edited oldest-created draft when exceeding 36 stored drafts', () => {
    writeSessionDraft('local:welcome', 'initial welcome');
    for (let i = 1; i < 36; i += 1) {
      writeSessionDraft(`local:s${i}`, `draft-${i}`);
    }

    // Edit the oldest-created draft to promote it to the LRU tail
    writeSessionDraft('local:welcome', 'edited welcome');
    // Adding a 37th draft should evict local:s1 (now least recently updated), not local:welcome
    writeSessionDraft('local:s36', 'draft-36');

    expect(readSessionDraft('local:welcome')).toBe('edited welcome');
    expect(readSessionDraft('local:s1')).toBe('');
    expect(readSessionDraft('local:s2')).toBe('draft-2');
    expect(readSessionDraft('local:s36')).toBe('draft-36');
  });

  it('places migrated draft at the LRU tail before applying the 36-draft cap', () => {
    // Seed a map where target key already existed as an empty entry at the head
    const seeded: Record<string, string> = { 'local:target': '', 'local:from': 'carry-me' };
    for (let i = 1; i <= 34; i += 1) {
      seeded[`local:s${i}`] = `draft-${i}`;
    }
    env.store.set(DRAFTS_KEY, JSON.stringify(seeded));

    expect(migrateSessionDraft('local:from', 'local:target')).toBe(true);
    // Add two more drafts so total exceeds 36 (35 + 2 = 37 -> evicts oldest)
    writeSessionDraft('local:s35', 'draft-35');
    writeSessionDraft('local:s36', 'draft-36');

    expect(readSessionDraft('local:target')).toBe('carry-me');
    expect(readSessionDraft('local:s1')).toBe('');
  });

  it('skips localStorage.setItem when rewriting unchanged text already at the LRU tail', () => {
    writeSessionDraft('local:a', 'first');
    writeSessionDraft('local:b', 'second');
    env.setItemSpy.mockClear();

    // Already at tail with identical text -> no-op
    writeSessionDraft('local:b', 'second');
    expect(env.setItemSpy).not.toHaveBeenCalled();

    // Non-tail key with identical text -> promoted to tail (writes once)
    writeSessionDraft('local:a', 'first');
    expect(env.setItemSpy).toHaveBeenCalledTimes(1);
    const keys = Object.keys(JSON.parse(env.store.get(DRAFTS_KEY) || '{}'));
    expect(keys[keys.length - 1]).toBe('local:a');
  });

  it('performs zero localStorage writes when mounting with text matching the stored draft', () => {
    writeSessionDraft('local:welcome', 'saved prompt');
    env.setItemSpy.mockClear();

    harness = createHookHarness();
    activeHarness = harness;
    const latest = { current: 'saved prompt' };
    harness.cursor = 0;
    useDraftPersistence('local:welcome', 'saved prompt', latest);
    flushEffects(harness);

    vi.advanceTimersByTime(500);
    expect(env.setItemSpy).not.toHaveBeenCalled();

    // Firing flush triggers while clean also performs zero writes
    env.triggerPagehide();
    env.triggerVisibilityHidden();
    flushPreReleaseSync();
    expect(env.setItemSpy).not.toHaveBeenCalled();
  });

  it('binds global listeners once per scopeKey across 50 sequential keystrokes', () => {
    harness = createHookHarness();
    activeHarness = harness;
    const latest = { current: '' };

    harness.cursor = 0;
    useDraftPersistence('local:typing', '', latest);
    flushEffects(harness);

    let text = '';
    for (let i = 0; i < 50; i += 1) {
      text += 'x';
      latest.current = text;
      harness.cursor = 0;
      useDraftPersistence('local:typing', text, latest);
      flushEffects(harness);
    }

    expect(env.winAddSpy).toHaveBeenCalledTimes(2);
    expect(env.winRemoveSpy).toHaveBeenCalledTimes(0);
    expect(env.docAddSpy).toHaveBeenCalledTimes(1);
    expect(env.docRemoveSpy).toHaveBeenCalledTimes(0);

    // Debounce persists once after 180ms
    expect(env.setItemSpy).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(180);
    expect(env.setItemSpy).toHaveBeenCalledTimes(1);
    expect(readSessionDraft('local:typing')).toBe(text);

    // Switching scopeKey tears down old listeners once and binds once for the new scope
    latest.current = '';
    harness.cursor = 0;
    useDraftPersistence('local:other', '', latest);
    flushEffects(harness);

    expect(env.winRemoveSpy).toHaveBeenCalledTimes(2);
    expect(env.winAddSpy).toHaveBeenCalledTimes(4);
    expect(env.docRemoveSpy).toHaveBeenCalledTimes(1);
    expect(env.docAddSpy).toHaveBeenCalledTimes(2);
  });

  it('flushes dirty latest.current synchronously and cancels pending debounce on pagehide, visibilitychange, and flushPreReleaseSync', () => {
    harness = createHookHarness();
    activeHarness = harness;
    const latest = { current: '' };

    harness.cursor = 0;
    useDraftPersistence('local:flush', '', latest);
    flushEffects(harness);

    // 1. pagehide flush
    latest.current = 'before pagehide';
    harness.cursor = 0;
    useDraftPersistence('local:flush', 'before pagehide', latest);
    flushEffects(harness);
    env.triggerPagehide();
    expect(readSessionDraft('local:flush')).toBe('before pagehide');
    expect(env.setItemSpy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(250);
    expect(env.setItemSpy).toHaveBeenCalledTimes(1);

    // 2. visibilitychange (hidden) flush
    latest.current = 'before hidden';
    harness.cursor = 0;
    useDraftPersistence('local:flush', 'before hidden', latest);
    flushEffects(harness);
    env.triggerVisibilityHidden();
    expect(readSessionDraft('local:flush')).toBe('before hidden');
    expect(env.setItemSpy).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(250);
    expect(env.setItemSpy).toHaveBeenCalledTimes(2);

    // 3. flushPreReleaseSync() flush
    latest.current = 'before tray release';
    harness.cursor = 0;
    useDraftPersistence('local:flush', 'before tray release', latest);
    flushEffects(harness);
    flushPreReleaseSync();
    expect(readSessionDraft('local:flush')).toBe('before tray release');
    expect(env.setItemSpy).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(250);
    expect(env.setItemSpy).toHaveBeenCalledTimes(3);
  });

  it('skips listener registration and writes when enabled is false', () => {
    harness = createHookHarness();
    activeHarness = harness;
    const latest = { current: 'disabled draft' };

    harness.cursor = 0;
    useDraftPersistence('local:disabled', 'disabled draft', latest, false);
    flushEffects(harness);

    expect(env.winAddSpy).not.toHaveBeenCalled();
    expect(env.docAddSpy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(env.setItemSpy).not.toHaveBeenCalled();
  });
});
