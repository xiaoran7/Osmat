/**
 * Unit tests for shared native `<dialog>` lifecycle hook (`useNativeModalDialog`).
 * Covers showModal/close sync, headless test DOM fallback, Android overlay back-stack
 * registration/cleanup, stable onClose + returnValue reset, typeof HTMLDialogElement guard,
 * and guarded pointerdown + click backdrop light-dismiss.
 * Author: Tanner
 */
import type { RefObject } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  refs: Array<{ current: unknown }>;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  refIdx: number;
  effIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effIdx++;
      const prev = h.effects[idx];
      if (prev && deps && prev.deps && depsEqual(prev.deps, deps)) return;
      prev?.cleanup?.();
      const cleanup = fn();
      h.effects[idx] = { fn, deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    },
  };
});

import { consumeTopOverlayBack, hasActiveOverlayBack } from '../src/utils/overlayBackStack';
import { useNativeModalDialog, type UseNativeModalDialogOptions } from '../src/utils/useNativeModalDialog';

function createHarness(): HookHarness {
  return { refs: [], effects: [], refIdx: 0, effIdx: 0 };
}

function renderHook(
  h: HookHarness,
  dialogRef: RefObject<HTMLDialogElement | null>,
  open: boolean,
  onClose: () => void,
  options?: UseNativeModalDialogOptions,
): void {
  harnessBox.current = h;
  h.refIdx = 0;
  h.effIdx = 0;
  useNativeModalDialog(dialogRef, open, onClose, options);
  harnessBox.current = null;
}

function unmountHook(h: HookHarness): void {
  for (const eff of h.effects) {
    eff.cleanup?.();
    eff.cleanup = undefined;
  }
}

interface FakeDialog {
  open: boolean;
  returnValue: string;
  attrs: Record<string, string>;
  listeners: Map<string, Set<(event: unknown) => void>>;
  showModal?: ReturnType<typeof vi.fn>;
  close?: ReturnType<typeof vi.fn>;
  setAttribute: ReturnType<typeof vi.fn>;
  removeAttribute: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
  dispatch: (type: string, event?: unknown) => void;
}

function createFakeDialog(opts?: {
  omitShowModal?: boolean;
  omitClose?: boolean;
  throwShowModal?: boolean;
}): FakeDialog {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const attrs: Record<string, string> = {};
  const dialog: FakeDialog = {
    open: false,
    returnValue: '',
    attrs,
    listeners,
    setAttribute: vi.fn((name: string, value: string) => {
      attrs[name] = value;
      if (name === 'open') dialog.open = true;
    }),
    removeAttribute: vi.fn((name: string) => {
      delete attrs[name];
      if (name === 'open') dialog.open = false;
    }),
    addEventListener: vi.fn((type: string, handler: (event: unknown) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(handler);
    }),
    removeEventListener: vi.fn((type: string, handler: (event: unknown) => void) => {
      listeners.get(type)?.delete(handler);
    }),
    getBoundingClientRect: () => ({ left: 100, top: 100, width: 200, height: 150 }),
    dispatch(type: string, event: unknown = {}) {
      for (const handler of [...(listeners.get(type) ?? [])]) {
        handler(event);
      }
    },
  };

  if (!opts?.omitShowModal) {
    dialog.showModal = vi.fn(() => {
      if (opts?.throwShowModal) throw new Error('showModal not implemented');
      dialog.open = true;
    });
  }
  if (!opts?.omitClose) {
    dialog.close = vi.fn((val?: string) => {
      if (val !== undefined) dialog.returnValue = val;
      if (!dialog.open) return;
      dialog.open = false;
      dialog.dispatch('close', { target: dialog });
    });
  }

  return dialog;
}

const originalHTMLDialogElement = Object.getOwnPropertyDescriptor(globalThis, 'HTMLDialogElement');

afterEach(() => {
  harnessBox.current = null;
  if (originalHTMLDialogElement) {
    Object.defineProperty(globalThis, 'HTMLDialogElement', originalHTMLDialogElement);
  } else {
    delete (globalThis as Record<string, unknown>).HTMLDialogElement;
  }
  while (hasActiveOverlayBack()) {
    consumeTopOverlayBack();
  }
});

