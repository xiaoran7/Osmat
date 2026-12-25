/**
 * Behavioral WCAG 2.2 Accessibility Tests for Dovet Pickers (`a11y-dovet-pickers.test.ts`).
 * Covers SC 4.1.2 (Name, Role, Value) and SC 1.3.1 (Info and Relationships):
 * 1. `DovetCreateChannelDialog` Channel Kind & Accent Color radiogroup labeling, `aria-checked`,
 *    roving `tabIndex`, `ArrowLeft`/`ArrowRight`/`Home`/`End` focus movement, and localized swatch labels.
 * 2. `DovetComposerPicker` room `tablist`/`tab`/`tabpanel` relationships, `aria-selected`,
 *    roving `tabIndex`, and arrow-key navigation.
 * Author: Tanner
 */
import { createElement, isValidElement, type Context, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  locale: 'zh' | 'en';
};

const harnessRef = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = harnessRef.current;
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
      const h = harnessRef.current;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      if (!harnessRef.current) return actual.useMemo(factory, deps);
      return factory();
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      if (!harnessRef.current) return actual.useEffect(create, deps);
      harnessRef.current.cursor++;
    },
    useId() {
      if (!harnessRef.current) return actual.useId();
      return ':r-dovet:';
    },
    useContext<T>(ctx: Context<T>) {
      const h = harnessRef.current;
      if (!h) return actual.useContext(ctx);
      if (ctx === (I18nContext as unknown as Context<T>)) {
        const catalog = getMessages(h.locale);
        return { locale: h.locale, t: catalog, m: catalog, setLocale: () => {} } as unknown as T;
      }
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import { DovetComposerPicker } from '../src/components/DovetComposerPicker';
import { DovetCreateChannelDialog } from '../src/components/DovetStageModals';
import { I18nContext, I18nProvider, getMessages, type OsmatLocale } from '../src/i18n/messages';
import type { DovetPluginStore } from '../src/state/useDovetPluginStore';
import type { OsmatProductStore } from '../src/types/product';

type AnyEl = ReactElement<Record<string, unknown>>;

function collectElements(node: ReactNode, predicate: (el: AnyEl) => boolean, out: AnyEl[] = []): AnyEl[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as AnyEl;
  if (predicate(el)) out.push(el);
  if (el.props && 'children' in el.props) {
    collectElements(el.props.children as ReactNode, predicate, out);
  }
  return out;
}

function findElement(node: ReactNode, predicate: (el: AnyEl) => boolean): AnyEl | null {
  return collectElements(node, predicate)[0] ?? null;
}

function makeStubDovetPlugin(): DovetPluginStore {
  return {
    serviceRevision: 1,
    roomPages: new Map([
      [
        'osmat',
        {
          items: [{ id: 1, room: 'osmat', type: 'text', sender: 'phone', text: 'hello osmat', ts: 1 }],
          hasMore: false,
          loading: false,
        },
      ],
      [
        '',
        {
          items: [{ id: 2, room: '', type: 'text', sender: 'phone', text: 'hello pair', ts: 2 }],
          hasMore: false,
          loading: false,
        },
      ],
    ]),
    refreshRoom: vi.fn(async () => {}),
    pullMessageToWorkspace: vi.fn(async () => null),
  } as unknown as DovetPluginStore;
}

function makeStubStore(): OsmatProductStore {
  return {
    selectedWorkspacePath: '/workspace',
    addQuote: vi.fn(),
    pushToast: vi.fn(),
  } as unknown as OsmatProductStore;
}

function createHarness(locale: OsmatLocale): HookHarness {
  return { cursor: 0, states: [], refs: [], locale };
}

function renderWithHarness<T>(h: HookHarness, renderFn: () => T): T {
  const prev = harnessRef.current;
  harnessRef.current = h;
  h.cursor = 0;
  try {
    return renderFn();
  } finally {
    harnessRef.current = prev;
  }
}

describe('DovetCreateChannelDialog radiogroup ARIA semantics', () => {
  afterEach(() => {
    harnessRef.current = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('links both radiogroups via aria-labelledby and localizes accent swatch labels in en and zh', () => {
    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(DovetCreateChannelDialog, {
          open: true,
          onClose: () => {},
          onCreate: async () => true,
        }),
      ),
    );
    expect(enHtml).toContain('role="radiogroup"');
    expect(enHtml).toContain('role="radio"');
    expect(enHtml).toContain('aria-label="Osmanthus"');
    expect(enHtml).toContain('title="Osmanthus"');
    expect(enHtml).toContain('aria-label="Emerald"');
    expect(enHtml).not.toContain('aria-label="金桂"');

    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(DovetCreateChannelDialog, {
          open: true,
          onClose: () => {},
          onCreate: async () => true,
        }),
      ),
    );
    expect(zhHtml).toContain('aria-label="金桂"');
    expect(zhHtml).toContain('title="青岚"');

    const h = createHarness('en');
    const tree = renderWithHarness(h, () =>
      DovetCreateChannelDialog({ open: true, onClose: () => {}, onCreate: async () => true }),
    );
    const groups = collectElements(tree, (el) => el.props.role === 'radiogroup');
    expect(groups).toHaveLength(2);
    const [kindGroup, accentGroup] = groups as [AnyEl, AnyEl];
    expect(typeof kindGroup.props['aria-labelledby']).toBe('string');
    expect(typeof accentGroup.props['aria-labelledby']).toBe('string');
    expect(kindGroup.props['aria-labelledby']).not.toBe(accentGroup.props['aria-labelledby']);

    const kindLabel = findElement(tree, (el) => el.props.id === kindGroup.props['aria-labelledby']);
    const accentLabel = findElement(tree, (el) => el.props.id === accentGroup.props['aria-labelledby']);
    expect(kindLabel?.props.children).toBe('Channel Kind');
    expect(accentLabel?.props.children).toBe('Accent Color');

    const accentRadios = collectElements(accentGroup, (el) => el.type === 'button' && el.props.role === 'radio');
    expect(accentRadios.map((b) => b.props['aria-label'])).toEqual([
      'Osmanthus',
      'Blue',
      'Emerald',
      'Violet',
      'Amber',
    ]);
    expect(accentRadios.map((b) => b.props.title)).toEqual(['Osmanthus', 'Blue', 'Emerald', 'Violet', 'Amber']);
  });

  it('updates aria-checked, roving tabIndex, and moves focus on ArrowLeft/ArrowRight/Home/End without blocking Escape/Tab/Enter', () => {
    const focusedIds: string[] = [];
    vi.stubGlobal('document', {
      getElementById: (id: string) => ({ focus: () => { focusedIds.push(id); } }),
    });

    const h = createHarness('en');
    const render = () =>
      renderWithHarness(h, () =>
        DovetCreateChannelDialog({ open: true, onClose: () => {}, onCreate: async () => true }),
      );

    let tree = render();
    let [kindGroup, accentGroup] = collectElements(tree, (el) => el.props.role === 'radiogroup') as [AnyEl, AnyEl];
    let kindRadios = collectElements(kindGroup, (el) => el.type === 'button' && el.props.role === 'radio');
    let accentRadios = collectElements(accentGroup, (el) => el.type === 'button' && el.props.role === 'radio');

    // Initial state: meeting (index 0) and emerald (index 2)
    expect(kindRadios.map((b) => b.props['aria-checked'])).toEqual([true, false, false]);
    expect(kindRadios.map((b) => b.props.tabIndex)).toEqual([0, -1, -1]);
    expect(accentRadios.map((b) => b.props['aria-checked'])).toEqual([false, false, true, false, false]);
    expect(accentRadios.map((b) => b.props.tabIndex)).toEqual([-1, -1, 0, -1, -1]);

    // Channel Kind: ArrowRight -> agent (index 1)
    const rightEvt = { key: 'ArrowRight', preventDefault: vi.fn() };
    (kindRadios[0]!.props.onKeyDown as (e: unknown) => void)(rightEvt);
    expect(rightEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(focusedIds.at(-1)).toBe(kindRadios[1]!.props.id);

    tree = render();
    [kindGroup, accentGroup] = collectElements(tree, (el) => el.props.role === 'radiogroup') as [AnyEl, AnyEl];
    kindRadios = collectElements(kindGroup, (el) => el.type === 'button' && el.props.role === 'radio');
    expect(kindRadios.map((b) => b.props['aria-checked'])).toEqual([false, true, false]);
    expect(kindRadios.map((b) => b.props.tabIndex)).toEqual([-1, 0, -1]);

    // Channel Kind: End -> custom (index 2), then ArrowRight wraps to meeting (index 0)
    const endEvt = { key: 'End', preventDefault: vi.fn() };
    (kindRadios[1]!.props.onKeyDown as (e: unknown) => void)(endEvt);
    expect(focusedIds.at(-1)).toBe(kindRadios[2]!.props.id);

    tree = render();
    [kindGroup] = collectElements(tree, (el) => el.props.role === 'radiogroup') as [AnyEl, AnyEl];
    kindRadios = collectElements(kindGroup, (el) => el.type === 'button' && el.props.role === 'radio');
    expect(kindRadios[2]!.props['aria-checked']).toBe(true);

    const wrapRightEvt = { key: 'ArrowRight', preventDefault: vi.fn() };
    (kindRadios[2]!.props.onKeyDown as (e: unknown) => void)(wrapRightEvt);
    expect(focusedIds.at(-1)).toBe(kindRadios[0]!.props.id);

    // Accent Color: Home -> osmanthus (index 0), then ArrowLeft wraps to amber (index 4)
    const homeEvt = { key: 'Home', preventDefault: vi.fn() };
    (accentRadios[2]!.props.onKeyDown as (e: unknown) => void)(homeEvt);
    expect(homeEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(focusedIds.at(-1)).toBe(accentRadios[0]!.props.id);

    tree = render();
    [, accentGroup] = collectElements(tree, (el) => el.props.role === 'radiogroup') as [AnyEl, AnyEl];
    accentRadios = collectElements(accentGroup, (el) => el.type === 'button' && el.props.role === 'radio');
    expect(accentRadios.map((b) => b.props['aria-checked'])).toEqual([true, false, false, false, false]);
    expect(accentRadios.map((b) => b.props.tabIndex)).toEqual([0, -1, -1, -1, -1]);

    const wrapLeftEvt = { key: 'ArrowLeft', preventDefault: vi.fn() };
    (accentRadios[0]!.props.onKeyDown as (e: unknown) => void)(wrapLeftEvt);
    expect(focusedIds.at(-1)).toBe(accentRadios[4]!.props.id);

    // Non-arrow keys (Escape, Tab, Enter) must not be intercepted
    const countBefore = focusedIds.length;
    for (const key of ['Escape', 'Tab', 'Enter']) {
      const evt = { key, preventDefault: vi.fn() };
      (kindRadios[0]!.props.onKeyDown as (e: unknown) => void)(evt);
      (accentRadios[0]!.props.onKeyDown as (e: unknown) => void)(evt);
      expect(evt.preventDefault).not.toHaveBeenCalled();
    }
    expect(focusedIds).toHaveLength(countBefore);
  });

  it('falls back roving tabIndex to index 0 when kind or accent holds an unrecognized value', () => {
    const h = createHarness('en');
    const render = () =>
      renderWithHarness(h, () =>
        DovetCreateChannelDialog({ open: true, onClose: () => {}, onCreate: async () => true }),
      );
    render();
    // Corrupt stored kind/accent state values to simulate unrecognized values
    h.states[3] = 'unknown-kind';
    h.states[5] = 'unknown-accent';
    const tree = render();
    const [kindGroup, accentGroup] = collectElements(tree, (el) => el.props.role === 'radiogroup') as [AnyEl, AnyEl];
    const kindRadios = collectElements(kindGroup, (el) => el.type === 'button' && el.props.role === 'radio');
    const accentRadios = collectElements(accentGroup, (el) => el.type === 'button' && el.props.role === 'radio');
    expect(kindRadios.map((b) => b.props.tabIndex)).toEqual([0, -1, -1]);
    expect(accentRadios.map((b) => b.props.tabIndex)).toEqual([0, -1, -1, -1, -1]);
  });
});

describe('DovetComposerPicker tablist and tabpanel ARIA semantics', () => {
  afterEach(() => {
    harnessRef.current = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('exposes tablist, tab, aria-selected, aria-controls, and tabpanel linkage with localized labels', () => {
    const store = makeStubStore();
    const dovetPlugin = makeStubDovetPlugin();
    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(DovetComposerPicker, { store, dovetPlugin, onBack: () => {}, onClose: () => {} }),
      ),
    );
    expect(zhHtml).toContain('role="tablist"');
    expect(zhHtml).toContain('aria-label="Dovet 频道"');
    expect(zhHtml).toContain('role="tab"');
    expect(zhHtml).toContain('role="tabpanel"');

    const h = createHarness('en');
    const tree = renderWithHarness(h, () =>
      DovetComposerPicker({ store, dovetPlugin, onBack: () => {}, onClose: () => {} }),
    );
    const tablist = findElement(tree, (el) => el.props.role === 'tablist');
    const tabs = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'tab');
    const panel = findElement(tree, (el) => el.props.role === 'tabpanel');

    expect(tablist?.props['aria-label']).toBe('Dovet channels');
    expect(tabs).toHaveLength(2);
    expect(panel).not.toBeNull();
    expect(typeof panel!.props.id).toBe('string');

    for (const tab of tabs) {
      expect(typeof tab.props.id).toBe('string');
      expect(tab.props['aria-controls']).toBe(panel!.props.id);
    }
    expect(tabs[0]!.props.id).not.toBe(tabs[1]!.props.id);
    expect(tabs.map((t) => t.props['aria-selected'])).toEqual([true, false]);
    expect(tabs.map((t) => t.props.tabIndex)).toEqual([0, -1]);
    expect(panel!.props['aria-labelledby']).toBe(tabs[0]!.props.id);
  });

  it('switches active tab, panel aria-labelledby, roving tabIndex, and DOM focus on arrow keys and click', () => {
    const focusedIds: string[] = [];
    vi.stubGlobal('document', {
      getElementById: (id: string) => ({ focus: () => { focusedIds.push(id); } }),
    });

    const store = makeStubStore();
    const dovetPlugin = makeStubDovetPlugin();
    const h = createHarness('en');
    const render = () =>
      renderWithHarness(h, () =>
        DovetComposerPicker({ store, dovetPlugin, onBack: () => {}, onClose: () => {} }),
      );

    let tree = render();
    let tabs = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'tab');
    let panel = findElement(tree, (el) => el.props.role === 'tabpanel')!;

    // ArrowRight from Osmat (0) -> Device Pair (1)
    const rightEvt = { key: 'ArrowRight', preventDefault: vi.fn() };
    (tabs[0]!.props.onKeyDown as (e: unknown) => void)(rightEvt);
    expect(rightEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(focusedIds.at(-1)).toBe(tabs[1]!.props.id);

    tree = render();
    tabs = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'tab');
    panel = findElement(tree, (el) => el.props.role === 'tabpanel')!;
    expect(tabs.map((t) => t.props['aria-selected'])).toEqual([false, true]);
    expect(tabs.map((t) => t.props.tabIndex)).toEqual([-1, 0]);
    expect(panel.props['aria-labelledby']).toBe(tabs[1]!.props.id);

    // ArrowLeft from Device Pair (1) -> Osmat (0)
    const leftEvt = { key: 'ArrowLeft', preventDefault: vi.fn() };
    (tabs[1]!.props.onKeyDown as (e: unknown) => void)(leftEvt);
    expect(focusedIds.at(-1)).toBe(tabs[0]!.props.id);

    tree = render();
    tabs = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'tab');
    panel = findElement(tree, (el) => el.props.role === 'tabpanel')!;
    expect(tabs.map((t) => t.props['aria-selected'])).toEqual([true, false]);
    expect(panel.props['aria-labelledby']).toBe(tabs[0]!.props.id);

    // End -> index 1, Home -> index 0
    (tabs[0]!.props.onKeyDown as (e: unknown) => void)({ key: 'End', preventDefault: vi.fn() });
    expect(focusedIds.at(-1)).toBe(tabs[1]!.props.id);
    (tabs[1]!.props.onKeyDown as (e: unknown) => void)({ key: 'Home', preventDefault: vi.fn() });
    expect(focusedIds.at(-1)).toBe(tabs[0]!.props.id);

    // Non-arrow keys (Escape, Tab, Enter) do not interfere with popover/form keyboard handling
    const countBefore = focusedIds.length;
    for (const key of ['Escape', 'Tab', 'Enter']) {
      const evt = { key, preventDefault: vi.fn() };
      (tabs[0]!.props.onKeyDown as (e: unknown) => void)(evt);
      expect(evt.preventDefault).not.toHaveBeenCalled();
    }
    expect(focusedIds).toHaveLength(countBefore);

    // Unrecognized room state still keeps index 0 focusable and aria-labelledby valid
    h.states[0] = 'unrecognized-room';
    tree = render();
    tabs = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'tab');
    panel = findElement(tree, (el) => el.props.role === 'tabpanel')!;
    expect(tabs.map((t) => t.props.tabIndex)).toEqual([0, -1]);
    expect(panel.props['aria-labelledby']).toBe(tabs[0]!.props.id);
  });
});
