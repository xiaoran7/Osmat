/**
 * StrictMode Regression Tests for URL Hash/Query Token Reading & Effect-Driven Scrubbing
 * (`url-hash-token-strictmode.test.ts`).
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type StrictHookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
  strictDoubleInit: boolean;
};

let activeHarness: StrictHookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createStrictHookHarness(strictDoubleInit = true): StrictHookHarness {
  return {
    cursor: 0,
    states: [],
    refs: [],
    memos: [],
    effects: [],
    pendingEffects: [],
    strictDoubleInit,
  };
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
        if (typeof initial === 'function') {
          const fn = initial as () => T;
          // Mirror React <StrictMode> double invocation of lazy useState initializers.
          let value = fn();
          if (h.strictDoubleInit) value = fn();
          h.states[idx] = value;
        } else {
          h.states[idx] = initial;
        }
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
  };
});

import {
  consumeUrlHashToken,
  readUrlHashToken,
  scrubUrlHashToken,
} from '../src/lib/platformGateway';
import { VerifyEmailView } from '../src/components/PlatformVerifyEmailView';
import { ResetPasswordView } from '../src/components/PlatformGatewayShell';

function renderWithoutEffects<P>(
  Component: (props: P) => ReactElement,
  props: P,
  harness: StrictHookHarness,
): ReactElement {
  harness.cursor = 0;
  harness.pendingEffects = [];
  activeHarness = harness;
  try {
    return Component(props);
  } finally {
    activeHarness = null;
  }
}

function flushEffects(harness: StrictHookHarness): void {
  const pending = harness.pendingEffects.slice();
  harness.pendingEffects = [];
  for (const eff of pending) {
    const prev = harness.effects[eff.index];
    if (!prev || !eff.deps || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      const cleanup = eff.create();
      harness.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
}

function unmountHarness(harness: StrictHookHarness): void {
  for (const eff of harness.effects) {
    eff?.cleanup?.();
  }
  harness.effects = [];
  harness.pendingEffects = [];
}

function createMutableWindow(url: string) {
  const parsed = new URL(url, 'https://platform.example.invalid');
  const location = {
    pathname: parsed.pathname,
    search: parsed.search,
    hash: parsed.hash,
  };
  const replaceState = vi.fn((_data: unknown, _unused: string, nextUrl?: string | URL | null) => {
    if (typeof nextUrl === 'string') {
      const updated = new URL(nextUrl, 'https://platform.example.invalid');
      location.pathname = updated.pathname;
      location.search = updated.search;
      location.hash = updated.hash;
    }
  });
  return { location, history: { replaceState }, replaceState };
}

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) findElements(item, predicate, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if ('type' in el && 'props' in el && el.props) {
    if (predicate(el)) out.push(el);
    if (el.props.children !== undefined) findElements(el.props.children, predicate, out);
  }
  return out;
}

describe('URL hash/query token read and scrub helpers', () => {
  const token43 = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde';

  afterEach(() => {
    activeHarness = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('readUrlHashToken is pure and returns the 43-character token across repeated StrictMode calls', () => {
    const win = createMutableWindow(`/verify-email?utm=mail#token=${token43}`);
    vi.stubGlobal('window', { location: win.location, history: win.history });

    expect(readUrlHashToken()).toBe(token43);
    expect(readUrlHashToken()).toBe(token43);
    expect(win.replaceState).not.toHaveBeenCalled();
    expect(win.location.hash).toBe(`#token=${token43}`);
  });

  it('scrubUrlHashToken strips hash and token query param while preserving unrelated query params', () => {
    const win = createMutableWindow(`/reset-password?utm=mail&token=${token43}&lang=zh#token=${token43}`);
    vi.stubGlobal('window', { location: win.location, history: win.history });

    scrubUrlHashToken();

    expect(win.replaceState).toHaveBeenCalledTimes(1);
    expect(win.replaceState).toHaveBeenCalledWith(null, '', '/reset-password?utm=mail&lang=zh');
    expect(win.location.hash).toBe('');
    expect(win.location.search).toBe('?utm=mail&lang=zh');

    // Second call after scrub is a no-op
    scrubUrlHashToken();
    expect(win.replaceState).toHaveBeenCalledTimes(1);
  });

  it('scrubUrlHashToken skips replaceState when neither hash nor token query param exists', () => {
    const win = createMutableWindow('/verify-email?utm=mail');
    vi.stubGlobal('window', { location: win.location, history: win.history });

    scrubUrlHashToken();

    expect(win.replaceState).not.toHaveBeenCalled();
    expect(win.location.search).toBe('?utm=mail');
  });

  it('scrubUrlHashToken tolerates history.replaceState throwing in restricted frames', () => {
    const replaceState = vi.fn(() => {
      throw new DOMException('Blocked in sandboxed frame', 'SecurityError');
    });
    vi.stubGlobal('window', {
      location: { pathname: '/verify-email', search: `?token=${token43}&next=home`, hash: '' },
      history: { replaceState },
    });

    expect(() => scrubUrlHashToken()).not.toThrow();
    expect(replaceState).toHaveBeenCalledWith(null, '', '/verify-email?next=home');
  });

  it('consumeUrlHashToken delegates to read + scrub for backward compatibility', () => {
    const win = createMutableWindow(`/verify-email?keep=1&token=${token43}`);
    vi.stubGlobal('window', { location: win.location, history: win.history });

    expect(consumeUrlHashToken()).toBe(token43);
    expect(win.replaceState).toHaveBeenCalledWith(null, '', '/verify-email?keep=1');
    expect(win.location.search).toBe('?keep=1');
  });
});

describe('VerifyEmailView and ResetPasswordView StrictMode token preservation', () => {
  const token43 = 'ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210_-12345';

  afterEach(() => {
    activeHarness = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('VerifyEmailView keeps the 43-char token across StrictMode double useState init and scrubs in useEffect', () => {
    const win = createMutableWindow(`/verify-email?ref=email#token=${token43}`);
    vi.stubGlobal('window', { location: win.location, history: win.history });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(JSON.stringify({
        user: {
          user_id: 'u1',
          email: 'tanner@example.com',
          display_name: 'Tanner',
          role: 'admin',
          email_verified: true,
          avatar_data_url: null,
        },
        workspace: null,
        workspaces: [],
        session_id: 's1',
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const harness = createStrictHookHarness(true);
    const props = {
      locale: 'en' as const,
      onToggleLocale: () => {},
      themeMode: 'light' as const,
      onToggleTheme: () => {},
    };

    renderWithoutEffects(VerifyEmailView, props, harness);
    // Render phase must stay pure: no history mutation yet, token preserved after double init
    expect(win.replaceState).not.toHaveBeenCalled();
    expect(harness.states[0]).toBe(token43);
    expect(harness.states[1]).toEqual({ status: 'checking', retrying: false });

    flushEffects(harness);
    expect(win.replaceState).toHaveBeenCalledWith(null, '', '/verify-email?ref=email');
    expect(win.location.hash).toBe('');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ token: token43 });

    unmountHarness(harness);
  });

  it('ResetPasswordView keeps the 43-char token across StrictMode double useState init and scrubs in useEffect', () => {
    const win = createMutableWindow(`/reset-password?from=link&token=${token43}`);
    vi.stubGlobal('window', { location: win.location, history: win.history });

    const harness = createStrictHookHarness(true);
    const props = {
      locale: 'en' as const,
      onToggleLocale: () => {},
      themeMode: 'light' as const,
      onToggleTheme: () => {},
    };

    const tree = renderWithoutEffects(ResetPasswordView, props, harness);
    expect(win.replaceState).not.toHaveBeenCalled();
    expect(harness.states[0]).toBe(token43);
    expect(findElements(tree, (el) => el.type === 'input' && el.props.id === 'osmat-reset-pw')).toHaveLength(1);

    flushEffects(harness);
    expect(win.replaceState).toHaveBeenCalledWith(null, '', '/reset-password?from=link');
    expect(win.location.search).toBe('?from=link');

    unmountHarness(harness);
  });
});