describe('useNativeModalDialog', () => {
  it('synchronizes open state with showModal() and close()', () => {
    const h = createHarness();
    const dialog = createFakeDialog();
    const ref = { current: dialog as unknown as HTMLDialogElement };
    const onClose = vi.fn();

    renderHook(h, ref, false, onClose);
    expect(dialog.showModal).not.toHaveBeenCalled();
    expect(dialog.close).not.toHaveBeenCalled();

    renderHook(h, ref, true, onClose);
    expect(dialog.showModal).toHaveBeenCalledTimes(1);
    expect(dialog.open).toBe(true);

    // Re-rendering while already open does not call showModal again
    renderHook(h, ref, true, onClose);
    expect(dialog.showModal).toHaveBeenCalledTimes(1);

    renderHook(h, ref, false, onClose);
    expect(dialog.close).toHaveBeenCalledTimes(1);
    expect(dialog.open).toBe(false);

    unmountHook(h);
  });

  it('falls back to open attribute when showModal/close are missing or showModal throws', () => {
    const hMissing = createHarness();
    const missingDialog = createFakeDialog({ omitShowModal: true, omitClose: true });
    const missingRef = { current: missingDialog as unknown as HTMLDialogElement };
    const onClose = vi.fn();

    renderHook(hMissing, missingRef, true, onClose);
    expect(missingDialog.setAttribute).toHaveBeenCalledWith('open', '');
    expect(missingDialog.open).toBe(true);

    renderHook(hMissing, missingRef, false, onClose);
    expect(missingDialog.removeAttribute).toHaveBeenCalledWith('open');
    expect(missingDialog.open).toBe(false);
    unmountHook(hMissing);

    const hThrow = createHarness();
    const throwDialog = createFakeDialog({ throwShowModal: true });
    const throwRef = { current: throwDialog as unknown as HTMLDialogElement };

    expect(() => renderHook(hThrow, throwRef, true, onClose)).not.toThrow();
    expect(throwDialog.showModal).toHaveBeenCalledTimes(1);
    expect(throwDialog.setAttribute).toHaveBeenCalledWith('open', '');
    expect(throwDialog.open).toBe(true);
    unmountHook(hThrow);
  });

  it('registers and cleans up registerOverlayBackHandler when open toggles', () => {
    const h = createHarness();
    const dialog = createFakeDialog();
    const ref = { current: dialog as unknown as HTMLDialogElement };
    const onClose = vi.fn();

    renderHook(h, ref, false, onClose);
    expect(hasActiveOverlayBack()).toBe(false);

    renderHook(h, ref, true, onClose);
    expect(hasActiveOverlayBack()).toBe(true);

    expect(consumeTopOverlayBack()).toBe(true);
    expect(dialog.close).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Closing removes handler from back stack
    renderHook(h, ref, false, onClose);
    expect(hasActiveOverlayBack()).toBe(false);

    // Re-opening and unmounting cleans up handler
    renderHook(h, ref, true, onClose);
    expect(hasActiveOverlayBack()).toBe(true);
    unmountHook(h);
    expect(hasActiveOverlayBack()).toBe(false);
  });

  it('invokes latest onClose via stable ref and optionally resets dialog.returnValue', () => {
    const h = createHarness();
    const dialog = createFakeDialog();
    const ref = { current: dialog as unknown as HTMLDialogElement };
    const firstClose = vi.fn();
    const secondClose = vi.fn();

    renderHook(h, ref, true, firstClose, { resetReturnValue: true });
    expect(dialog.addEventListener).toHaveBeenCalledWith('close', expect.any(Function));
    const initialListenerCount = dialog.addEventListener.mock.calls.length;

    // Update onClose callback without re-registering listeners
    renderHook(h, ref, true, secondClose, { resetReturnValue: true });
    expect(dialog.addEventListener).toHaveBeenCalledTimes(initialListenerCount);

    dialog.returnValue = 'confirm';
    dialog.dispatch('close', { target: dialog });
    expect(dialog.returnValue).toBe('');
    expect(firstClose).not.toHaveBeenCalled();
    expect(secondClose).toHaveBeenCalledTimes(1);

    unmountHook(h);
    expect(dialog.listeners.get('close')?.size ?? 0).toBe(0);
  });

  it('guards HTMLDialogElement with typeof and skips pointer listeners when closedBy is supported', () => {
    // 1. HTMLDialogElement undefined (SSR / Node)
    delete (globalThis as Record<string, unknown>).HTMLDialogElement;
    const hNode = createHarness();
    const nodeDialog = createFakeDialog();
    const nodeRef = { current: nodeDialog as unknown as HTMLDialogElement };

    expect(() => renderHook(hNode, nodeRef, true, vi.fn())).not.toThrow();
    expect(nodeDialog.listeners.get('close')?.size).toBe(1);
    expect(nodeDialog.listeners.get('pointerdown')?.size ?? 0).toBe(0);
    expect(nodeDialog.listeners.get('click')?.size ?? 0).toBe(0);
    unmountHook(hNode);

    // 2. HTMLDialogElement.prototype has 'closedBy' (modern Chromium)
    class ModernDialog {}
    Object.defineProperty(ModernDialog.prototype, 'closedBy', { value: 'any', configurable: true });
    Object.defineProperty(globalThis, 'HTMLDialogElement', { value: ModernDialog, configurable: true });

    const hModern = createHarness();
    const modernDialog = createFakeDialog();
    const modernRef = { current: modernDialog as unknown as HTMLDialogElement };

    renderHook(hModern, modernRef, true, vi.fn());
    expect(modernDialog.listeners.get('close')?.size).toBe(1);
    expect(modernDialog.listeners.get('pointerdown')?.size ?? 0).toBe(0);
    expect(modernDialog.listeners.get('click')?.size ?? 0).toBe(0);
    unmountHook(hModern);
  });

  it('handles pointerdown + click backdrop dismissal when closedBy is unsupported', () => {
    class LegacyDialog {}
    Object.defineProperty(globalThis, 'HTMLDialogElement', { value: LegacyDialog, configurable: true });

    const h = createHarness();
    const dialog = createFakeDialog();
    const ref = { current: dialog as unknown as HTMLDialogElement };
    const onClose = vi.fn();

    renderHook(h, ref, true, onClose);
    expect(dialog.listeners.get('pointerdown')?.size).toBe(1);
    expect(dialog.listeners.get('click')?.size).toBe(1);

    // 1. Drag from inside dialog (150, 150) to backdrop (20, 20) must NOT close
    dialog.dispatch('pointerdown', { target: dialog, clientX: 150, clientY: 150 });
    dialog.dispatch('click', { target: dialog, clientX: 20, clientY: 20 });
    expect(dialog.close).not.toHaveBeenCalled();

    // 2. Outside pointerdown on child element (target !== dialog) must NOT close
    const childEl = {};
    dialog.dispatch('pointerdown', { target: childEl, clientX: 20, clientY: 20 });
    dialog.dispatch('click', { target: dialog, clientX: 20, clientY: 20 });
    expect(dialog.close).not.toHaveBeenCalled();

    // 3. Outside pointerdown followed by inside click resets outside flag
    dialog.dispatch('pointerdown', { target: dialog, clientX: 20, clientY: 20 });
    dialog.dispatch('click', { target: dialog, clientX: 150, clientY: 150 });
    expect(dialog.close).not.toHaveBeenCalled();
    // Subsequent outside click without a fresh outside pointerdown must NOT close
    dialog.dispatch('click', { target: dialog, clientX: 20, clientY: 20 });
    expect(dialog.close).not.toHaveBeenCalled();

    // 4. Genuine outside pointerdown + outside click on dialog closes dialog
    dialog.dispatch('pointerdown', { target: dialog, clientX: 20, clientY: 20 });
    dialog.dispatch('click', { target: dialog, clientX: 25, clientY: 25 });
    expect(dialog.close).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    unmountHook(h);
    expect(dialog.listeners.get('pointerdown')?.size ?? 0).toBe(0);
    expect(dialog.listeners.get('click')?.size ?? 0).toBe(0);
  });

  it('attaches listeners when dialog mounts conditionally on open=true', () => {
    class LegacyDialog {}
    Object.defineProperty(globalThis, 'HTMLDialogElement', { value: LegacyDialog, configurable: true });

    const h = createHarness();
    const ref: { current: HTMLDialogElement | null } = { current: null };
    const onClose = vi.fn();

    // Initial render: closed & unmounted (like LocalIntegrationPromptDialog)
    renderHook(h, ref, false, onClose, { resetReturnValue: true });
    expect(hasActiveOverlayBack()).toBe(false);

    // Mount dialog and open
    const dialog = createFakeDialog();
    ref.current = dialog as unknown as HTMLDialogElement;
    renderHook(h, ref, true, onClose, { resetReturnValue: true });

    expect(dialog.showModal).toHaveBeenCalledTimes(1);
    expect(dialog.listeners.get('close')?.size).toBe(1);
    expect(dialog.listeners.get('pointerdown')?.size).toBe(1);
    expect(dialog.listeners.get('click')?.size).toBe(1);

    dialog.dispatch('pointerdown', { target: dialog, clientX: 10, clientY: 10 });
    dialog.dispatch('click', { target: dialog, clientX: 10, clientY: 10 });
    expect(onClose).toHaveBeenCalledTimes(1);

    unmountHook(h);
  });

  it('prevents native cancel during active IME composition and allows normal dismissal after compositionend', () => {
    const h = createHarness();
    const dialog = createFakeDialog();
    const ref = { current: dialog as unknown as HTMLDialogElement };
    const onClose = vi.fn();

    renderHook(h, ref, true, onClose);

    // 1. Active compositionstart..compositionend prevents cancel
    dialog.dispatch('compositionstart', {});
    const duringCompCancel = { preventDefault: vi.fn() };
    dialog.dispatch('cancel', duringCompCancel);
    expect(duringCompCancel.preventDefault).toHaveBeenCalledTimes(1);

    // 2. After compositionend, cancel is not prevented and dialog closes normally
    dialog.dispatch('compositionend', {});
    const afterCompCancel = { preventDefault: vi.fn() };
    dialog.dispatch('cancel', afterCompCancel);
    expect(afterCompCancel.preventDefault).not.toHaveBeenCalled();

    // 3. keydown with isComposing: true prevents the paired cancel event
    dialog.dispatch('keydown', { key: 'Escape', isComposing: true, keyCode: 27 });
    const composingKeyCancel = { preventDefault: vi.fn() };
    dialog.dispatch('cancel', composingKeyCancel);
    expect(composingKeyCancel.preventDefault).toHaveBeenCalledTimes(1);

    // Subsequent normal cancel without composing keydown is not prevented
    const normalCancel = { preventDefault: vi.fn() };
    dialog.dispatch('cancel', normalCancel);
    expect(normalCancel.preventDefault).not.toHaveBeenCalled();

    // 4. keydown with keyCode === 229 (IME Process key) prevents the paired cancel event
    dialog.dispatch('keydown', { key: 'Process', isComposing: false, keyCode: 229 });
    const keyCode229Cancel = { preventDefault: vi.fn() };
    dialog.dispatch('cancel', keyCode229Cancel);
    expect(keyCode229Cancel.preventDefault).toHaveBeenCalledTimes(1);

    // Normal keydown resets composing flag before cancel
    dialog.dispatch('keydown', { key: 'Process', isComposing: false, keyCode: 229 });
    dialog.dispatch('keydown', { key: 'Escape', isComposing: false, keyCode: 27 });
    const postNormalKeyCancel = { preventDefault: vi.fn() };
    dialog.dispatch('cancel', postNormalKeyCancel);
    expect(postNormalKeyCancel.preventDefault).not.toHaveBeenCalled();

    // Android overlay back-stack still dismisses normally
    expect(consumeTopOverlayBack()).toBe(true);
    expect(dialog.close).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    unmountHook(h);
    expect(dialog.listeners.get('compositionstart')?.size ?? 0).toBe(0);
    expect(dialog.listeners.get('compositionend')?.size ?? 0).toBe(0);
    expect(dialog.listeners.get('keydown')?.size ?? 0).toBe(0);
    expect(dialog.listeners.get('cancel')?.size ?? 0).toBe(0);
    expect(dialog.listeners.get('close')?.size ?? 0).toBe(0);
  });
});
