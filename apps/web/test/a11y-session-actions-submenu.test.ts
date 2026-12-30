/**
 * Bilingual WCAG 2.2 Submenu Accessibility & Keyboard Navigation Regression Tests
 * (`a11y-session-actions-submenu.test.ts`).
 * Covers:
 * 1. Main-page submenu trigger ARIA attributes (`aria-haspopup="menu"`, `aria-expanded={false}`,
 *    `data-submenu-trigger`) and decorative icon `aria-hidden="true"`.
 * 2. Localized `en` / `zh` back-button `aria-label` values with preserved compact visible text.
 * 3. `ArrowRight` submenu entry, `ArrowLeft` & `Escape` step-back with originating trigger focus
 *    restoration (`{ preventScroll: true }`), back-button click, and `registerOverlayBackHandler`.
 * 4. `Escape` full close on `main`, `Tab` full close on subpages, and CJK IME composition guard.
 * 5. Fallback focus to first enabled `[role="menuitem"]` when `formats` disappears on `main`.
 * 6. Flat-menu backward compatibility when `useMenuPopoverKeyboard` omits optional callbacks.
 * Author: Tanner
 */
import { isValidElement, type Context, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface EffectRecord {
  deps?: unknown[];
  cb: () => void | (() => void);
  cleanup?: () => void;
  pending: boolean;
}

interface HookHarness {
  locale: 'zh' | 'en';
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: EffectRecord[];
  stateCursor: number;
  refCursor: number;
  effectCursor: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(prev[i], v));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const scheduleEffect = (cb: () => void | (() => void), deps?: unknown[]) => {
    const h = harnessBox.current;
    if (!h) return actual.useEffect(cb, deps);
    const idx = h.effectCursor++;
    const prev = h.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      h.effects[idx] = { deps, cb, cleanup: prev?.cleanup, pending: true };
    }
  };
  return {
    ...actual,
    memo: <T,>(comp: T) => comp,
    useState: <T,>(init: T | (() => T)) => {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateCursor++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => T)() : init;
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refCursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: init };
      return h.refs[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useMemo: <T,>(fn: () => T, deps?: unknown[]) => (harnessBox.current ? fn() : actual.useMemo(fn, deps)),
    useId: () => (harnessBox.current ? ':r-submenu-a11y:' : actual.useId()),
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
    useContext: <T,>(ctx: Context<T>) => {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx);
      if (ctx === (I18nContext as unknown as Context<T>)) {
        const catalog = getMessages(h.locale);
        return { locale: h.locale, t: catalog, m: catalog, setLocale: () => {} } as unknown as T;
      }
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import { SessionActionsMenu } from '../src/components/SessionActionsMenu';
import { I18nContext, getMessages } from '../src/i18n/messages';
import type { OsmatProductStore } from '../src/types/product';
import { consumeTopOverlayBack } from '../src/utils/overlayBackStack';
import { useMenuPopoverKeyboard } from '../src/utils/useAccessibleOverlay';
import {
  collectElements,
  findElement,
  installFakeDocument,
  makeKeyEvent,
  type AnyEl,
} from './a11y-sidebar-test-helpers';

function createHarness(locale: 'zh' | 'en'): HookHarness {
  return { locale, states: [], refs: [], effects: [], stateCursor: 0, refCursor: 0, effectCursor: 0 };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  const prev = harnessBox.current;
  harnessBox.current = h;
  h.stateCursor = 0;
  h.refCursor = 0;
  h.effectCursor = 0;
  try {
    return fn();
  } finally {
    harnessBox.current = prev;
  }
}

function flushEffects(h: HookHarness): void {
  for (const eff of h.effects) {
    if (!eff.pending) continue;
    eff.pending = false;
    eff.cleanup?.();
    const res = eff.cb();
    eff.cleanup = typeof res === 'function' ? res : undefined;
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    eff.cleanup?.();
    eff.cleanup = undefined;
  }
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement(node)) {
    const props = (node as AnyEl).props;
    return 'children' in props ? extractText(props.children as ReactNode) : '';
  }
  return '';
}

class FakeButton {
  readonly role: string | null;
  readonly disabled: boolean;
  readonly attrs = new Map<string, string>();
  readonly text: string;
  isConnected = true;
  focusCalls: Array<unknown> = [];

