/**
 * Shared DOM & fixture helpers for sidebar accessibility tests (`a11y-sidebar-test-helpers.ts`).
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import type { LocalSessionStoreActions } from '../src/components/LocalSessionActions';

export type AnyEl = ReactElement<Record<string, unknown>>;

export function collectElements(node: ReactNode, pred: (el: AnyEl) => boolean, out: AnyEl[] = []): AnyEl[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, pred, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as AnyEl;
  if (pred(el)) out.push(el);
  if (el.props && 'children' in el.props) collectElements(el.props.children as ReactNode, pred, out);
  return out;
}

export function findElement(node: ReactNode, pred: (el: AnyEl) => boolean): AnyEl | null {
  return collectElements(node, pred)[0] ?? null;
}

export class FakeNode {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: FakeNode[] = [];
  parent: FakeNode | null = null;
  isConnected = true;
  style: Record<string, string> = {};
  focusCalls = 0;
  constructor(tag: string, attrs: Record<string, string> = {}) {
    this.tagName = tag.toUpperCase();
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
  }
  append(...nodes: FakeNode[]): this {
    for (const n of nodes) {
      n.parent = this;
      this.children.push(n);
    }
    return this;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  contains(target: unknown): boolean {
    if (target === this) return true;
    return this.children.some((c) => c.contains(target));
  }
  closest(selector: string): FakeNode | null {
    let cur: FakeNode | null = this;
    while (cur) {
      if (selector === '[role="tablist"]' && cur.getAttribute('role') === 'tablist') return cur;
      if (selector === '[inert]' && cur.hasAttribute('inert')) return cur;
      if (selector === '.ah-tree-row' && (cur.getAttribute('class') ?? '').includes('ah-tree-row')) return cur;
      if (selector === 'nav' && cur.tagName === 'NAV') return cur;
      cur = cur.parent;
    }
    return null;
  }
  querySelectorAll(selector: string): FakeNode[] {
    const out: FakeNode[] = [];
    const visit = (n: FakeNode) => {
      for (const c of n.children) {
        if (matchesSimpleSelector(c, selector)) out.push(c);
        visit(c);
      }
    };
    visit(this);
    return out;
  }
  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  focus(): void {
    this.focusCalls++;
    if (typeof document !== 'undefined') {
      (document as unknown as { activeElement: unknown }).activeElement = this;
    }
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, bottom: 100, right: 100, width: 100, height: 100 };
  }
}

function matchesSimpleSelector(node: FakeNode, selector: string): boolean {
  return selector.split(',').some((raw) => {
    const s = raw.trim();
    if (s === '[role="menuitem"]:not([disabled])') {
      return node.getAttribute('role') === 'menuitem' && !node.hasAttribute('disabled');
    }
    if (s === '[role="tab"]:not([disabled])') {
      return node.getAttribute('role') === 'tab' && !node.hasAttribute('disabled');
    }
    if (s === '.session-menu-popover') return (node.getAttribute('class') ?? '').includes('session-menu-popover');
    if (s === '.mobile-menu-btn') return (node.getAttribute('class') ?? '').includes('mobile-menu-btn');
    if (s === '.ah-tree-row-main') return (node.getAttribute('class') ?? '').includes('ah-tree-row-main');
    if (s.startsWith('button:not([disabled])')) return node.tagName === 'BUTTON' && !node.hasAttribute('disabled');
    if (s.startsWith('input:not([disabled])')) return node.tagName === 'INPUT' && !node.hasAttribute('disabled');
    return false;
  });
}

export function installFakeDocument(root?: FakeNode) {
  const body = root ?? new FakeNode('body');
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const fakeDoc = {
    body,
    activeElement: body as unknown,
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (type: string, ev: unknown) => {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    },
    querySelector: (selector: string) => body.querySelector(selector),
    querySelectorAll: (selector: string) => body.querySelectorAll(selector),
  };
  vi.stubGlobal('document', fakeDoc);
  return fakeDoc;
}

export function makeLocalSession(overrides: Partial<PersistentChatSession> = {}): PersistentChatSession {
  return {
    sessionId: 'sess-1',
    title: 'Quarterly roadmap',
    agentId: 'codex',
    createdAt: '2026-12-25T00:00:00Z',
    updatedAt: '2026-12-25T00:00:00Z',
    messages: [],
    pinned: false,
    archived: false,
    ...overrides,
  } as PersistentChatSession;
}

export function makeLocalActions(): LocalSessionStoreActions {
  return {
    renameSession: vi.fn(async () => {}),
    togglePinSession: vi.fn(async () => {}),
    exportSessionMarkdown: vi.fn(async () => {}),
    archiveSession: vi.fn(async () => true),
    deleteSession: vi.fn(async () => {}),
  };
}

export function makeKeyEvent(key: string, extra: Record<string, unknown> = {}) {
  return {
    key,
    timeStamp: 1000,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    nativeEvent: { isComposing: false, keyCode: 0 },
    ...extra,
  };
}

export function attachRef(el: AnyEl | null, node: FakeNode): void {
  const ref = el?.props?.ref as { current: unknown } | ((v: unknown) => void) | undefined;
  if (!ref) return;
  if (typeof ref === 'function') ref(node);
  else ref.current = node;
}
