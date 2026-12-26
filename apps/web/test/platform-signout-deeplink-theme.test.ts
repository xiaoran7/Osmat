/**
 * Behavioral regression tests for PlatformGatewayShell sign-out deep-link cleanup
 * and sign-out / auth-expiry theme resynchronization (`platform-signout-deeplink-theme.test.ts`).
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformAccountView } from '../src/lib/platformGateway';

type EffectEntry = {
  deps?: unknown[];
  cleanup?: (() => void) | void;
};

type PendingEffect = {
  index: number;
  create: () => void | (() => void);
  deps?: unknown[];
};

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<EffectEntry | undefined>;
  pendingLayoutEffects: PendingEffect[];
  pendingPassiveEffects: PendingEffect[];
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return {
    cursor: 0,
    states: [],
    refs: [],
    memos: [],
    effects: [],
    pendingLayoutEffects: [],
    pendingPassiveEffects: [],
  };
}

function flushEffects(h: HookHarness, queue: PendingEffect[]): void {
  const items = queue.splice(0, queue.length);
  for (const item of items) {
    const prev = h.effects[item.index];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      prev?.cleanup?.();
      const cleanup = item.create();
      h.effects[item.index] = { deps: item.deps, cleanup };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const entry of h.effects) entry?.cleanup?.();
  h.effects.length = 0;
  h.pendingLayoutEffects.length = 0;
  h.pendingPassiveEffects.length = 0;
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const scheduleEffect = (
    target: 'layout' | 'passive',
    create: () => void | (() => void),
    deps?: unknown[],
  ) => {
    if (!activeHarness) return;
    const idx = activeHarness.cursor++;
    const list = target === 'layout' ? activeHarness.pendingLayoutEffects : activeHarness.pendingPassiveEffects;
    list.push({ index: idx, create, deps });
  };
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      if (!activeHarness) return actual.useState(initial);
      const h = activeHarness;
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      if (!activeHarness) return actual.useRef(initial);
      const idx = activeHarness.cursor++;
      if (!activeHarness.refs[idx]) activeHarness.refs[idx] = { current: initial };
      return activeHarness.refs[idx] as { current: T };
    },
    useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
      if (!activeHarness) return actual.useMemo(factory, deps);
      const idx = activeHarness.cursor++;
      const prev = activeHarness.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        activeHarness.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
      if (!activeHarness) return actual.useCallback(fn, deps ?? []);
      const idx = activeHarness.cursor++;
      const prev = activeHarness.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        activeHarness.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect: (create: () => void | (() => void), deps?: unknown[]) => {
      if (!activeHarness) return;
      scheduleEffect('passive', create, deps);
    },
    useLayoutEffect: (create: () => void | (() => void), deps?: unknown[]) => {
      if (!activeHarness) return;
      scheduleEffect('layout', create, deps);
    },
  };
});

import { IconMoon, IconSun } from '../src/components/Icons';
import { PlatformGatewayShell } from '../src/components/PlatformGatewayShell';
import { AuthTopBar } from '../src/components/PlatformVerifyEmailView';
import { applyOsmatTheme, type OsmatThemeMode } from '../src/components/Primitives';
import {
  OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
  claimWebPushDeepLinkConsumer,
} from '../src/lib/remoteDeepLink';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(key: string) { return store.has(key) ? store.get(key)! : null; },
    key(index: number) { return Array.from(store.keys())[index] ?? null; },
    removeItem(key: string) { store.delete(key); },
    setItem(key: string, value: string) { store.set(key, String(value)); },
  };
}

function makeAccount(userId: string, email: string, workspaceOwnerId: string): PlatformAccountView {
  return {
    user: {
      user_id: userId,
      email,
      display_name: userId,
      status: 'active',
      created_at: '2026-12-01T00:00:00Z',
    },
    subscription: { plan: 'pro', status: 'active' },
    entitlements: {
      max_devices: 5,
      max_concurrent_tasks: 5,
      history_days: 30,
      remote_tasks: true,
      team_members: 3,
    },
    workspace: {
      workspace_owner_id: workspaceOwnerId,
      name: `${userId} Workspace`,
      role: 'owner',
      current: true,
    },
  };
}

function makeFakeWindow(localStorage: Storage, sessionStorage: Storage) {
  const location = { origin: 'https://osmat.example.test', pathname: '/', search: '', hash: '' };
  const history = {
    state: null as unknown,
    replaceState: vi.fn((state: unknown, _title: string, url?: string | URL | null) => {
      history.state = state;
      if (typeof url === 'string') {
        const parsed = new URL(url, location.origin);
        location.pathname = parsed.pathname;
        location.search = parsed.search;
        location.hash = parsed.hash;
      }
    }),
  };
  return {
    localStorage,
    sessionStorage,
    location,
    history,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  };
}

describe('PlatformGatewayShell sign-out deep-link cleanup and theme resync', () => {
  let localStorage: Storage;
  let sessionStorage: Storage;

  beforeEach(() => {
    localStorage = createMemoryStorage();
    sessionStorage = createMemoryStorage();
    vi.stubGlobal('window', makeFakeWindow(localStorage, sessionStorage));
    vi.stubGlobal('localStorage', localStorage);
    vi.stubGlobal('sessionStorage', sessionStorage);
  });

  afterEach(() => {
    activeHarness = null;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('explicit signOut clears runner and session query params while preserving other params/hash and resyncs themeMode for first-click toggle', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    localStorage.setItem('osmat-theme', 'light');
    window.location.search = '?runner=runner-user-a&session=sess-a-1&keep=1';
    window.location.hash = '#section-2';

    const swListeners = new Set<(event: MessageEvent) => void>();
    vi.stubGlobal('navigator', {
      serviceWorker: {
        addEventListener: (_type: string, fn: (event: MessageEvent) => void) => swListeners.add(fn),
        removeEventListener: (_type: string, fn: (event: MessageEvent) => void) => swListeners.delete(fn),
      },
    });

    const userA = makeAccount('user-a', 'a@example.test', 'ws-user-a');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/auth/me')) {
        return new Response(JSON.stringify(userA), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/v1/auth/logout')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    const shellHarness = createHookHarness();
    const renderShell = () => {
      shellHarness.cursor = 0;
      activeHarness = shellHarness;
      const el = PlatformGatewayShell({ children: null });
      flushEffects(shellHarness, shellHarness.pendingLayoutEffects);
      flushEffects(shellHarness, shellHarness.pendingPassiveEffects);
      activeHarness = null;
      return el as {
        props?: {
          value?: { signOut?: () => Promise<void> };
          themeMode?: OsmatThemeMode;
          onToggleTheme?: () => void;
        };
      };
    };

    renderShell();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const authedEl = renderShell();

    // Simulate mounted <App /> claiming Web Push deep-link consumer ownership (#729)
    const releaseConsumer = claimWebPushDeepLinkConsumer();
    try {
      // User switches to dark theme inside <App /> after shell mounted with light theme
      applyOsmatTheme('dark');
      expect(localStorage.getItem('osmat-theme')).toBe('dark');

      await authedEl.props!.value!.signOut!();

      // Deep-link params are scrubbed while unrelated query params and hash remain intact
      expect(window.location.search).toBe('?keep=1');
      expect(window.location.hash).toBe('#section-2');

      // Re-rendered AccountGateView unmounts <App /> (releasing consumer ownership) and reflects resynced dark theme
      const gateEl = renderShell();
      releaseConsumer();
      expect(gateEl.props?.themeMode).toBe('dark');

      // After sign-out handoff, pre-app SW listener in PlatformGatewayShell resumes capturing new deep links
      for (const listener of swListeners) {
        listener({
          data: {
            type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
            runnerId: 'runner-user-b',
            sessionId: 'sess-b-2',
          },
        } as MessageEvent);
      }
      expect(window.location.search).toBe('?keep=1&runner=runner-user-b&session=sess-b-2');
      expect(window.location.hash).toBe('#section-2');

      const topBarBefore = AuthTopBar({
        locale: 'en',
        onToggleLocale: () => {},
        themeMode: gateEl.props!.themeMode!,
        onToggleTheme: gateEl.props!.onToggleTheme!,
      });
      const actionsBefore = (topBarBefore.props.children as Array<{ props: { children: Array<{ props: Record<string, unknown> }> } }>)[1].props.children;
      const themeBtnBefore = actionsBefore[1];
      expect(themeBtnBefore.props['aria-label']).toBe('Switch to light theme');
      expect((themeBtnBefore.props.children as { type: unknown }).type).toBe(IconSun);

      gateEl.props!.onToggleTheme!();
      expect(localStorage.getItem('osmat-theme')).toBe('light');

      const gateAfterClick = renderShell();
      expect(gateAfterClick.props?.themeMode).toBe('light');
      const topBarAfter = AuthTopBar({
        locale: 'en',
        onToggleLocale: () => {},
        themeMode: gateAfterClick.props!.themeMode!,
        onToggleTheme: gateAfterClick.props!.onToggleTheme!,
      });
      const themeBtnAfter = (topBarAfter.props.children as Array<{ props: { children: Array<{ props: Record<string, unknown> }> } }>)[1].props.children[1];
      expect(themeBtnAfter.props['aria-label']).toBe('Switch to dark theme');
      expect((themeBtnAfter.props.children as { type: unknown }).type).toBe(IconMoon);
    } finally {
      releaseConsumer();
      unmountHarness(shellHarness);
    }
  });

  it('passive notifyAuthExpired preserves runner and session query params while resyncing themeMode for first-click toggle', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    localStorage.setItem('osmat-theme', 'light');
    window.location.search = '?runner=runner-user-a&session=sess-a-1&keep=1';
    window.location.hash = '#resume';

    const userA = makeAccount('user-a', 'a@example.test', 'ws-user-a');
    let meChecks = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/auth/me')) {
        meChecks += 1;
        if (meChecks === 1) {
          return new Response(JSON.stringify(userA), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    const shellHarness = createHookHarness();
    const renderShell = () => {
      shellHarness.cursor = 0;
      activeHarness = shellHarness;
      const el = PlatformGatewayShell({ children: null });
      flushEffects(shellHarness, shellHarness.pendingLayoutEffects);
      flushEffects(shellHarness, shellHarness.pendingPassiveEffects);
      activeHarness = null;
      return el as {
        props?: {
          value?: { notifyAuthExpired?: () => void };
          themeMode?: OsmatThemeMode;
          onToggleTheme?: () => void;
          notice?: string;
        };
      };
    };

    renderShell();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const authedEl = renderShell();

    applyOsmatTheme('dark');
    expect(localStorage.getItem('osmat-theme')).toBe('dark');

    authedEl.props!.value!.notifyAuthExpired!();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Passive auth expiry keeps runner/session intact so re-auth resumes the remote session
    expect(window.location.search).toBe('?runner=runner-user-a&session=sess-a-1&keep=1');
    expect(window.location.hash).toBe('#resume');

    const gateEl = renderShell();
    expect(gateEl.props?.notice).toBeTruthy();
    expect(gateEl.props?.themeMode).toBe('dark');

    gateEl.props!.onToggleTheme!();
    expect(localStorage.getItem('osmat-theme')).toBe('light');

    const gateAfterClick = renderShell();
    expect(gateAfterClick.props?.themeMode).toBe('light');

    unmountHarness(shellHarness);
  });
});