  constructor(el?: AnyEl) {
    this.role = typeof el?.props?.role === 'string' ? el.props.role : null;
    this.disabled = Boolean(el?.props?.disabled);
    this.text = el ? extractText(el.props.children as ReactNode) : '';
    if (el?.props) {
      for (const [k, v] of Object.entries(el.props)) {
        if ((k.startsWith('aria-') || k.startsWith('data-') || k === 'role') && v !== undefined && v !== null) {
          this.attrs.set(k, String(v));
        }
      }
    }
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  focus(options?: unknown): void {
    this.focusCalls.push(options);
    if (typeof document !== 'undefined') {
      (document as unknown as { activeElement: unknown }).activeElement = this;
    }
  }
}

class FakeMenuDom {
  scrollTop = 0;
  readonly items: FakeButton[];
  focusCalls: Array<unknown> = [];

  constructor(items: FakeButton[]) {
    this.items = items;
  }

  private matchSingle(item: FakeButton, selector: string): boolean {
    const s = selector.trim();
    if (s.includes(':not([disabled])') && item.disabled) return false;
    const base = s.replace(':not([disabled])', '');
    if (base === 'button') return true;
    const triggerMatch = base.match(/^\[data-submenu-trigger="([^"]+)"\]$/);
    if (triggerMatch) return item.getAttribute('data-submenu-trigger') === triggerMatch[1];
    const roleMatch = base.match(/^\[role="([^"]+)"\]$/);
    if (roleMatch) return item.role === roleMatch[1];
    return false;
  }

  querySelectorAll(selector: string): FakeButton[] {
    const parts = selector.split(',');
    return this.items.filter((item) => parts.some((p) => this.matchSingle(item, p)));
  }

  querySelector(selector: string): FakeButton | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  focus(options?: unknown): void {
    this.focusCalls.push(options);
    if (typeof document !== 'undefined') {
      (document as unknown as { activeElement: unknown }).activeElement = this;
    }
  }
}

function makeStore(): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'web' },
    streamingRun: null,
    activeSession: null,
    openContextSidebar: vi.fn(),
  } as unknown as OsmatProductStore;
}

interface MenuTestContext {
  render: (overrides?: Partial<{ hasActiveChat: boolean; isMobile: boolean }>) => {
    tree: ReactNode;
    triggerEl: AnyEl;
    menuEl: AnyEl | null;
    itemEls: AnyEl[];
    menuDom: FakeMenuDom | null;
  };
  triggerDom: FakeButton;
  unmount: () => void;
}

function mountSessionActionsMenu(
  locale: 'zh' | 'en',
  initial: { hasActiveChat?: boolean; isMobile?: boolean } = {},
): MenuTestContext {
  const h = createHarness(locale);
  const store = makeStore();
  const triggerDom = new FakeButton();
  let currentProps = { hasActiveChat: initial.hasActiveChat ?? true, isMobile: initial.isMobile ?? true };

  const render = (overrides: Partial<{ hasActiveChat: boolean; isMobile: boolean }> = {}) => {
    currentProps = { ...currentProps, ...overrides };
    const tree = renderWithHarness(h, () =>
      SessionActionsMenu({
        hasActiveChat: currentProps.hasActiveChat,
        dark: false,
        onNew: vi.fn(),
        onFind: vi.fn(),
        onExport: vi.fn(),
        onTheme: vi.fn(),
        onSidechat: vi.fn(),
        store,
        isMobile: currentProps.isMobile,
        onManageRemote: vi.fn(),
      }),
    );

    const triggerEl = findElement(tree, (el) => el.props?.className === 'remote-icon-btn')!;
    const triggerRefObj = triggerEl.props.ref as { current: unknown } | undefined;
    if (triggerRefObj) triggerRefObj.current = triggerDom;

    const menuEl = findElement(tree, (el) => el.props?.role === 'menu');
    let menuDom: FakeMenuDom | null = null;
    const itemEls = menuEl ? collectElements(menuEl, (el) => el.props?.role === 'menuitem') : [];
    if (menuEl) {
      menuDom = new FakeMenuDom(itemEls.map((el) => new FakeButton(el)));
      const menuRefObj = menuEl.props.ref as { current: unknown } | undefined;
      if (menuRefObj) menuRefObj.current = menuDom;
    }

    flushEffects(h);
    return { tree, triggerEl, menuEl, itemEls, menuDom };
  };

  return { render, triggerDom, unmount: () => unmountHarness(h) };
}

