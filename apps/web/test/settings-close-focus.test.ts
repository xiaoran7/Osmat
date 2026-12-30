/**
 * Behavioral regression tests for Settings close focus restoration (`settings-close-focus.test.ts`).
 * Covers:
 * 1. Persistent desktop opener exact focus return.
 * 2. Detached Command Palette (or null) opener fallback to active-stage composer `<textarea>`.
 * 3. Inert mobile `#osmat-remote-sidebar` fallback to `.mobile-menu-btn` and collapsed desktop sidebar fallback to `.expand-btn`.
 * 4. Unmounted `.welcome-gateway-banner` fallback across desktop, mobile, plugin-stage (`.header-back-btn`), and `#osmat-main-content`.
 * 5. Remote AgentHub active stage fallback skipping `.is-cached-hidden` / `inert` native stage.
 * 6. Non-stealing when another overlay/dialog already owns `document.activeElement` outside Settings.
 * 7. `OsmatSettingsPage` close integration firing fallback even when saved opener is null or inert.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isFocusableReturnTarget,
  resolveSettingsCloseFocusTarget,
  restoreFocusWithFallback,
} from '../src/utils/restoreFocusTarget';
import { MESSAGES, type OsmatLocale } from '../src/i18n/messages';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';

class FakeHtmlElement {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: FakeHtmlElement[] = [];
  parent: FakeHtmlElement | null = null;
  isConnected = true;
  disabled = false;
  inert = false;
  style: Record<string, string> = {};
  computedStyle: { display: string; visibility: string } = { display: 'block', visibility: 'visible' };
  focusCalls: Array<FocusOptions | undefined> = [];

  constructor(tag: string, attrs: Record<string, string> = {}) {
    this.tagName = tag.toUpperCase();
    for (const [k, v] of Object.entries(attrs)) {
      this.attrs.set(k, v);
      if (k === 'disabled') this.disabled = true;
      if (k === 'inert') this.inert = true;
    }
  }

  append(...nodes: FakeHtmlElement[]): this {
    for (const n of nodes) {
      n.parent = this;
      this.children.push(n);
    }
    return this;
  }

  detach(): void {
    if (this.parent) {
      const idx = this.parent.children.indexOf(this);
      if (idx >= 0) this.parent.children.splice(idx, 1);
      this.parent = null;
    }
    const markDisconnected = (node: FakeHtmlElement) => {
      node.isConnected = false;
      for (const child of node.children) markDisconnected(child);
    };
    markDisconnected(this);
  }

  setAttr(name: string, value = ''): void {
    this.attrs.set(name, value);
    if (name === 'disabled') this.disabled = true;
    if (name === 'inert') this.inert = true;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  hasClass(cls: string): boolean {
    return (this.attrs.get('class') ?? '').split(/\s+/).includes(cls);
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    return this.children.some((c) => c.contains(target));
  }

  matchesSingle(selector: string): boolean {
    const s = selector.trim();
    if (s === '[inert]') return this.inert || this.hasAttribute('inert');
    if (s === '[aria-hidden="true"]') return this.getAttribute('aria-hidden') === 'true';
    if (s === '[hidden]') return this.hasAttribute('hidden');
    if (s === '.is-cached-hidden') return this.hasClass('is-cached-hidden');
    if (s === '#osmat-remote-sidebar') return this.getAttribute('id') === 'osmat-remote-sidebar';
    if (s === '#osmat-main-content') return this.getAttribute('id') === 'osmat-main-content';
    if (s === '.mobile-menu-btn') return this.hasClass('mobile-menu-btn');
    if (s === '.expand-btn') return this.hasClass('expand-btn');
    if (s === '.sidebar-settings-btn') return this.hasClass('sidebar-settings-btn');
    if (s === '.header-back-btn') return this.hasClass('header-back-btn');
    if (s === '.osmat-stage-pane:not(.is-cached-hidden)') {
      return this.hasClass('osmat-stage-pane') && !this.hasClass('is-cached-hidden');
    }
    if (s === 'textarea') return this.tagName === 'TEXTAREA';
    return false;
  }

  closest(selector: string): FakeHtmlElement | null {
    const parts = selector.split(',').map((p) => p.trim());
    let cur: FakeHtmlElement | null = this;
    while (cur) {
      if (parts.some((p) => cur!.matchesSingle(p))) return cur;
      cur = cur.parent;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeHtmlElement[] {
    const out: FakeHtmlElement[] = [];
    const tokens = selector.trim().split(/\s+/);
    const visit = (node: FakeHtmlElement, ancestors: FakeHtmlElement[]) => {
      for (const child of node.children) {
        if (matchesDescendantChain(child, ancestors, tokens)) out.push(child);
        visit(child, [...ancestors, child]);
      }
    };
    visit(this, [this]);
    return out;
  }

  querySelector(selector: string): FakeHtmlElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  focus(options?: FocusOptions): void {
    this.focusCalls.push(options);
    if (typeof document !== 'undefined') {
      (document as unknown as { activeElement: unknown }).activeElement = this;
    }
  }
}

function matchesDescendantChain(
  node: FakeHtmlElement,
  ancestors: FakeHtmlElement[],
  tokens: string[],
): boolean {
  if (!node.matchesSingle(tokens[tokens.length - 1]!)) return false;
  if (tokens.length === 1) return true;
  let tokenIdx = tokens.length - 2;
  for (let i = ancestors.length - 1; i >= 0 && tokenIdx >= 0; i -= 1) {
    if (ancestors[i]!.matchesSingle(tokens[tokenIdx]!)) tokenIdx -= 1;
  }
  return tokenIdx < 0;
}

function installFakeDom() {
  const html = new FakeHtmlElement('html');
  const body = new FakeHtmlElement('body');
  html.append(body);
  const fakeDoc = {
    documentElement: html,
    body,
    activeElement: body as unknown,
    querySelector: (selector: string) => body.querySelector(selector),
    querySelectorAll: (selector: string) => body.querySelectorAll(selector),
  };
  const fakeWin = {
    getComputedStyle: (el: FakeHtmlElement) => el.computedStyle,
  };
  vi.stubGlobal('HTMLElement', FakeHtmlElement);
  vi.stubGlobal('document', fakeDoc);
  vi.stubGlobal('window', fakeWin);
  return { body, doc: fakeDoc, win: fakeWin };
}

function buildWorkspaceDom(body: FakeHtmlElement, opts: {
  sidebarInert?: boolean;
  sidebarCollapsed?: boolean;
  isMobile?: boolean;
  pluginStage?: boolean;
  childSession?: boolean;
  activeStage?: 'native' | 'remote';
  includeComposer?: boolean;
} = {}) {
  const sidebar = new FakeHtmlElement('aside', {
    id: 'osmat-remote-sidebar',
    ...(opts.sidebarInert ? { inert: '', 'aria-hidden': 'true' } : {}),
  });
  const sidebarSettingsBtn = new FakeHtmlElement('button', { class: 'sidebar-settings-btn' });
  sidebar.append(sidebarSettingsBtn);

  const main = new FakeHtmlElement('main', { id: 'osmat-main-content', tabindex: '-1' });
  const header = new FakeHtmlElement('header');
  const mobileMenuBtn = new FakeHtmlElement('button', { class: 'mobile-menu-btn' });
  const expandBtn = new FakeHtmlElement('button', { class: 'expand-btn' });
  const headerBackBtn = new FakeHtmlElement('button', { class: 'header-back-btn' });
  if (opts.pluginStage || opts.childSession) header.append(headerBackBtn);
  else if (opts.isMobile) header.append(mobileMenuBtn);
  else if (opts.sidebarCollapsed) header.append(expandBtn);
  main.append(header);

  const remoteActive = opts.activeStage === 'remote';
  const remotePane = new FakeHtmlElement('div', {
    class: remoteActive ? 'osmat-stage-pane' : 'osmat-stage-pane is-cached-hidden',
    ...(!remoteActive ? { inert: '', 'aria-hidden': 'true' } : {}),
  });
  const remoteTextarea = new FakeHtmlElement('textarea', { id: 'ah-remote-prompt' });
  if (opts.includeComposer !== false) remotePane.append(remoteTextarea);

  const nativeActive = !remoteActive && !opts.pluginStage;
  const nativePane = new FakeHtmlElement('div', {
    class: nativeActive ? 'osmat-stage-pane' : 'osmat-stage-pane is-cached-hidden',
    ...(!nativeActive ? { inert: '', 'aria-hidden': 'true' } : {}),
  });
  const nativeTextarea = new FakeHtmlElement('textarea', { id: 'osmat-remote-prompt' });
  if (opts.includeComposer !== false) nativePane.append(nativeTextarea);

  main.append(remotePane, nativePane);
  body.append(sidebar, main);

  return {
    sidebar,
    sidebarSettingsBtn,
    main,
    mobileMenuBtn,
    expandBtn,
    headerBackBtn,
    remotePane,
    remoteTextarea,
    nativePane,
    nativeTextarea,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('restoreFocusTarget helpers', () => {
  it('validates focusability against connectivity, body, disabled, hidden style, and blocked ancestors', () => {
    const { body } = installFakeDom();
    const okBtn = new FakeHtmlElement('button');
    const disabledBtn = new FakeHtmlElement('button', { disabled: '' });
    const ariaDisabledBtn = new FakeHtmlElement('button', { 'aria-disabled': 'true' });
    const displayNoneBtn = new FakeHtmlElement('button');
    displayNoneBtn.computedStyle = { display: 'none', visibility: 'visible' };
    const visibilityHiddenBtn = new FakeHtmlElement('button');
    visibilityHiddenBtn.computedStyle = { display: 'block', visibility: 'hidden' };

    const inertWrap = new FakeHtmlElement('div', { inert: '' });
    const inertBtn = new FakeHtmlElement('button');
    inertWrap.append(inertBtn);

    const ariaHiddenWrap = new FakeHtmlElement('div', { 'aria-hidden': 'true' });
    const ariaHiddenBtn = new FakeHtmlElement('button');
    ariaHiddenWrap.append(ariaHiddenBtn);

    const hiddenWrap = new FakeHtmlElement('div', { hidden: '' });
    const hiddenBtn = new FakeHtmlElement('button');
    hiddenWrap.append(hiddenBtn);

    const cachedWrap = new FakeHtmlElement('div', { class: 'osmat-stage-pane is-cached-hidden' });
    const cachedBtn = new FakeHtmlElement('button');
    cachedWrap.append(cachedBtn);

    const detachedBtn = new FakeHtmlElement('button');
    detachedBtn.isConnected = false;

    body.append(okBtn, disabledBtn, ariaDisabledBtn, displayNoneBtn, visibilityHiddenBtn, inertWrap, ariaHiddenWrap, hiddenWrap, cachedWrap);

    expect(isFocusableReturnTarget(okBtn)).toBe(true);
    expect(isFocusableReturnTarget(body)).toBe(false);
    expect(isFocusableReturnTarget(null)).toBe(false);
    expect(isFocusableReturnTarget(detachedBtn)).toBe(false);
    expect(isFocusableReturnTarget(disabledBtn)).toBe(false);
    expect(isFocusableReturnTarget(ariaDisabledBtn)).toBe(false);
    expect(isFocusableReturnTarget(displayNoneBtn)).toBe(false);
    expect(isFocusableReturnTarget(visibilityHiddenBtn)).toBe(false);
    expect(isFocusableReturnTarget(inertBtn)).toBe(false);
    expect(isFocusableReturnTarget(ariaHiddenBtn)).toBe(false);
    expect(isFocusableReturnTarget(hiddenBtn)).toBe(false);
    expect(isFocusableReturnTarget(cachedBtn)).toBe(false);
  });

  it('restores exact focus to persistent desktop opener when still focusable', () => {
    const { body, doc } = installFakeDom();
    const dom = buildWorkspaceDom(body, { isMobile: false, sidebarInert: false });

    const focused = restoreFocusWithFallback(dom.sidebarSettingsBtn as unknown as HTMLElement, { isMobile: false });
    expect(focused).toBe(dom.sidebarSettingsBtn);
    expect(doc.activeElement).toBe(dom.sidebarSettingsBtn);
    expect(dom.sidebarSettingsBtn.focusCalls).toEqual([{ preventScroll: true }]);
  });

  it('falls back to active-stage desktop composer textarea when Command Palette opener is detached or null', () => {
    const { body, doc } = installFakeDom();
    const dom = buildWorkspaceDom(body, { isMobile: false });

    const paletteTrigger = new FakeHtmlElement('button', { class: 'cmdk-item' });
    body.append(paletteTrigger);
    paletteTrigger.detach();

    const focused = restoreFocusWithFallback(paletteTrigger as unknown as HTMLElement, { isMobile: false });
    expect(focused).toBe(dom.nativeTextarea);
    expect(doc.activeElement).toBe(dom.nativeTextarea);

    doc.activeElement = body;
    const focusedFromNull = restoreFocusWithFallback(null, { isMobile: false });
    expect(focusedFromNull).toBe(dom.nativeTextarea);
    expect(doc.activeElement).toBe(dom.nativeTextarea);
  });

  it('falls back from inert mobile #osmat-remote-sidebar opener to .mobile-menu-btn and collapsed desktop sidebar to .expand-btn', () => {
    const { body, doc } = installFakeDom();
    const mobileDom = buildWorkspaceDom(body, { isMobile: true, sidebarInert: true });

    const mobileTarget = restoreFocusWithFallback(mobileDom.sidebarSettingsBtn as unknown as HTMLElement, { isMobile: true });
    expect(mobileTarget).toBe(mobileDom.mobileMenuBtn);
    expect(doc.activeElement).toBe(mobileDom.mobileMenuBtn);

    const { body: desktopBody, doc: desktopDoc } = installFakeDom();
    const desktopDom = buildWorkspaceDom(desktopBody, { isMobile: false, sidebarInert: true, sidebarCollapsed: true });

    const desktopTarget = restoreFocusWithFallback(desktopDom.sidebarSettingsBtn as unknown as HTMLElement, { isMobile: false });
    expect(desktopTarget).toBe(desktopDom.expandBtn);
    expect(desktopDoc.activeElement).toBe(desktopDom.expandBtn);
  });

  it('falls back deterministically when .welcome-gateway-banner opener unmounts', () => {
    // Desktop with composer -> composer textarea
    const { body: dBody } = installFakeDom();
    const dDom = buildWorkspaceDom(dBody, { isMobile: false });
    const bannerBtn = new FakeHtmlElement('button', { class: 'welcome-gateway-banner-btn' });
    dBody.append(bannerBtn);
    bannerBtn.detach();
    expect(resolveSettingsCloseFocusTarget(bannerBtn as unknown as HTMLElement, { isMobile: false })).toBe(dDom.nativeTextarea);

    // Mobile plugin stage (no .mobile-menu-btn, no active composer) -> .header-back-btn
    const { body: mBody } = installFakeDom();
    const mDom = buildWorkspaceDom(mBody, { isMobile: true, pluginStage: true, includeComposer: false });
    expect(resolveSettingsCloseFocusTarget(bannerBtn as unknown as HTMLElement, { isMobile: true })).toBe(mDom.headerBackBtn);

    // Last resort when no buttons or composer exist -> #osmat-main-content
    const { body: minBody } = installFakeDom();
    const minDom = buildWorkspaceDom(minBody, { isMobile: false, sidebarInert: true, includeComposer: false });
    expect(resolveSettingsCloseFocusTarget(bannerBtn as unknown as HTMLElement, { isMobile: false })).toBe(minDom.main);
  });

  it('returns to the parent navigation button instead of the mobile child session keyboard', () => {
    const { body, doc } = installFakeDom();
    const dom = buildWorkspaceDom(body, { isMobile: true, childSession: true, activeStage: 'remote' });
    restoreFocusWithFallback(null, { isMobile: true });
    expect(dom.remoteTextarea.focusCalls).toHaveLength(0);
    expect(doc.activeElement).toBe(dom.headerBackBtn);
  });

  it('skips cached hidden native stage and focuses active remote AgentHub composer textarea', () => {
    const { body, doc } = installFakeDom();
    const dom = buildWorkspaceDom(body, { isMobile: false, activeStage: 'remote' });

    const focused = restoreFocusWithFallback(null, { isMobile: false });
    expect(focused).toBe(dom.remoteTextarea);
    expect(doc.activeElement).toBe(dom.remoteTextarea);
    expect(dom.nativeTextarea.focusCalls).toHaveLength(0);
  });

  it('does not steal focus when another overlay or dialog already owns document.activeElement outside Settings', () => {
    const { body, doc } = installFakeDom();
    const dom = buildWorkspaceDom(body, { isMobile: false });
    const settingsContainer = new FakeHtmlElement('div', { class: 'ht-settings-page' });
    const shortcutsDialogBtn = new FakeHtmlElement('button', { class: 'shortcuts-close-btn' });
    body.append(settingsContainer, shortcutsDialogBtn);

    doc.activeElement = shortcutsDialogBtn;
    const result = restoreFocusWithFallback(dom.sidebarSettingsBtn as unknown as HTMLElement, {
      isMobile: false,
      container: settingsContainer as unknown as HTMLElement,
    });
    expect(result).toBeNull();
    expect(doc.activeElement).toBe(shortcutsDialogBtn);
    expect(dom.sidebarSettingsBtn.focusCalls).toHaveLength(0);
    expect(dom.nativeTextarea.focusCalls).toHaveLength(0);
  });
});

describe('OsmatSettingsPage close focus integration', () => {
  it('runs fallback focus restoration on close even when prevFocusRef was null or inert', async () => {
    vi.resetModules();
    const { body, doc } = installFakeDom();
    const dom = buildWorkspaceDom(body, { isMobile: true, sidebarInert: true });
    let rafId = 0;
    const rafQueue = new Map<number, () => void>();
    vi.stubGlobal('window', {
      getComputedStyle: (el: FakeHtmlElement) => el.computedStyle,
      requestAnimationFrame: (cb: () => void) => {
        const id = ++rafId;
        rafQueue.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id: number) => {
        rafQueue.delete(id);
      },
    });

    const refs: Array<{ current: unknown }> = [];
    const states: Array<{ value: unknown }> = [];
    const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
    const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
    let pendingEffects: Array<() => void> = [];
    let refIdx = 0;
    let stateIdx = 0;
    let memoIdx = 0;
    let effectIdx = 0;
    let idIdx = 0;

    vi.doMock('react-dom', async () => {
      const actual = await vi.importActual<typeof import('react-dom')>('react-dom');
      return { ...actual, createPortal: (children: ReactNode) => children };
    });
    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        memo: <T,>(comp: T) => comp,
        useId: () => `:settings-close-${idIdx++}:`,
        useRef: <T,>(init: T) => {
          const idx = refIdx++;
          if (!refs[idx]) refs[idx] = { current: init };
          return refs[idx];
        },
        useState: <T,>(init: T | (() => T)) => {
          const idx = stateIdx++;
          if (!states[idx]) states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
          return [
            states[idx]!.value as T,
            (next: T | ((prev: T) => T)) => {
              states[idx]!.value = typeof next === 'function' ? (next as (p: T) => T)(states[idx]!.value as T) : next;
            },
          ] as const;
        },
        useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
          const idx = memoIdx++;
          const prev = memos[idx];
          const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
          if (changed) memos[idx] = { deps, value: factory() };
          return memos[idx]!.value as T;
        },
        useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
        useEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
          const idx = effectIdx++;
          const prev = effects[idx];
          const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
          if (changed) {
            pendingEffects.push(() => {
              prev?.cleanup?.();
              effects[idx] = { deps, cleanup: fn() };
            });
          }
        },
        useLayoutEffect: () => {},
      };
    });
    vi.doMock('../src/i18n/messages', () => ({
      useI18n: () => ({ locale: 'zh' as OsmatLocale, t: MESSAGES.zh, setLocale: () => {} }),
    }));
    vi.doMock('../src/lib/platformGateway', async () => {
      const actual = await vi.importActual<typeof import('../src/lib/platformGateway')>('../src/lib/platformGateway');
      return { ...actual, usePlatformGateway: () => ({ account: null }) };
    });

    const { OsmatSettingsPage } = await import('../src/components/OsmatSettingsPage');
    const store = {
      settingsOpen: true,
      setSettingsOpen: vi.fn(),
      connectionMode: 'server-hub',
      connectionLabel: '本机控制面',
      hostCapabilities: { platform: 'android' },
      settings: { hasAgentHubAuth: false, agentHubBaseUrl: '' },
      serverVersion: '2.11.7',
      pushToast: vi.fn(),
    } as unknown as OsmatProductStore;

    const renderPage = (open: boolean) => {
      refIdx = 0;
      stateIdx = 0;
      memoIdx = 0;
      effectIdx = 0;
      idIdx = 0;
      pendingEffects = [];
      (OsmatSettingsPage as unknown as (p: Record<string, unknown>) => ReactElement)({
        open,
        store,
        isMobile: true,
        inTauriHost: false,
        themeMode: 'light',
        onThemeModeChange: vi.fn(),
        prefs: DEFAULT_UI_PREFS,
        updateUiPrefs: vi.fn(),
        resetAppearance: vi.fn(async () => {}),
        customMediaObjectUrl: '',
        setCustomMediaObjectUrl: vi.fn(),
      });
      for (const eff of pendingEffects) eff();
      const callbacks = Array.from(rafQueue.values());
      rafQueue.clear();
      for (const cb of callbacks) cb();
    };

    // Open with activeElement = null (simulating unmounted Command Palette)
    doc.activeElement = null;
    renderPage(true);
    // Close -> should still run fallback and focus .mobile-menu-btn
    doc.activeElement = body;
    renderPage(false);
    expect(doc.activeElement).toBe(dom.mobileMenuBtn);
    expect(dom.mobileMenuBtn.focusCalls).toHaveLength(1);
  });
});
