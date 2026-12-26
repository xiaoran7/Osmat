/**
 * Unit tests for `ProductToastViewport` manual popover top-layer lifecycle and fallback (`product-toast-viewport.test.ts`).
 * Covers `popover="manual"`, stable `role="region"` + `aria-live="polite"`, `showPopover()`/`hidePopover()` sync,
 * re-promotion above active or newly opened `dialog[open]` modals, and graceful fallback when `showPopover` is unavailable.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OsmatProductStore, ProductToast } from '../src/types/product';

interface RenderHarness {
  refs: Array<{ current: unknown }>;
  states: Array<{ value: unknown }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<() => void>;
  refIdx: number;
  stateIdx: number;
  effectIdx: number;
}

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

async function setupToastHarness(options?: {
  locale?: 'en' | 'zh';
  hasOpenDialog?: () => boolean;
  activeModalDialog?: () => Element | null;
  mutationCallbacks?: Array<(records: MutationRecord[]) => void>;
}) {
  vi.resetModules();
  const h: RenderHarness = {
    refs: [],
    states: [],
    effects: [],
    pendingEffects: [],
    refIdx: 0,
    stateIdx: 0,
    effectIdx: 0,
  };
  const locale = options?.locale ?? 'en';
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const origObserver = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver');

  const fakeBody = { tagName: 'BODY' };
  const querySelector = vi.fn((selector: string) => {
    if (selector === 'dialog[open]' && options?.hasOpenDialog?.()) {
      return { tagName: 'DIALOG' } as unknown as Element;
    }
    return null;
  });
  const querySelectorAll = vi.fn((selector: string) => {
    if (selector === 'dialog:modal') {
      const modal = options?.activeModalDialog?.();
      return modal ? [modal] : [];
    }
    return [];
  });

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { body: fakeBody, querySelector, querySelectorAll },
  });

  const observerInstances: Array<{ observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
  if (options?.mutationCallbacks) {
    class FakeMutationObserver {
      observe = vi.fn();
      disconnect = vi.fn();
      constructor(cb: (records: MutationRecord[]) => void) {
        options.mutationCallbacks!.push(cb);
        observerInstances.push(this);
      }
    }
    Object.defineProperty(globalThis, 'MutationObserver', {
      configurable: true,
      value: FakeMutationObserver,
    });
  }

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useRef: <T,>(init: T) => {
        const idx = h.refIdx++;
        if (!h.refs[idx]) h.refs[idx] = { current: init };
        return h.refs[idx];
      },
      useState: <T,>(init: T | (() => T)) => {
        const idx = h.stateIdx++;
        if (!h.states[idx]) {
          h.states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
        }
        return [
          h.states[idx]!.value as T,
          (next: T | ((prev: T) => T)) => {
            h.states[idx]!.value = typeof next === 'function' ? (next as (p: T) => T)(h.states[idx]!.value as T) : next;
          },
        ] as const;
      },
      useEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
        const idx = h.effectIdx++;
        const prev = h.effects[idx];
        const changed = !prev || !deps || !prev.deps || !depsEqual(prev.deps, deps);
        if (changed) {
          h.pendingEffects.push(() => {
            prev?.cleanup?.();
            h.effects[idx] = { deps, cleanup: fn() };
          });
        }
      },
    };
  });

  const createPortalSpy = vi.fn((node: ReactElement, container: unknown) => ({
    __portal: true,
    node,
    container,
  }));
  vi.doMock('react-dom', () => ({ createPortal: createPortalSpy }));

  vi.doMock('../src/i18n/messages', () => ({
    useI18n: () => ({ locale }),
  }));

  const { ProductToastViewport } = await import('../src/components/ProductToastViewport');

  const render = (toasts: ProductToast[], fakeViewport?: unknown) => {
    h.refIdx = 0;
    h.stateIdx = 0;
    h.effectIdx = 0;
    h.pendingEffects = [];
    const store = {
      toasts,
      dismissToast: vi.fn(),
      pauseToast: vi.fn(),
      resumeToast: vi.fn(),
    } as unknown as OsmatProductStore;
    const portal = ProductToastViewport({ store }) as unknown as {
      node: ReactElement<Record<string, unknown>>;
      container: unknown;
    };
    if (fakeViewport !== undefined && h.refs[0]) {
      h.refs[0].current = fakeViewport;
    }
    for (const run of h.pendingEffects) run();
    h.pendingEffects = [];
    return { portal, store };
  };

  const cleanup = () => {
    for (const eff of h.effects) eff?.cleanup?.();
    vi.doUnmock('react');
    vi.doUnmock('react-dom');
    vi.doUnmock('../src/i18n/messages');
    if (origDoc) Object.defineProperty(globalThis, 'document', origDoc);
    else delete (globalThis as Record<string, unknown>).document;
    if (origObserver) Object.defineProperty(globalThis, 'MutationObserver', origObserver);
    else delete (globalThis as Record<string, unknown>).MutationObserver;
  };

  return { render, cleanup, fakeBody, querySelector, observerInstances };
}

function makeFakePopoverViewport() {
  let open = false;
  const order: string[] = [];
  const el = {
    matches: vi.fn((selector: string) => selector === ':popover-open' && open),
    showPopover: vi.fn(() => {
      open = true;
      order.push('show');
    }),
    hidePopover: vi.fn(() => {
      open = false;
      order.push('hide');
    }),
    get isOpen() {
      return open;
    },
    order,
  };
  return el;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ProductToastViewport manual popover lifecycle', () => {
  it('mounts stably in document.body with popover="manual", role="region", aria-live="polite", and syncs showPopover/hidePopover', async () => {
    let dialogOpen = false;
    const mutationCallbacks: Array<(records: MutationRecord[]) => void> = [];
    const harness = await setupToastHarness({
      locale: 'zh',
      hasOpenDialog: () => dialogOpen,
      mutationCallbacks,
    });
    try {
      const viewport = makeFakePopoverViewport();

      // Empty state: stably mounted, popover stays closed
      const initial = harness.render([], viewport);
      expect(initial.portal.container).toBe(harness.fakeBody);
      expect(initial.portal.node.props.popover).toBe('manual');
      expect(initial.portal.node.props.role).toBe('region');
      expect(initial.portal.node.props['aria-label']).toBe('消息与提醒');
      expect(initial.portal.node.props['aria-live']).toBe('polite');
      expect(initial.portal.node.props.style).toEqual({ zIndex: 2200 });
      expect(viewport.showPopover).not.toHaveBeenCalled();
      expect(viewport.hidePopover).not.toHaveBeenCalled();

      // Toast arrives: opens manual popover
      harness.render([{ id: 't1', message: '已回滚检查点' }], viewport);
      expect(viewport.showPopover).toHaveBeenCalledTimes(1);
      expect(viewport.hidePopover).not.toHaveBeenCalled();
      expect(viewport.isOpen).toBe(true);

      // Second toast arrives with no dialog open: stays open without redundant hide/show churn
      harness.render(
        [
          { id: 't1', message: '已回滚检查点' },
          { id: 't2', message: '完成' },
        ],
        viewport,
      );
      expect(viewport.showPopover).toHaveBeenCalledTimes(1);
      expect(viewport.hidePopover).not.toHaveBeenCalled();

      // All toasts cleared: hides manual popover
      harness.render([], viewport);
      expect(viewport.hidePopover).toHaveBeenCalledTimes(1);
      expect(viewport.isOpen).toBe(false);
    } finally {
      harness.cleanup();
    }
  });

  it('re-promotes open toast popover above active and newly opened dialog[open] modals', async () => {
    let dialogOpen = false;
    const mutationCallbacks: Array<(records: MutationRecord[]) => void> = [];
    const harness = await setupToastHarness({
      locale: 'en',
      hasOpenDialog: () => dialogOpen,
      mutationCallbacks,
    });
    try {
      const viewport = makeFakePopoverViewport();

      // 1. Toast opens first
      const first = harness.render([{ id: 't1', message: 'Checkpoint saved' }], viewport);
      expect(first.portal.node.props['aria-label']).toBe('Notifications');
      expect(viewport.order).toEqual(['show']);
      expect(mutationCallbacks.length).toBe(1);

      // 2. A <dialog> opens while toast is already visible -> MutationObserver re-promotes toast above dialog
      dialogOpen = true;
      const fakeDialogNode = { tagName: 'DIALOG', hasAttribute: (name: string) => name === 'open' };
      mutationCallbacks[0]!([
        {
          type: 'attributes',
          target: fakeDialogNode as unknown as Node,
          addedNodes: [] as unknown as NodeList,
        } as MutationRecord,
      ]);
      expect(viewport.order).toEqual(['show', 'hide', 'show']);
      expect(viewport.isOpen).toBe(true);

      // 3. Another toast arrives while dialog[open] is active -> re-promotes again
      harness.render(
        [
          { id: 't1', message: 'Checkpoint saved' },
          { id: 't2', message: 'Rolled back' },
        ],
        viewport,
      );
      expect(viewport.order).toEqual(['show', 'hide', 'show', 'hide', 'show']);
      expect(viewport.isOpen).toBe(true);

      // 4. Clearing toasts hides popover and disconnects observer
      harness.render([], viewport);
      expect(viewport.isOpen).toBe(false);
      expect(harness.observerInstances.every((obs) => obs.disconnect.mock.calls.length >= 1)).toBe(true);
    } finally {
      harness.cleanup();
    }
  });

  it('portals active toasts into the topmost open dialog:modal to stay clickable, then returns to document.body when empty', async () => {
    const modalEl = { tagName: 'DIALOG', isConnected: true } as unknown as Element;
    let currentModal: Element | null = modalEl;
    const harness = await setupToastHarness({
      locale: 'en',
      hasOpenDialog: () => currentModal !== null,
      activeModalDialog: () => currentModal,
    });
    try {
      const viewport = makeFakePopoverViewport();
      // Empty: stays mounted in document.body even while modal is open
      const empty = harness.render([], viewport);
      expect(empty.portal.container).toBe(harness.fakeBody);

      // Toast arrives while modal is open: portals into active dialog:modal and opens manual popover
      const active = harness.render([{ id: 't1', message: 'Rolled back checkpoint' }], viewport);
      expect(active.portal.container).toBe(modalEl);
      expect(viewport.showPopover).toHaveBeenCalledTimes(1);

      // Toast dismissed: returns to document.body and hides popover
      const cleared = harness.render([], viewport);
      expect(cleared.portal.container).toBe(harness.fakeBody);
      expect(viewport.hidePopover).toHaveBeenCalledTimes(1);

      currentModal = null;
    } finally {
      harness.cleanup();
    }
  });

  it('falls back cleanly to fixed z-index: 2200 positioning when showPopover is unavailable', async () => {
    const harness = await setupToastHarness({ locale: 'en' });
    try {
      const legacyElement = { tagName: 'DIV' };
      const rendered = harness.render([{ id: 't1', message: 'Fallback toast' }], legacyElement);
      expect(rendered.portal.node.props.popover).toBe('manual');
      expect(rendered.portal.node.props.style).toEqual({ zIndex: 2200 });
      expect(rendered.portal.node.props.role).toBe('region');
      expect(rendered.portal.node.props['aria-live']).toBe('polite');
    } finally {
      harness.cleanup();
    }
  });
});