afterEach(() => {
  harnessBox.current = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each(['en', 'zh'] as const)('SessionActionsMenu submenu a11y & keyboard (%s)', (locale) => {
  const isEn = locale === 'en';
  const expectedBackLabel = isEn ? 'Back to Chat actions' : '返回会话操作';
  const expectedRemoteText = isEn ? 'Remote control' : '远控';
  const expectedExportText = getMessages(locale).exportShort;

  it('sets submenu ARIA attributes on main-page triggers and keeps decorative icons aria-hidden', () => {
    installFakeDocument();
    const ctx = mountSessionActionsMenu(locale, { hasActiveChat: true, isMobile: true });
    let snap = ctx.render();
    (snap.triggerEl.props.onClick as () => void)();
    snap = ctx.render();

    expect(snap.menuEl).not.toBeNull();
    const remoteTrigger = snap.itemEls.find((el) => el.props['data-submenu-trigger'] === 'remote');
    const formatsTrigger = snap.itemEls.find((el) => el.props['data-submenu-trigger'] === 'formats');
    const leafItem = snap.itemEls.find((el) => extractText(el.props.children as ReactNode) === (isEn ? 'Workstation status' : '工作站状态'));

    expect(remoteTrigger).toBeDefined();
    expect(remoteTrigger!.props['aria-haspopup']).toBe('menu');
    expect(remoteTrigger!.props['aria-expanded']).toBe(false);
    expect(remoteTrigger!.props['data-submenu-trigger']).toBe('remote');

    expect(formatsTrigger).toBeDefined();
    expect(formatsTrigger!.props['aria-haspopup']).toBe('menu');
    expect(formatsTrigger!.props['aria-expanded']).toBe(false);
    expect(formatsTrigger!.props['data-submenu-trigger']).toBe('formats');

    expect(leafItem).toBeDefined();
    expect(leafItem!.props['aria-haspopup']).toBeUndefined();
    expect(leafItem!.props['aria-expanded']).toBeUndefined();
    expect(leafItem!.props['data-submenu-trigger']).toBeUndefined();

    // Verify rendered chevron icon on submenu trigger keeps aria-hidden="true"
    const children = remoteTrigger!.props.children as ReactNode[];
    const chevronEl = children.find((child) => isValidElement(child) && typeof child.type === 'function') as AnyEl | undefined;
    expect(chevronEl).toBeDefined();
    const renderedIcon = (chevronEl!.type as (p: Record<string, unknown>) => AnyEl)(chevronEl!.props);
    expect(renderedIcon.props['aria-hidden']).toBe('true');

    ctx.unmount();
  });

  it('uses localized aria-label on subpage back buttons while keeping compact visible text', () => {
    installFakeDocument();
    const ctx = mountSessionActionsMenu(locale, { hasActiveChat: true, isMobile: true });
    let snap = ctx.render();
    (snap.triggerEl.props.onClick as () => void)();
    snap = ctx.render();

    // Enter remote subpage
    const remoteTrigger = snap.itemEls.find((el) => el.props['data-submenu-trigger'] === 'remote')!;
    (remoteTrigger.props.onClick as () => void)();
    snap = ctx.render();

    const remoteBack = snap.itemEls[0]!;
    expect(remoteBack.props['aria-label']).toBe(expectedBackLabel);
    expect(extractText(remoteBack.props.children as ReactNode)).toBe(expectedRemoteText);
    expect(remoteBack.props['aria-haspopup']).toBeUndefined();
    expect(remoteBack.props['aria-expanded']).toBeUndefined();

    // Click back button to return to main and restore focus to remote trigger
    (remoteBack.props.onClick as () => void)();
    snap = ctx.render();
    expect((document.activeElement as FakeButton | null)?.getAttribute('data-submenu-trigger')).toBe('remote');

    // Enter formats subpage
    const formatsTrigger = snap.itemEls.find((el) => el.props['data-submenu-trigger'] === 'formats')!;
    (formatsTrigger.props.onClick as () => void)();
    snap = ctx.render();

    const formatsBack = snap.itemEls[0]!;
    expect(formatsBack.props['aria-label']).toBe(expectedBackLabel);
    expect(extractText(formatsBack.props.children as ReactNode)).toBe(expectedExportText);
    expect(formatsBack.props['aria-haspopup']).toBeUndefined();

    ctx.unmount();
  });

  it('navigates submenus via ArrowRight, ArrowLeft, Escape, and overlay back handler with trigger focus restoration', () => {
    const fakeDoc = installFakeDocument();
    const ctx = mountSessionActionsMenu(locale, { hasActiveChat: true, isMobile: true });
    let snap = ctx.render();
    (snap.triggerEl.props.onClick as () => void)();
    snap = ctx.render();

    const onKeyDown = () => snap.menuEl!.props.onKeyDown as (ev: ReactKeyboardEvent<HTMLElement>) => void;

    // ArrowRight on a leaf item does nothing and does not preventDefault
    const leafBtn = snap.menuDom!.items.find((b) => !b.getAttribute('aria-haspopup'))!;
    leafBtn.focus();
    const rightOnLeaf = makeKeyEvent('ArrowRight', { target: leafBtn });
    onKeyDown()(rightOnLeaf as unknown as ReactKeyboardEvent<HTMLElement>);
    expect(rightOnLeaf.preventDefault).not.toHaveBeenCalled();

    // ArrowRight on formats trigger enters formats subpage
    const formatsBtn = snap.menuDom!.querySelector('[data-submenu-trigger="formats"]:not([disabled])')!;
    formatsBtn.focus();
    const rightOnFormats = makeKeyEvent('ArrowRight', { target: formatsBtn });
    onKeyDown()(rightOnFormats as unknown as ReactKeyboardEvent<HTMLElement>);
    expect(rightOnFormats.preventDefault).toHaveBeenCalledTimes(1);

    snap = ctx.render();
    expect(snap.itemEls[0]!.props['aria-label']).toBe(expectedBackLabel);
    expect(extractText(snap.itemEls[0]!.props.children as ReactNode)).toBe(expectedExportText);
    expect(fakeDoc.activeElement).toBe(snap.menuDom!.items[0]);

    // ArrowLeft steps back to main and restores focus to formats trigger with preventScroll: true
    const leftEv = makeKeyEvent('ArrowLeft', { target: snap.menuDom!.items[0] });
    onKeyDown()(leftEv as unknown as ReactKeyboardEvent<HTMLElement>);
    expect(leftEv.preventDefault).toHaveBeenCalledTimes(1);

    snap = ctx.render();
    const restoredFormats = snap.menuDom!.querySelector('[data-submenu-trigger="formats"]:not([disabled])')!;
    expect(fakeDoc.activeElement).toBe(restoredFormats);
    expect(restoredFormats.focusCalls.at(-1)).toEqual({ preventScroll: true });

    // Re-enter remote via ArrowRight, then step back with Escape
    const remoteBtn = snap.menuDom!.querySelector('[data-submenu-trigger="remote"]:not([disabled])')!;
    remoteBtn.focus();
    const rightOnRemote = makeKeyEvent('ArrowRight', { target: remoteBtn });
    onKeyDown()(rightOnRemote as unknown as ReactKeyboardEvent<HTMLElement>);
    expect(rightOnRemote.preventDefault).toHaveBeenCalledTimes(1);

    snap = ctx.render();
    expect(extractText(snap.itemEls[0]!.props.children as ReactNode)).toBe(expectedRemoteText);

    const escSubpage = makeKeyEvent('Escape', { target: snap.menuDom!.items[0] });
    onKeyDown()(escSubpage as unknown as ReactKeyboardEvent<HTMLElement>);
    expect(escSubpage.preventDefault).toHaveBeenCalledTimes(1);
    expect(escSubpage.stopPropagation).toHaveBeenCalledTimes(1);

    snap = ctx.render();
    expect(snap.menuEl).not.toBeNull();
    const restoredRemote = snap.menuDom!.querySelector('[data-submenu-trigger="remote"]:not([disabled])')!;
    expect(fakeDoc.activeElement).toBe(restoredRemote);
    expect(restoredRemote.focusCalls.at(-1)).toEqual({ preventScroll: true });

    // Re-enter formats and step back via registerOverlayBackHandler
    const formatsBtn2 = snap.menuDom!.querySelector('[data-submenu-trigger="formats"]:not([disabled])')!;
    formatsBtn2.focus();
    onKeyDown()(makeKeyEvent('ArrowRight', { target: formatsBtn2 }) as unknown as ReactKeyboardEvent<HTMLElement>);
    snap = ctx.render();
    expect(consumeTopOverlayBack()).toBe(true);
    snap = ctx.render();
    expect(fakeDoc.activeElement).toBe(snap.menuDom!.querySelector('[data-submenu-trigger="formats"]:not([disabled])'));

    // Escape on main closes the full menu and restores focus to triggerRef
    const escMain = makeKeyEvent('Escape', { target: fakeDoc.activeElement });
    onKeyDown()(escMain as unknown as ReactKeyboardEvent<HTMLElement>);
    expect(escMain.preventDefault).toHaveBeenCalledTimes(1);
    expect(escMain.stopPropagation).toHaveBeenCalledTimes(1);

    snap = ctx.render();
    expect(snap.menuEl).toBeNull();
    expect(fakeDoc.activeElement).toBe(ctx.triggerDom);
    expect(ctx.triggerDom.focusCalls.at(-1)).toEqual({ preventScroll: true });

    ctx.unmount();
  });

  it('ignores ArrowRight, ArrowLeft, and Escape during IME composition', () => {
    installFakeDocument();
    const ctx = mountSessionActionsMenu(locale, { hasActiveChat: true, isMobile: true });
    let snap = ctx.render();
    (snap.triggerEl.props.onClick as () => void)();
    snap = ctx.render();

    const onKeyDown = () => snap.menuEl!.props.onKeyDown as (ev: ReactKeyboardEvent<HTMLElement>) => void;
    const remoteBtn = snap.menuDom!.querySelector('[data-submenu-trigger="remote"]:not([disabled])')!;
    remoteBtn.focus();

    for (const imeEv of [
      makeKeyEvent('ArrowRight', { target: remoteBtn, nativeEvent: { isComposing: true, keyCode: 0 } }),
      makeKeyEvent('Process', { target: remoteBtn }),
      makeKeyEvent('Escape', { target: remoteBtn, nativeEvent: { isComposing: false, keyCode: 229 } }),
    ]) {
      onKeyDown()(imeEv as unknown as ReactKeyboardEvent<HTMLElement>);
      expect(imeEv.preventDefault).not.toHaveBeenCalled();
    }

    // Still on main page
    snap = ctx.render();
    expect(snap.menuEl).not.toBeNull();
    expect(snap.itemEls.some((el) => el.props['data-submenu-trigger'] === 'remote')).toBe(true);

    // Enter remote subpage, then send IME ArrowLeft / Escape — must remain on remote subpage
    const realRight = makeKeyEvent('ArrowRight', { target: snap.menuDom!.querySelector('[data-submenu-trigger="remote"]:not([disabled])')! });
    snap.menuDom!.querySelector('[data-submenu-trigger="remote"]:not([disabled])')!.focus();
    onKeyDown()(realRight as unknown as ReactKeyboardEvent<HTMLElement>);
    snap = ctx.render();

    const imeLeft = makeKeyEvent('ArrowLeft', { target: snap.menuDom!.items[0], isComposing: true });
    const imeEsc = makeKeyEvent('Escape', { target: snap.menuDom!.items[0], nativeEvent: { isComposing: true, keyCode: 229 } });
    onKeyDown()(imeLeft as unknown as ReactKeyboardEvent<HTMLElement>);
    onKeyDown()(imeEsc as unknown as ReactKeyboardEvent<HTMLElement>);
    expect(imeLeft.preventDefault).not.toHaveBeenCalled();
    expect(imeEsc.preventDefault).not.toHaveBeenCalled();

    snap = ctx.render();
    expect(snap.itemEls[0]!.props['aria-label']).toBe(expectedBackLabel);

    ctx.unmount();
  });

  it('closes the full popover on Tab from a subpage and restores focus to triggerRef', () => {
    const fakeDoc = installFakeDocument();
    const ctx = mountSessionActionsMenu(locale, { hasActiveChat: true, isMobile: true });
    let snap = ctx.render();
    (snap.triggerEl.props.onClick as () => void)();
    snap = ctx.render();

    const formatsBtn = snap.menuDom!.querySelector('[data-submenu-trigger="formats"]:not([disabled])')!;
    formatsBtn.focus();
    (snap.menuEl!.props.onKeyDown as (ev: ReactKeyboardEvent<HTMLElement>) => void)(
      makeKeyEvent('ArrowRight', { target: formatsBtn }) as unknown as ReactKeyboardEvent<HTMLElement>,
    );
    snap = ctx.render();
    expect(snap.itemEls[0]!.props['aria-label']).toBe(expectedBackLabel);

    const tabEv = makeKeyEvent('Tab', { target: snap.menuDom!.items[0] });
    (snap.menuEl!.props.onKeyDown as (ev: ReactKeyboardEvent<HTMLElement>) => void)(
      tabEv as unknown as ReactKeyboardEvent<HTMLElement>,
    );
    expect(tabEv.preventDefault).toHaveBeenCalledTimes(1);

    snap = ctx.render();
    expect(snap.menuEl).toBeNull();
    expect(fakeDoc.activeElement).toBe(ctx.triggerDom);
    expect(ctx.triggerDom.focusCalls.at(-1)).toEqual({ preventScroll: true });

    ctx.unmount();
  });

  it('falls back to first enabled menuitem when formats trigger disappears on main', () => {
    const fakeDoc = installFakeDocument();
    const ctx = mountSessionActionsMenu(locale, { hasActiveChat: true, isMobile: true });
    let snap = ctx.render();
    (snap.triggerEl.props.onClick as () => void)();
    snap = ctx.render();

    // Enter formats subpage
    const formatsBtn = snap.menuDom!.querySelector('[data-submenu-trigger="formats"]:not([disabled])')!;
    formatsBtn.focus();
    (snap.menuEl!.props.onKeyDown as (ev: ReactKeyboardEvent<HTMLElement>) => void)(
      makeKeyEvent('ArrowRight', { target: formatsBtn }) as unknown as ReactKeyboardEvent<HTMLElement>,
    );
    snap = ctx.render();
    expect(extractText(snap.itemEls[0]!.props.children as ReactNode)).toBe(expectedExportText);

    // Step back while hasActiveChat flips to false so formats trigger is absent on main
    (snap.menuEl!.props.onKeyDown as (ev: ReactKeyboardEvent<HTMLElement>) => void)(
      makeKeyEvent('ArrowLeft', { target: snap.menuDom!.items[0] }) as unknown as ReactKeyboardEvent<HTMLElement>,
    );
    snap = ctx.render({ hasActiveChat: false });

    expect(snap.menuDom!.querySelector('[data-submenu-trigger="formats"]:not([disabled])')).toBeNull();
    expect(fakeDoc.activeElement).toBe(snap.menuDom!.items[0]);
    expect(snap.menuDom!.items[0]!.focusCalls.at(-1)).toEqual({ preventScroll: true });

    ctx.unmount();
  });
});

describe('useMenuPopoverKeyboard flat-menu backward compatibility', () => {
  it('keeps unchanged Escape, ArrowLeft, and ArrowRight behavior when optional callbacks are omitted', () => {
    const fakeDoc = installFakeDocument();
    const h = createHarness('en');
    const trigger = new FakeButton();
    const itemA = new FakeButton();
    const menuDom = new FakeMenuDom([itemA]);
    const onClose = vi.fn();

    const hook = renderWithHarness(h, () =>
      useMenuPopoverKeyboard({
        open: true,
        menuRef: { current: menuDom as unknown as HTMLElement },
        triggerRef: { current: trigger as unknown as HTMLElement },
        onClose,
        ariaLabel: 'Flat menu',
      }),
    );
    flushEffects(h);
    itemA.focus();

    const leftEv = makeKeyEvent('ArrowLeft', { target: itemA });
    const rightEv = makeKeyEvent('ArrowRight', { target: itemA });
    hook.onKeyDown(leftEv as unknown as ReactKeyboardEvent<HTMLElement>);
    hook.onKeyDown(rightEv as unknown as ReactKeyboardEvent<HTMLElement>);
    expect(leftEv.preventDefault).not.toHaveBeenCalled();
    expect(rightEv.preventDefault).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    const escEv = makeKeyEvent('Escape', { target: itemA });
    hook.onKeyDown(escEv as unknown as ReactKeyboardEvent<HTMLElement>);
    expect(escEv.preventDefault).toHaveBeenCalledTimes(1);
    expect(escEv.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(fakeDoc.activeElement).toBe(trigger);

    unmountHarness(h);
  });
});
