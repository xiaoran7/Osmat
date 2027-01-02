/**
 * Focused regression tests for rapid assistant persona switching & rollback
 * in `useComposerPersonaControl` (`ComposerPersonaPicker.tsx`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssistantPersona, PersistentChatSession } from '@osmat/protocol';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
}

let activeHarness: HookHarness | null = null;

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [] };
}

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function runWithHarness<T>(h: HookHarness, render: () => T): T {
  const prev = activeHarness;
  activeHarness = h;
  h.cursor = 0;
  try {
    return render();
  } finally {
    activeHarness = prev;
  }
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = h.states[idx] as T;
        h.states[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect() {
      // No-op for hook state rollback tests.
    },
  };
});

vi.mock('../src/state/productApiClient', async () => {
  const actual = await vi.importActual<typeof import('../src/state/productApiClient')>('../src/state/productApiClient');
  return { ...actual, updateProductSession: vi.fn(async () => null) };
});

import { updateProductSession } from '../src/state/productApiClient';
import { useComposerPersonaControl } from '../src/components/ComposerPersonaPicker';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productSseClient';
import type { OsmatProductStore } from '../src/types/product';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

const PERSONAS: AssistantPersona[] = [
  {
    id: 'persona_a',
    name: 'Persona A',
    description: 'Role A',
    systemInstruction: 'Instruction A',
    order: 0,
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
  },
  {
    id: 'persona_b',
    name: 'Persona B',
    description: 'Role B',
    systemInstruction: 'Instruction B',
    order: 1,
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
  },
  {
    id: 'persona_c',
    name: 'Persona C',
    description: 'Role C',
    systemInstruction: 'Instruction C',
    order: 2,
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
  },
  {
    id: 'persona_d',
    name: 'Persona D',
    description: 'Role D',
    systemInstruction: 'Instruction D',
    order: 3,
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
  },
];

function makeSession(
  sessionId: string,
  assistantId?: string,
  assistantInstruction?: string,
): PersistentChatSession {
  return {
    sessionId,
    title: `Session ${sessionId}`,
    modelId: 'gpt-4o',
    workspacePath: '/repo',
    entries: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    assistantId,
    assistantInstruction,
  };
}

function createStatefulController(initialSessions: PersistentChatSession[], isEn = false) {
  const sessionMap = new Map<string, PersistentChatSession>(
    initialSessions.map((s) => [s.sessionId, { ...s }]),
  );
  let activeSessionId = initialSessions[0]!.sessionId;
  const pushToast = vi.fn();
  const harness = createHarness();

  const applySessionPatch = vi.fn(
    (
      id: string,
      updated: PersistentChatSession,
      fields?: Partial<Omit<PersistentChatSession, 'sessionId' | 'entries'>>,
    ) => {
      const current = sessionMap.get(id) ?? updated;
      const next: PersistentChatSession = fields
        ? { ...current, ...fields }
        : { ...current, ...updated };
      sessionMap.set(id, next);
    },
  );

  const buildStore = (): OsmatProductStore => ({
    settings: { ...DEFAULT_PRODUCT_SETTINGS, assistantPersonas: PERSONAS },
    activeSession: sessionMap.get(activeSessionId) ?? null,
    selectedAssistantId: '',
    setSelectedAssistantId: vi.fn(),
    setActivePage: vi.fn(),
    applySessionPatch,
    pushToast,
  } as unknown as OsmatProductStore);

  const render = () => runWithHarness(harness, () => useComposerPersonaControl({ store: buildStore(), isEn }))!;

  return {
    select(nextId: string | null) {
      const cfg = render();
      cfg.onSelect(nextId);
      return render();
    },
    switchSession(sid: string) {
      activeSessionId = sid;
      return render();
    },
    getSession(sid: string) {
      return sessionMap.get(sid)!;
    },
    pushToast,
    applySessionPatch,
    render,
  };
}

describe('useComposerPersonaControl rapid switch rollback baseline', () => {
  afterEach(() => {
    vi.mocked(updateProductSession).mockReset();
    vi.mocked(updateProductSession).mockResolvedValue(null);
  });

  it('rolls back to server-confirmed A when A -> B -> C both reject (1 then 2 and 2 then 1)', async () => {
    for (const order of ['first-then-second', 'second-then-first'] as const) {
      const d1 = createDeferred<PersistentChatSession | null>();
      const d2 = createDeferred<PersistentChatSession | null>();
      vi.mocked(updateProductSession)
        .mockImplementationOnce(() => d1.promise)
        .mockImplementationOnce(() => d2.promise);

      const ctrl = createStatefulController([
        makeSession('sid_reject', 'persona_a', 'Instruction A'),
      ]);

      ctrl.select('persona_b');
      expect(ctrl.getSession('sid_reject').assistantId).toBe('persona_b');

      ctrl.select('persona_c');
      expect(ctrl.getSession('sid_reject').assistantId).toBe('persona_c');

      if (order === 'first-then-second') {
        d1.reject(new Error('network 500 #1'));
        await flushMicrotasks();
        expect(ctrl.getSession('sid_reject').assistantId).toBe('persona_c');
        expect(ctrl.pushToast).not.toHaveBeenCalled();

        d2.reject(new Error('network 500 #2'));
        await flushMicrotasks();
      } else {
        d2.reject(new Error('network 500 #2'));
        await flushMicrotasks();
        expect(ctrl.getSession('sid_reject').assistantId).toBe('persona_a');
        expect(ctrl.getSession('sid_reject').assistantInstruction).toBe('Instruction A');
        expect(ctrl.pushToast).toHaveBeenCalledTimes(1);

        d1.reject(new Error('network 500 #1'));
        await flushMicrotasks();
      }

      expect(ctrl.getSession('sid_reject').assistantId).toBe('persona_a');
      expect(ctrl.getSession('sid_reject').assistantInstruction).toBe('Instruction A');
      expect(ctrl.pushToast).toHaveBeenCalledTimes(1);
    }
  });

  it('rolls back to server-confirmed A when A -> B -> C both return null (1 then 2 and 2 then 1)', async () => {
    for (const order of ['first-then-second', 'second-then-first'] as const) {
      const d1 = createDeferred<PersistentChatSession | null>();
      const d2 = createDeferred<PersistentChatSession | null>();
      vi.mocked(updateProductSession)
        .mockImplementationOnce(() => d1.promise)
        .mockImplementationOnce(() => d2.promise);

      const ctrl = createStatefulController([
        makeSession('sid_null', 'persona_a', 'Instruction A'),
      ]);

      ctrl.select('persona_b');
      ctrl.select('persona_c');

      if (order === 'first-then-second') {
        d1.resolve(null);
        await flushMicrotasks();
        expect(ctrl.getSession('sid_null').assistantId).toBe('persona_c');
        expect(ctrl.pushToast).not.toHaveBeenCalled();

        d2.resolve(null);
        await flushMicrotasks();
      } else {
        d2.resolve(null);
        await flushMicrotasks();
        expect(ctrl.getSession('sid_null').assistantId).toBe('persona_a');
        expect(ctrl.pushToast).toHaveBeenCalledTimes(1);

        d1.resolve(null);
        await flushMicrotasks();
      }

      expect(ctrl.getSession('sid_null').assistantId).toBe('persona_a');
      expect(ctrl.getSession('sid_null').assistantInstruction).toBe('Instruction A');
      expect(ctrl.pushToast).toHaveBeenCalledTimes(1);
    }
  });

  it('rolls back to server-confirmed B when A -> B succeeds and B -> C fails', async () => {
    const d1 = createDeferred<PersistentChatSession | null>();
    const d2 = createDeferred<PersistentChatSession | null>();
    vi.mocked(updateProductSession)
      .mockImplementationOnce(() => d1.promise)
      .mockImplementationOnce(() => d2.promise);

    const ctrl = createStatefulController([
      makeSession('sid_partial', 'persona_a', 'Instruction A'),
    ]);

    ctrl.select('persona_b');
    ctrl.select('persona_c');
    expect(ctrl.getSession('sid_partial').assistantId).toBe('persona_c');

    // Intermediate request succeeds: advances baseline to B without overwriting optimistic C
    d1.resolve(makeSession('sid_partial', 'persona_b', 'Instruction B'));
    await flushMicrotasks();
    expect(ctrl.getSession('sid_partial').assistantId).toBe('persona_c');
    expect(ctrl.pushToast).not.toHaveBeenCalled();

    // Latest request fails: rolls back to server-confirmed B
    d2.reject(new Error('server error'));
    await flushMicrotasks();
    expect(ctrl.getSession('sid_partial').assistantId).toBe('persona_b');
    expect(ctrl.getSession('sid_partial').assistantInstruction).toBe('Instruction B');
    expect(ctrl.pushToast).toHaveBeenCalledTimes(1);
  });

  it('keeps baseline monotonic on out-of-order intermediate successes (A -> B -> C -> D)', async () => {
    const d1 = createDeferred<PersistentChatSession | null>();
    const d2 = createDeferred<PersistentChatSession | null>();
    const d3 = createDeferred<PersistentChatSession | null>();
    vi.mocked(updateProductSession)
      .mockImplementationOnce(() => d1.promise)
      .mockImplementationOnce(() => d2.promise)
      .mockImplementationOnce(() => d3.promise);

    const ctrl = createStatefulController([
      makeSession('sid_mono', 'persona_a', 'Instruction A'),
    ]);

    ctrl.select('persona_b'); // seq 1
    ctrl.select('persona_c'); // seq 2
    ctrl.select('persona_d'); // seq 3
    expect(ctrl.getSession('sid_mono').assistantId).toBe('persona_d');

    // Request 2 (C) succeeds first -> baseline advances to seq 2 (C)
    d2.resolve(makeSession('sid_mono', 'persona_c', 'Instruction C'));
    await flushMicrotasks();
    expect(ctrl.getSession('sid_mono').assistantId).toBe('persona_d');

    // Request 1 (B) arrives late out-of-order -> must NOT downgrade baseline from C to B
    d1.resolve(makeSession('sid_mono', 'persona_b', 'Instruction B'));
    await flushMicrotasks();
    expect(ctrl.getSession('sid_mono').assistantId).toBe('persona_d');

    // Request 3 (D) fails -> rolls back to C
    d3.resolve(null);
    await flushMicrotasks();
    expect(ctrl.getSession('sid_mono').assistantId).toBe('persona_c');
    expect(ctrl.getSession('sid_mono').assistantInstruction).toBe('Instruction C');
    expect(ctrl.pushToast).toHaveBeenCalledTimes(1);
  });

  it('rolls back single A -> B and A -> null failures cleanly and clears baseline for subsequent switches', async () => {
    // 1. Single A -> B fails -> rolls back to A
    vi.mocked(updateProductSession).mockRejectedValueOnce(new Error('offline'));
    const ctrl = createStatefulController([
      makeSession('sid_single', 'persona_a', 'Instruction A'),
    ]);
    ctrl.select('persona_b');
    expect(ctrl.getSession('sid_single').assistantId).toBe('persona_b');
    await flushMicrotasks();
    expect(ctrl.getSession('sid_single').assistantId).toBe('persona_a');
    expect(ctrl.getSession('sid_single').assistantInstruction).toBe('Instruction A');
    expect(ctrl.pushToast).toHaveBeenCalledTimes(1);

    // 2. Switching to default null persona fails -> rolls back to A
    vi.mocked(updateProductSession).mockResolvedValueOnce(null);
    ctrl.select(null);
    expect(ctrl.getSession('sid_single').assistantId).toBeUndefined();
    await flushMicrotasks();
    expect(ctrl.getSession('sid_single').assistantId).toBe('persona_a');
    expect(ctrl.getSession('sid_single').assistantInstruction).toBe('Instruction A');
    expect(ctrl.pushToast).toHaveBeenCalledTimes(2);

    // 3. Subsequent A -> C succeeds, then C -> D fails -> baseline was cleared, so rolls back to C (not A)
    vi.mocked(updateProductSession)
      .mockResolvedValueOnce(makeSession('sid_single', 'persona_c', 'Instruction C'))
      .mockRejectedValueOnce(new Error('failed D'));
    ctrl.select('persona_c');
    await flushMicrotasks();
    expect(ctrl.getSession('sid_single').assistantId).toBe('persona_c');

    ctrl.select('persona_d');
    await flushMicrotasks();
    expect(ctrl.getSession('sid_single').assistantId).toBe('persona_c');
    expect(ctrl.getSession('sid_single').assistantInstruction).toBe('Instruction C');
    expect(ctrl.pushToast).toHaveBeenCalledTimes(3);
  });

  it('isolates concurrent rapid switches across two sessions (sid1 and sid2)', async () => {
    const s1r1 = createDeferred<PersistentChatSession | null>();
    const s1r2 = createDeferred<PersistentChatSession | null>();
    const s2r1 = createDeferred<PersistentChatSession | null>();
    const s2r2 = createDeferred<PersistentChatSession | null>();
    vi.mocked(updateProductSession)
      .mockImplementationOnce(() => s1r1.promise)
      .mockImplementationOnce(() => s1r2.promise)
      .mockImplementationOnce(() => s2r1.promise)
      .mockImplementationOnce(() => s2r2.promise);

    const ctrl = createStatefulController([
      makeSession('sid1', 'persona_a', 'Instruction A'),
      makeSession('sid2', 'persona_c', 'Instruction C'),
    ]);

    // Rapidly switch sid1: A -> B -> D
    ctrl.select('persona_b');
    ctrl.select('persona_d');
    expect(ctrl.getSession('sid1').assistantId).toBe('persona_d');

    // Switch to sid2 and rapidly switch: C -> A -> B
    ctrl.switchSession('sid2');
    ctrl.select('persona_a');
    ctrl.select('persona_b');
    expect(ctrl.getSession('sid2').assistantId).toBe('persona_b');

    // sid1: both fail -> rolls back to sid1's baseline A
    s1r1.reject(new Error('s1 fail 1'));
    s1r2.reject(new Error('s1 fail 2'));
    await flushMicrotasks();
    expect(ctrl.getSession('sid1').assistantId).toBe('persona_a');
    expect(ctrl.getSession('sid1').assistantInstruction).toBe('Instruction A');
    expect(ctrl.getSession('sid2').assistantId).toBe('persona_b');

    // sid2: first succeeds (A), second fails -> rolls back to sid2's confirmed A
    s2r1.resolve(makeSession('sid2', 'persona_a', 'Instruction A'));
    await flushMicrotasks();
    expect(ctrl.getSession('sid2').assistantId).toBe('persona_b');

    s2r2.resolve(null);
    await flushMicrotasks();
    expect(ctrl.getSession('sid2').assistantId).toBe('persona_a');
    expect(ctrl.getSession('sid2').assistantInstruction).toBe('Instruction A');
    expect(ctrl.getSession('sid1').assistantId).toBe('persona_a');
    expect(ctrl.pushToast).toHaveBeenCalledTimes(2);
  });
});
