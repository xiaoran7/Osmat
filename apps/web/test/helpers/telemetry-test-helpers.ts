/**
 * Shared HookHarness and React element tree inspection helpers for telemetry behavioral tests.
 * Author: Tanner
 */
import { isValidElement, type ReactNode } from 'react';

export interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: unknown; deps: unknown[] }>;
  memos: Array<{ value: unknown; deps: unknown[] }>;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  stateIdx: number;
  refIdx: number;
  cbIdx: number;
  memoIdx: number;
  effIdx: number;
}

export function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

export function createHarness(): HookHarness {
  return {
    states: [],
    refs: [],
    callbacks: [],
    memos: [],
    effects: [],
    stateIdx: 0,
    refIdx: 0,
    cbIdx: 0,
    memoIdx: 0,
    effIdx: 0,
  };
}

export function resetCursors(h: HookHarness) {
  h.stateIdx = 0;
  h.refIdx = 0;
  h.cbIdx = 0;
  h.memoIdx = 0;
  h.effIdx = 0;
}

export function collectText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (isValidElement(node)) return collectText((node.props as { children?: ReactNode }).children);
  return '';
}

export function findButtonByText(node: ReactNode, label: string): { onClick?: () => void } | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findButtonByText(child, label);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = node.props as { children?: ReactNode; onClick?: () => void };
  if (node.type === 'button' && collectText(props.children).includes(label)) {
    return props;
  }
  return findButtonByText(props.children, label);
}

export function findElement(
  node: ReactNode,
  predicate: (el: { type: unknown; props: Record<string, unknown> }) => boolean,
): { type: unknown; props: Record<string, unknown> } | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = node.props as Record<string, unknown>;
  if (predicate({ type: node.type, props })) return { type: node.type, props };
  return findElement(props.children as ReactNode, predicate);
}

export function createResumeEnv() {
  const docListeners = new Map<string, Set<() => void>>();
  const winListeners = new Map<string, Set<() => void>>();
  const fakeDoc = {
    visibilityState: 'visible' as 'visible' | 'hidden',
    addEventListener: (type: string, fn: () => void) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      docListeners.get(type)?.delete(fn);
    },
  };
  const fakeWin = {
    setTimeout,
    clearTimeout,
    location: new URL('http://localhost/'),
    addEventListener: (type: string, fn: () => void) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      winListeners.get(type)?.delete(fn);
    },
  };
  return { docListeners, winListeners, fakeDoc, fakeWin };
}
