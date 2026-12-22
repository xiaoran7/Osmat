/**
 * Unit tests for shared accessibility hooks & helpers (`useAccessibilityWidgets.ts`),
 * SegmentedControl / ZeroShiftTabs ARIA panel wiring, and dialog/menu/tablist contracts.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SegmentedControl, ZeroShiftTabs } from '../src/components/Primitives';
import {
  acquireBackgroundInert,
  getFocusableElements,
  getMenuItems,
  handleDialogFocusTrapKeyDown,
  handleMenuKeyDown,
  resolveRovingIndex,
} from '../src/utils/useAccessibilityWidgets';

interface FakeDoc {
  body: FakeElement;
  activeElement: FakeElement | null;
}

class FakeElement {
  tagName: string;
  parentElement: FakeElement | null = null;
  children: FakeElement[] = [];
  attrs = new Map<string, string>();
  inert = false;
  hidden = false;
  disabled = false;
  ownerDocument: FakeDoc;
  focusCount = 0;

  constructor(tagName: string, doc: FakeDoc, attrs?: Record<string, string>) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        this.attrs.set(k, v);
      }
    }
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name) || (name === 'disabled' && this.disabled);
  }

  contains(node: unknown): boolean {
    if (node === this) return true;
    for (const child of this.children) {
      if (child.contains(node)) return true;
    }
    return false;
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (selector.includes('[inert]') && cur.inert) return cur;
      if (selector.includes('[hidden]') && cur.hidden) return cur;
      if (selector.includes('[aria-hidden="true"]') && cur.getAttribute('aria-hidden') === 'true') return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  focus(): void {
    this.focusCount += 1;
    this.ownerDocument.activeElement = this;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (el: FakeElement) => {
      for (const child of el.children) {
        if (matchesSimpleSelector(child, selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  const role = el.getAttribute('role');
  if (selector.includes('role="menuitem"')) {
    return role === 'menuitem' || role === 'menuitemradio' || role === 'menuitemcheckbox';
  }
  if (el.tagName === 'BUTTON' || el.tagName === 'INPUT' || el.tagName === 'A' || el.tagName === 'CANVAS') {
    if (el.tagName === 'A' && !el.hasAttribute('href')) return false;
    if (el.tagName === 'CANVAS' && el.getAttribute('tabindex') !== '0') return false;
    return true;
  }
  const tabIndex = el.getAttribute('tabindex');
  return tabIndex !== null && tabIndex !== '-1';
}

function createFakeDoc(): FakeDoc {
  const doc = { body: null as unknown as FakeElement, activeElement: null as FakeElement | null };
  doc.body = new FakeElement('body', doc);
  return doc;
}

function createKeyEvent(key: string, opts?: { shiftKey?: boolean; target?: unknown }) {
  let defaultPrevented = false;
  let stopped = false;
  return {
    key,
    shiftKey: Boolean(opts?.shiftKey),
    target: opts?.target ?? null,
    get defaultPrevented() {
      return defaultPrevented;
    },
    get stopped() {
      return stopped;
    },
    preventDefault() {
      defaultPrevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
  };
}

describe('Accessibility Widgets — Dialog Focus Trap, Nested Inert Counting, Roving Tabs & Menus', () => {
  it('traps Tab and Shift+Tab within a dialog container, skips disabled/hidden nodes, and handles Escape', () => {
    const doc = createFakeDoc();
    const dialog = doc.body.appendChild(new FakeElement('div', doc, { role: 'dialog', tabindex: '-1' }));
    const firstBtn = dialog.appendChild(new FakeElement('button', doc));
    const disabledBtn = dialog.appendChild(new FakeElement('button', doc));
    disabledBtn.disabled = true;
    const hiddenInput = dialog.appendChild(new FakeElement('input', doc));
    hiddenInput.hidden = true;
    const lastBtn = dialog.appendChild(new FakeElement('button', doc));

    const focusables = getFocusableElements(dialog as unknown as HTMLElement);
    expect(focusables).toEqual([firstBtn, lastBtn]);

    // Tab from last wraps to first
    lastBtn.focus();
    const tabForward = createKeyEvent('Tab');
    expect(handleDialogFocusTrapKeyDown(tabForward as unknown as KeyboardEvent, dialog as unknown as HTMLElement)).toBe(true);
    expect(tabForward.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(firstBtn);

    // Shift+Tab from first wraps to last
    const tabBack = createKeyEvent('Tab', { shiftKey: true });
    expect(handleDialogFocusTrapKeyDown(tabBack as unknown as KeyboardEvent, dialog as unknown as HTMLElement)).toBe(true);
    expect(tabBack.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(lastBtn);

    // Escape invokes onEscape
    const onEscape = vi.fn();
    const esc = createKeyEvent('Escape');
    expect(handleDialogFocusTrapKeyDown(esc as unknown as KeyboardEvent, dialog as unknown as HTMLElement, { onEscape })).toBe(true);
    expect(esc.defaultPrevented).toBe(true);
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it('keeps focus on container when dialog has no focusable children and honors shouldBypassKeyEvent for RemoteDesktop canvas', () => {
    const doc = createFakeDoc();
    const emptyDialog = doc.body.appendChild(new FakeElement('div', doc, { role: 'dialog', tabindex: '-1' }));
    const tabOnEmpty = createKeyEvent('Tab');
    expect(handleDialogFocusTrapKeyDown(tabOnEmpty as unknown as KeyboardEvent, emptyDialog as unknown as HTMLElement)).toBe(true);
    expect(tabOnEmpty.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(emptyDialog);

    const canvas = emptyDialog.appendChild(new FakeElement('canvas', doc, { tabindex: '0' }));
    canvas.focus();
    const onEscape = vi.fn();
    const canvasTab = createKeyEvent('Tab', { target: canvas });
    const bypassed = handleDialogFocusTrapKeyDown(
      canvasTab as unknown as KeyboardEvent,
      emptyDialog as unknown as HTMLElement,
      {
        onEscape,
        shouldBypassKeyEvent: (ev) => ev.target === (canvas as unknown as EventTarget),
      },
    );
    expect(bypassed).toBe(false);
    expect(canvasTab.defaultPrevented).toBe(false);
    expect(onEscape).not.toHaveBeenCalled();
  });

  it('applies reference-counted inert and aria-hidden for nested sheets and restores pre-existing attributes cleanly', () => {
    const doc = createFakeDoc();
    const appRoot = doc.body.appendChild(new FakeElement('div', doc, { id: 'root' }));
    const preHidden = doc.body.appendChild(new FakeElement('div', doc, { 'aria-hidden': 'false' }));
    const scriptTag = doc.body.appendChild(new FakeElement('script', doc));
    const sheetABackdrop = doc.body.appendChild(new FakeElement('div', doc, { class: 'ht-sheet-backdrop' }));
    const sheetAPanel = sheetABackdrop.appendChild(new FakeElement('div', doc, { role: 'dialog' }));

    const releaseA = acquireBackgroundInert(sheetAPanel as unknown as HTMLElement);
    expect(appRoot.inert).toBe(true);
    expect(appRoot.getAttribute('aria-hidden')).toBe('true');
    expect(preHidden.inert).toBe(true);
    expect(preHidden.getAttribute('aria-hidden')).toBe('true');
    expect(scriptTag.inert).toBe(false);
    expect(sheetABackdrop.inert).toBe(false);

    // Open nested Sheet B on top of Sheet A
    const sheetBBackdrop = doc.body.appendChild(new FakeElement('div', doc, { class: 'ht-sheet-backdrop' }));
    const sheetBPanel = sheetBBackdrop.appendChild(new FakeElement('div', doc, { role: 'dialog' }));
    const releaseB = acquireBackgroundInert(sheetBPanel as unknown as HTMLElement);

    expect(appRoot.inert).toBe(true);
    expect(sheetABackdrop.inert).toBe(true);
    expect(sheetABackdrop.getAttribute('aria-hidden')).toBe('true');
    expect(sheetBBackdrop.inert).toBe(false);

    // Closing Sheet B must un-inert Sheet A while keeping #root inert (refcount 2 -> 1)
    releaseB();
    expect(sheetABackdrop.inert).toBe(false);
    expect(sheetABackdrop.getAttribute('aria-hidden')).toBeNull();
    expect(appRoot.inert).toBe(true);
    expect(appRoot.getAttribute('aria-hidden')).toBe('true');

    // Closing Sheet A releases #root and restores preHidden's original aria-hidden="false"
    releaseA();
    expect(appRoot.inert).toBe(false);
    expect(appRoot.getAttribute('aria-hidden')).toBeNull();
    expect(preHidden.inert).toBe(false);
    expect(preHidden.getAttribute('aria-hidden')).toBe('false');
  });

  it('resolves roving focus indices for horizontal tablists and vertical menus', () => {
    expect(resolveRovingIndex(0, 'ArrowRight', 3, 'horizontal')).toBe(1);
    expect(resolveRovingIndex(2, 'ArrowRight', 3, 'horizontal')).toBe(0);
    expect(resolveRovingIndex(0, 'ArrowLeft', 3, 'horizontal')).toBe(2);
    expect(resolveRovingIndex(1, 'Home', 3, 'horizontal')).toBe(0);
    expect(resolveRovingIndex(1, 'End', 3, 'horizontal')).toBe(2);
    expect(resolveRovingIndex(1, 'ArrowDown', 3, 'horizontal')).toBe(-1);

    expect(resolveRovingIndex(0, 'ArrowDown', 4, 'vertical')).toBe(1);
    expect(resolveRovingIndex(3, 'ArrowDown', 4, 'vertical')).toBe(0);
    expect(resolveRovingIndex(0, 'ArrowUp', 4, 'vertical')).toBe(3);
    expect(resolveRovingIndex(2, 'Home', 4, 'vertical')).toBe(0);
    expect(resolveRovingIndex(2, 'End', 4, 'vertical')).toBe(3);
  });

  it('navigates ARIA menu items with ArrowDown, ArrowUp, Home, End, and dismisses on Escape', () => {
    const doc = createFakeDoc();
    const menu = doc.body.appendChild(new FakeElement('div', doc, { role: 'menu' }));
    const item1 = menu.appendChild(new FakeElement('button', doc, { role: 'menuitem' }));
    const disabledItem = menu.appendChild(new FakeElement('button', doc, { role: 'menuitem' }));
    disabledItem.disabled = true;
    const item2 = menu.appendChild(new FakeElement('button', doc, { role: 'menuitemradio', 'aria-checked': 'true' }));
    const item3 = menu.appendChild(new FakeElement('button', doc, { role: 'menuitemradio', 'aria-checked': 'false' }));

    expect(getMenuItems(menu as unknown as HTMLElement)).toEqual([item1, item2, item3]);

    item1.focus();
    const down = createKeyEvent('ArrowDown');
    expect(handleMenuKeyDown(down as unknown as KeyboardEvent, menu as unknown as HTMLElement)).toBe(true);
    expect(doc.activeElement).toBe(item2);

    const end = createKeyEvent('End');
    expect(handleMenuKeyDown(end as unknown as KeyboardEvent, menu as unknown as HTMLElement)).toBe(true);
    expect(doc.activeElement).toBe(item3);

    const home = createKeyEvent('Home');
    expect(handleMenuKeyDown(home as unknown as KeyboardEvent, menu as unknown as HTMLElement)).toBe(true);
    expect(doc.activeElement).toBe(item1);

    const upWrap = createKeyEvent('ArrowUp');
    expect(handleMenuKeyDown(upWrap as unknown as KeyboardEvent, menu as unknown as HTMLElement)).toBe(true);
    expect(doc.activeElement).toBe(item3);

    const onEscape = vi.fn();
    const esc = createKeyEvent('Escape');
    expect(handleMenuKeyDown(esc as unknown as KeyboardEvent, menu as unknown as HTMLElement, { onEscape })).toBe(true);
    expect(esc.defaultPrevented).toBe(true);
    expect(esc.stopped).toBe(true);
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it('renders SegmentedControl mode="tab" and ZeroShiftTabs with roving tabIndex, aria-controls, and matching tabpanel IDs', () => {
    const segHtml = renderToStaticMarkup(
      createElement(SegmentedControl<'a' | 'b'>, {
        ariaLabel: 'Scope',
        mode: 'tab',
        idPrefix: 'scope',
        getPanelId: (val) => `scope-panel-${val}`,
        options: [
          { value: 'a', label: 'Alpha' },
          { value: 'b', label: 'Beta', badge: '2' },
        ],
        value: 'a',
        onChange: () => {},
      }),
    );
    expect(segHtml).toContain('role="tablist"');
    expect(segHtml).toContain('id="scope-tab-a"');
    expect(segHtml).toContain('aria-controls="scope-panel-a"');
    expect(segHtml).toContain('aria-controls="scope-panel-b"');
    expect(segHtml).toContain('aria-selected="true"');
    expect(segHtml).toContain('tabindex="0"');
    expect(segHtml).toContain('tabindex="-1"');

    const tabsHtml = renderToStaticMarkup(
      createElement(
        ZeroShiftTabs<'one' | 'two'>,
        {
          ariaLabel: 'Demo tabs',
          tabs: [
            { id: 'one', label: 'One' },
            { id: 'two', label: 'Two' },
          ],
          activeTab: 'one',
          onSelect: () => {},
        },
        (tab) => createElement('span', null, `Panel ${tab}`),
      ),
    );
    const controlsMatch = tabsHtml.match(/aria-controls="([^"]+)"/);
    expect(controlsMatch).not.toBeNull();
    expect(tabsHtml).toContain(`id="${controlsMatch![1]}" role="tabpanel"`);
  });

  it('wires shared dialog, tablist, and menu accessibility hooks across all target components', () => {
    const read = (rel: string) => readFileSync(resolve(import.meta.dirname, '..', rel), 'utf8');

    const primitives = read('src/components/Primitives.tsx');
    expect(primitives).toContain('useDialogFocusGuard');
    expect(primitives).toContain('getPanelId');

    const remoteStage = read('src/components/RemoteDesktopStage.tsx');
    expect(remoteStage).toContain('useDialogFocusGuard');
    expect(remoteStage).toContain('shouldBypassKeyEvent');

    for (const file of [
      'src/components/SidebarAgentHubPanel.tsx',
      'src/components/ComposerWorkspaceMenu.tsx',
      'src/components/ContextFilesAndReview.tsx',
    ]) {
      const src = read(file);
      expect(src).toContain('SegmentedControl');
      expect(src).toContain('getPanelId');
      expect(src).toContain('tabpanel');
      expect(src).toContain('aria-labelledby');
    }

    const localActions = read('src/components/LocalSessionActions.tsx');
    expect(localActions).toContain('useMenuKeyboard');

    const remoteControls = read('src/components/ComposerRemoteControls.tsx');
    expect(remoteControls).toContain('useMenuKeyboard');
    expect(remoteControls).toContain("e.key === 'ArrowDown'");
  });
});
