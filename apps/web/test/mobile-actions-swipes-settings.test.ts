/**
 * Osmat — Regression tests for mobile remote assistant compact actions,
 * editable touch-target guards during drawer swipes, and landscape Settings media query parity.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import { I18nProvider } from '../src/i18n/messages';
import type { ConversationItem } from '../src/lib/agenthubRemoteFold';
import type { OsmatProductStore } from '../src/types/product';
import {
  MOBILE_LAYOUT_QUERY,
  attachMobileEdgeSwipeListeners,
  isEditableTouchTarget,
} from '../src/utils/useMobileGesturesAndViewport';

class MockDomElement {
  scrollWidth = 0;
  clientWidth = 0;
  parentElement: MockDomElement | null = null;
  isContentEditable = false;
  private readonly attrs: Map<string, string>;

  constructor(
    public readonly tagName: string,
    attrs: Record<string, string> = {},
    parent: MockDomElement | null = null,
    isContentEditable = false,
  ) {
    this.attrs = new Map(Object.entries(attrs).map(([k, v]) => [k.toLowerCase(), v]));
    this.parentElement = parent;
    this.isContentEditable = isContentEditable;
  }

  getAttribute(name: string): string | null {
    const key = name.toLowerCase();
    return this.attrs.has(key) ? this.attrs.get(key)! : null;
  }

  private matchesSimpleSelector(selector: string): boolean {
    const parts = selector.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const tag = this.tagName.toLowerCase();
    for (const part of parts) {
      if (part === '[contenteditable]' && this.attrs.has('contenteditable')) return true;
      if (part === tag) return true;
    }
    return false;
  }

  closest(selector: string): MockDomElement | null {
    let cur: MockDomElement | null = this;
    while (cur) {
      if (cur.matchesSimpleSelector(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
}

describe('@osmat/web mobile remote actions, swipe guards & landscape Settings parity', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalDocument = (globalThis as { document?: unknown }).document;
  const originalElement = (globalThis as { Element?: unknown }).Element;

  afterEach(() => {
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
    if (originalElement === undefined) delete (globalThis as { Element?: unknown }).Element;
    else (globalThis as { Element?: unknown }).Element = originalElement;
    vi.restoreAllMocks();
  });

  it('passes compact={isMobile} to remote assistant MessageActionRow while preserving desktop inline actions', () => {
    const assistantItem: ConversationItem = {
      id: 'remote-asst-1',
      kind: 'assistant',
      text: 'Hello from remote assistant',
      timestamp: '2026-12-25T10:00:00Z',
    };

    const renderCard = (isMobile: boolean) =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'zh', setLocale: () => {} },
          createElement(AgentHubMessageCard, {
            item: assistantItem,
            agent: 'codex',
            runnerLabel: 'Mac Studio',
            timestampLabel: '10:00',
            isMobile,
            isEn: false,
            showFooterActions: true,
            onQuote: () => {},
            onRetryPrompt: () => {},
          }),
        ),
      );

    const mobileHtml = renderCard(true);
    expect(mobileHtml).toContain('class="message-footer"');
    expect(mobileHtml).toContain('aria-label="更多消息操作"');
    expect(mobileHtml).not.toContain('aria-label="复制回复"');
    expect(mobileHtml).not.toContain('aria-label="引用"');

    const desktopHtml = renderCard(false);
    expect(desktopHtml).toContain('class="message-footer"');
    expect(desktopHtml).toContain('aria-label="复制回复"');
    expect(desktopHtml).toContain('aria-label="引用"');
    expect(desktopHtml).toContain('aria-label="更多消息操作"');
  });

  it('detects editable touch targets accurately and guards against non-Element and contenteditable="false" descendants', () => {
    (globalThis as { Element?: unknown }).Element = MockDomElement;

    const input = new MockDomElement('INPUT');
    const textarea = new MockDomElement('TEXTAREA');
    const select = new MockDomElement('SELECT');
    const optionInSelect = new MockDomElement('OPTION', {}, select);
    const editableTrue = new MockDomElement('DIV', { contenteditable: 'true' });
    const editableEmpty = new MockDomElement('DIV', { contenteditable: '' });
    const editablePlaintext = new MockDomElement('DIV', { contenteditable: 'plaintext-only' });
    const editableChild = new MockDomElement('SPAN', {}, editableTrue);
    const editableInherit = new MockDomElement('DIV', { contenteditable: 'inherit' }, editableTrue);
    const readonlyIsland = new MockDomElement('DIV', { contenteditable: 'false' }, editableTrue);
    const readonlyChild = new MockDomElement('SPAN', {}, readonlyIsland);
    const button = new MockDomElement('BUTTON');
    const link = new MockDomElement('A');
    const listItem = new MockDomElement('LI');

    expect(isEditableTouchTarget(input as unknown as EventTarget)).toBe(true);
    expect(isEditableTouchTarget(textarea as unknown as EventTarget)).toBe(true);
    expect(isEditableTouchTarget(select as unknown as EventTarget)).toBe(true);
    expect(isEditableTouchTarget(optionInSelect as unknown as EventTarget)).toBe(true);
    expect(isEditableTouchTarget(editableTrue as unknown as EventTarget)).toBe(true);
    expect(isEditableTouchTarget(editableEmpty as unknown as EventTarget)).toBe(true);
    expect(isEditableTouchTarget(editablePlaintext as unknown as EventTarget)).toBe(true);
    expect(isEditableTouchTarget(editableChild as unknown as EventTarget)).toBe(true);
    expect(isEditableTouchTarget(editableInherit as unknown as EventTarget)).toBe(true);

    expect(isEditableTouchTarget(readonlyIsland as unknown as EventTarget)).toBe(false);
    expect(isEditableTouchTarget(readonlyChild as unknown as EventTarget)).toBe(false);
    expect(isEditableTouchTarget(button as unknown as EventTarget)).toBe(false);
    expect(isEditableTouchTarget(link as unknown as EventTarget)).toBe(false);
    expect(isEditableTouchTarget(listItem as unknown as EventTarget)).toBe(false);
    expect(isEditableTouchTarget(null)).toBe(false);
    expect(isEditableTouchTarget({} as unknown as EventTarget)).toBe(false);
  });

  it('ignores drawer swipes started on editable controls while preserving swipes over buttons, links, and list items', () => {
    (globalThis as { Element?: unknown }).Element = MockDomElement;
    (globalThis as { document?: unknown }).document = { body: null, documentElement: null };

    const haptics: string[] = [];
    const listeners = new Map<string, Set<EventListener>>();
    const mockWin = {
      innerWidth: 390,
      OsmatAndroidBridge: { performHaptic: (kind: string) => haptics.push(kind) },
      addEventListener: (type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
    };
    (globalThis as { window?: unknown }).window = mockWin;

    const state = {
      drawerOpen: true,
      rightSidebarOpen: false,
      rightSidebarTab: 'overview' as const,
      settingsOpen: false,
      commandPaletteOpen: false,
      checkpointsModalOpen: false,
    };
    const store = {
      get drawerOpen() { return state.drawerOpen; },
      get rightSidebarOpen() { return state.rightSidebarOpen; },
      get rightSidebarTab() { return state.rightSidebarTab; },
      get settingsOpen() { return state.settingsOpen; },
      get commandPaletteOpen() { return state.commandPaletteOpen; },
      get checkpointsModalOpen() { return state.checkpointsModalOpen; },
      setDrawerOpen: (open: boolean) => { state.drawerOpen = open; },
      setRightSidebarOpen: (open: boolean) => { state.rightSidebarOpen = open; },
      openContextSidebar: () => { state.rightSidebarOpen = true; },
    } as unknown as OsmatProductStore;

    const emit = (type: string, event: Record<string, unknown>) => {
      for (const fn of listeners.get(type) ?? []) (fn as (e: unknown) => void)(event);
    };
    const swipe = (x1: number, y1: number, x2: number, y2: number, target: EventTarget | null) => {
      emit('touchstart', { touches: [{ clientX: x1, clientY: y1 }], timeStamp: 100, target });
      emit('touchmove', { touches: [{ clientX: (x1 + x2) / 2, clientY: (y1 + y2) / 2 }], timeStamp: 120, target });
      emit('touchend', { changedTouches: [{ clientX: x2, clientY: y2 }], timeStamp: 140, target });
    };

    const detach = attachMobileEdgeSwipeListeners(
      () => store,
      mockWin as unknown as Pick<Window, 'innerWidth' | 'addEventListener' | 'removeEventListener'>,
    );
    try {
      const editableRoot = new MockDomElement('DIV', { contenteditable: 'true' });
      const editableTargets = [
        new MockDomElement('INPUT'),
        new MockDomElement('TEXTAREA'),
        new MockDomElement('SELECT'),
        new MockDomElement('SPAN', {}, editableRoot),
      ];
      for (const target of editableTargets) {
        state.drawerOpen = true;
        swipe(220, 300, 70, 304, target as unknown as EventTarget);
        expect(state.drawerOpen).toBe(true);

        state.drawerOpen = false;
        state.rightSidebarOpen = true;
        swipe(140, 300, 290, 304, target as unknown as EventTarget);
        expect(state.rightSidebarOpen).toBe(true);
      }

      // Edge-open swipe starting on an editable field near the left edge is also ignored
      state.drawerOpen = false;
      state.rightSidebarOpen = false;
      swipe(10, 300, 150, 304, new MockDomElement('TEXTAREA') as unknown as EventTarget);
      expect(state.drawerOpen).toBe(false);
      expect(haptics).toEqual([]);

      // Buttons, links, list items, non-Element targets, and contenteditable="false" descendants still close the drawer
      const readonlyIsland = new MockDomElement('DIV', { contenteditable: 'false' }, editableRoot);
      const nonEditableTargets: Array<EventTarget | null> = [
        new MockDomElement('BUTTON') as unknown as EventTarget,
        new MockDomElement('A') as unknown as EventTarget,
        new MockDomElement('LI') as unknown as EventTarget,
        new MockDomElement('SPAN', {}, readonlyIsland) as unknown as EventTarget,
        null,
      ];
      for (const target of nonEditableTargets) {
        state.drawerOpen = true;
        swipe(220, 300, 70, 304, target);
        expect(state.drawerOpen).toBe(false);
      }
      expect(haptics).toHaveLength(nonEditableTargets.length);
    } finally {
      detach();
    }
  });

  it('aligns settings mobile media queries with MOBILE_LAYOUT_QUERY for landscape phones', () => {
    const readMediaBlock = (relPath: string, selector: string) => {
      const cssPath = resolve(import.meta.dirname, relPath);
      const css = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      return Array.from(css.matchAll(/@media\s+([^{]+)\{([\s\S]*?\n\})/g)).find((m) =>
        m[2].includes(selector),
      );
    };

    const detailMedia = readMediaBlock('../src/styles/remote-modals.css', '.settings-md-detail');
    expect(detailMedia).toBeDefined();
    expect(detailMedia![1].trim().replace(/\s+/g, ' ')).toBe(MOBILE_LAYOUT_QUERY);
    expect(detailMedia![2]).toContain('padding:');
    expect(detailMedia![2]).not.toMatch(/!\s*important/i);

    const twoColMedia = readMediaBlock('../src/styles/settings-page.css', '.settings-two-col');
    expect(twoColMedia).toBeDefined();
    expect(twoColMedia![1].trim().replace(/\s+/g, ' ')).toBe(MOBILE_LAYOUT_QUERY);
    expect(twoColMedia![2]).toContain('grid-template-columns: 1fr');
    expect(twoColMedia![2]).not.toMatch(/!\s*important/i);
  });
});
