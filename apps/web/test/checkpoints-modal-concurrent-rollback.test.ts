/**
 * Deterministic Vitest regression tests for concurrent checkpoint rollbacks
 * in `CheckpointsModal` (`checkpoints-modal-concurrent-rollback.test.ts`).
 * Verifies per-checkpoint busy tracking, rapid double-click rejection via ref guard,
 * and independent settlement (resolve & reject) cleanup.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileCheckpointRecord } from '@osmat/protocol';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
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
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects = [];
  try {
    return fn();
  } finally {
    activeHarness = null;
  }
}

function flushEffects(h: HookHarness): void {
  const pending = h.pendingEffects.splice(0);
  for (const eff of pending) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects = [];
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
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
      if (!h) return actual.useMemo(factory, deps);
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
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

import { MESSAGES } from '../src/i18n/messages';

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  return {
    ...actual,
    useI18n: () => ({
      locale: 'en' as const,
      setLocale: () => {},
      t: actual.MESSAGES.en,
    }),
  };
});

import { CheckpointRollbackButton, type CheckpointRollbackButtonProps } from '../src/components/CheckpointRollbackControl';
import { CheckpointsModal } from '../src/components/CommandPaletteAndCheckpoints';
import type { OsmatProductStore } from '../src/types/product';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function collectElements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (!node || typeof node !== 'object' || !('type' in node)) return out;
  const el = node as ReactElement<{ children?: ReactNode }>;
  out.push(el);
  if (el.props?.children !== undefined) collectElements(el.props.children, out);
  return out;
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return extractText((node as ReactElement<{ children?: ReactNode }>).props?.children);
  }
  return '';
}

function findRollbackControl(tree: ReactElement, checkpointId: string): {
  props: CheckpointRollbackButtonProps;
  buttons: Array<{ disabled: boolean; label: string; onClick: () => void }>;
} {
  const sections = collectElements(tree).filter(
    (el) => el.type === 'section' && el.key === checkpointId,
  );
  expect(sections).toHaveLength(1);
  const controls = collectElements(sections[0]).filter((el) => el.type === CheckpointRollbackButton);
  expect(controls).toHaveLength(1);
  const props = controls[0].props as CheckpointRollbackButtonProps;
  const rendered = CheckpointRollbackButton(props);
  const buttons = collectElements(rendered)
    .filter((el) => el.type === 'button')
    .map((btn) => {
      const bp = btn.props as { disabled?: boolean; onClick?: () => void; children?: ReactNode };
      return {
        disabled: Boolean(bp.disabled),
        label: extractText(bp.children),
        onClick: bp.onClick ?? (() => {}),
      };
    });
  return { props, buttons };
}

function findRollbackButton(tree: ReactElement, checkpointId: string): {
  disabled: boolean;
  label: string;
  onClick: () => void;
} {
  const { buttons } = findRollbackControl(tree, checkpointId);
  expect(buttons).toHaveLength(1);
  return buttons[0]!;
}

function makeCheckpoint(checkpointId: string, filePath: string): FileCheckpointRecord {
  return {
    checkpointId,
    sessionId: 'sess-1',
    turn: 1,
    filePath,
    existedBefore: true,
    beforeContent: 'old\n',
    afterContent: 'new\n',
    diffPatch: '--- a\n+++ b\n-old\n+new',
    additions: 1,
    deletions: 1,
    createdAt: '2026-12-25T00:00:00.000Z',
    rolledBack: false,
  };
}

function createMockStore(
  checkpoints: FileCheckpointRecord[],
  rollbackCheckpoint: (checkpointId: string) => Promise<void>,
): OsmatProductStore {
  return {
    checkpointsModalOpen: true,
    setCheckpointsModalOpen: vi.fn(),
    activeSession: { sessionId: 'sess-1' },
    checkpoints,
    rollbackCheckpoint,
  } as unknown as OsmatProductStore;
}

describe('CheckpointsModal concurrent rollback busy state', () => {
  const harnesses: HookHarness[] = [];
  const t = MESSAGES.en;

  afterEach(() => {
    while (harnesses.length > 0) {
      unmountHarness(harnesses.pop()!);
    }
  });

  it('keeps both cp-A and cp-B disabled during concurrent rollbacks, blocks rapid duplicate clicks, and re-enables only the settled row', async () => {
    const deferredById = new Map<string, Deferred<void>>([
      ['cp-A', createDeferred<void>()],
      ['cp-B', createDeferred<void>()],
    ]);
    const rollbackSpy = vi.fn((id: string) => deferredById.get(id)!.promise);
    const store = createMockStore(
      [
        makeCheckpoint('cp-A', 'src/a.ts'),
        makeCheckpoint('cp-B', 'src/b.ts'),
        makeCheckpoint('cp-C', 'src/c.ts'),
      ],
      rollbackSpy,
    );

    const h = createHookHarness();
    harnesses.push(h);
    const render = () => {
      const tree = renderWithHarness(h, () => CheckpointsModal({ store }));
      flushEffects(h);
      return tree;
    };

    const initialTree = render();
    const initialA = findRollbackButton(initialTree, 'cp-A');
    const initialB = findRollbackButton(initialTree, 'cp-B');
    expect(initialA.disabled).toBe(false);
    expect(initialB.disabled).toBe(false);

    // First click enters inline confirmation without invoking rollbackCheckpoint.
    initialA.onClick();
    expect(rollbackSpy).toHaveBeenCalledTimes(0);

    const confirmATree = render();
    const confirmAButtons = findRollbackControl(confirmATree, 'cp-A').buttons;
    expect(confirmAButtons.map((b) => b.label)).toEqual(['Confirm', 'Cancel']);

    // Cancel exits confirmation cleanly without invoking rollbackCheckpoint.
    confirmAButtons[1]!.onClick();
    const canceledTree = render();
    expect(findRollbackButton(canceledTree, 'cp-A').label).toBe(t.checkpointsRollbackBtn);
    expect(rollbackSpy).toHaveBeenCalledTimes(0);

    // Re-enter confirmation for cp-A and click Confirm twice rapidly; ref guard must block duplicate.
    findRollbackButton(canceledTree, 'cp-A').onClick();
    const confirmA2 = findRollbackControl(render(), 'cp-A').buttons[0]!;
    confirmA2.onClick();
    confirmA2.onClick();
    expect(rollbackSpy).toHaveBeenCalledTimes(1);
    expect(rollbackSpy).toHaveBeenCalledWith('cp-A');

    // Start cp-B concurrently via two-step confirmation while cp-A is still in flight.
    findRollbackButton(render(), 'cp-B').onClick();
    findRollbackControl(render(), 'cp-B').buttons[0]!.onClick();
    expect(rollbackSpy).toHaveBeenCalledTimes(2);
    expect(rollbackSpy).toHaveBeenNthCalledWith(2, 'cp-B');

    const concurrentTree = render();
    const busyA = findRollbackButton(concurrentTree, 'cp-A');
    const busyB = findRollbackButton(concurrentTree, 'cp-B');
    const idleC = findRollbackButton(concurrentTree, 'cp-C');

    expect(busyA.disabled).toBe(true);
    expect(busyA.label).toBe(t.checkpointsRollingBack);
    expect(busyB.disabled).toBe(true);
    expect(busyB.label).toBe(t.checkpointsRollingBack);
    expect(idleC.disabled).toBe(false);
    expect(idleC.label).toBe(t.checkpointsRollbackBtn);

    // Invoking cp-B's confirm handler again while active must still be ignored.
    findRollbackControl(concurrentTree, 'cp-B').props.onConfirmRollback('cp-B');
    expect(rollbackSpy).toHaveBeenCalledTimes(2);

    // Resolve cp-A first: only cp-A re-enables; cp-B stays disabled until its own promise settles.
    deferredById.get('cp-A')!.resolve();
    await flushMicrotasks();

    const afterATree = render();
    const settledA = findRollbackButton(afterATree, 'cp-A');
    const stillBusyB = findRollbackButton(afterATree, 'cp-B');
    expect(settledA.disabled).toBe(false);
    expect(settledA.label).toBe(t.checkpointsRollbackBtn);
    expect(stillBusyB.disabled).toBe(true);
    expect(stillBusyB.label).toBe(t.checkpointsRollingBack);

    // Now resolve cp-B: cp-B re-enables cleanly.
    deferredById.get('cp-B')!.resolve();
    await flushMicrotasks();

    const afterBTree = render();
    const settledB = findRollbackButton(afterBTree, 'cp-B');
    expect(settledB.disabled).toBe(false);
    expect(settledB.label).toBe(t.checkpointsRollbackBtn);
  });

  it('cleans up only cp-A on rejection while keeping cp-B disabled, and allows retrying cp-A', async () => {
    const firstA = createDeferred<void>();
    const retryA = createDeferred<void>();
    const deferredB = createDeferred<void>();
    let aCalls = 0;

    const rollbackSpy = vi.fn((id: string) => {
      if (id === 'cp-A') {
        aCalls += 1;
        return aCalls === 1 ? firstA.promise : retryA.promise;
      }
      return deferredB.promise;
    });
    const store = createMockStore(
      [makeCheckpoint('cp-A', 'src/a.ts'), makeCheckpoint('cp-B', 'src/b.ts')],
      rollbackSpy,
    );

    const h = createHookHarness();
    harnesses.push(h);
    const render = () => {
      const tree = renderWithHarness(h, () => CheckpointsModal({ store }));
      flushEffects(h);
      return tree;
    };

    const initialTree = render();
    findRollbackButton(initialTree, 'cp-A').onClick();
    findRollbackControl(render(), 'cp-A').buttons[0]!.onClick();
    findRollbackButton(render(), 'cp-B').onClick();
    findRollbackControl(render(), 'cp-B').buttons[0]!.onClick();

    const bothBusyTree = render();
    expect(findRollbackButton(bothBusyTree, 'cp-A').disabled).toBe(true);
    expect(findRollbackButton(bothBusyTree, 'cp-B').disabled).toBe(true);

    // Reject cp-A first: cp-A must clean up so user can retry, while cp-B remains disabled.
    firstA.reject(new Error('network failure'));
    await flushMicrotasks();

    const afterRejectTree = render();
    const retryableA = findRollbackButton(afterRejectTree, 'cp-A');
    const pendingB = findRollbackButton(afterRejectTree, 'cp-B');
    expect(retryableA.disabled).toBe(false);
    expect(retryableA.label).toBe(t.checkpointsRollbackBtn);
    expect(pendingB.disabled).toBe(true);
    expect(pendingB.label).toBe(t.checkpointsRollingBack);

    // Retry cp-A via two-step confirmation while cp-B is still pending.
    retryableA.onClick();
    findRollbackControl(render(), 'cp-A').buttons[0]!.onClick();
    expect(rollbackSpy).toHaveBeenCalledTimes(3);

    const retryTree = render();
    expect(findRollbackButton(retryTree, 'cp-A').disabled).toBe(true);
    expect(findRollbackButton(retryTree, 'cp-B').disabled).toBe(true);

    deferredB.resolve();
    retryA.resolve();
    await flushMicrotasks();

    const finalTree = render();
    expect(findRollbackButton(finalTree, 'cp-A').disabled).toBe(false);
    expect(findRollbackButton(finalTree, 'cp-B').disabled).toBe(false);
  });
});
