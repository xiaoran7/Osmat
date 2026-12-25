/**
 * Behavioral Regression Tests for Gateway Auth Status Recovery & Email Verification Retry
 * (`platform-gateway-auth-recovery.test.ts`).
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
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
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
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
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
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
  PlatformAccountError,
  isPermanentVerificationTokenError,
  type PlatformAccountView,
} from '../src/lib/platformGateway';
import { AccountGateView } from '../src/components/PlatformGatewayShell';
import { VerifyEmailView } from '../src/components/PlatformVerifyEmailView';

function renderWithHarness<P>(Component: (props: P) => ReactElement, props: P, harness: HookHarness): ReactElement {
  harness.cursor = 0;
  harness.pendingEffects = [];
  activeHarness = harness;
  let tree: ReactElement;
  try {
    tree = Component(props);
  } finally {
    activeHarness = null;
  }
  for (const eff of harness.pendingEffects) {
    const prev = harness.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      const cleanup = eff.create();
      harness.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
  return tree;
}

function unmountHarness(harness: HookHarness): void {
  for (const eff of harness.effects) {
    eff?.cleanup?.();
  }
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
  if ('type' in el && 'props' in el) {
    if (predicate(el)) out.push(el);
    if (el.props && 'children' in el.props) findElements(el.props.children, predicate, out);
  }
  return out;
}

function textContent(node: unknown): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (typeof node === 'object' && 'props' in (node as ReactElement<Record<string, unknown>>)) {
    return textContent((node as ReactElement<Record<string, unknown>>).props.children);
  }
  return '';
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

function makeAccount(email: string): PlatformAccountView {
  return {
    user: { user_id: 'u1', email, display_name: 'Admin', status: 'active', created_at: '2026-12-23T00:00:00Z' },
    subscription: { plan: 'pro', status: 'active' },
    entitlements: { max_devices: 5, max_concurrent_tasks: 5, history_days: 90, remote_tasks: true, team_members: 5 },
  };
}

describe('isPermanentVerificationTokenError', () => {
  it('classifies HTTP 400, 404, and 410 PlatformAccountError as permanent and transient errors as retryable', () => {
    expect(isPermanentVerificationTokenError(new PlatformAccountError(400, 'invalid_email_verification'))).toBe(true);
    expect(isPermanentVerificationTokenError(new PlatformAccountError(404, 'not_found'))).toBe(true);
    expect(isPermanentVerificationTokenError(new PlatformAccountError(410, 'token_expired'))).toBe(true);

    expect(isPermanentVerificationTokenError(new PlatformAccountError(500, 'http_500'))).toBe(false);
    expect(isPermanentVerificationTokenError(new PlatformAccountError(502, 'gateway_unreachable'))).toBe(false);
    expect(isPermanentVerificationTokenError(new PlatformAccountError(503, 'http_503'))).toBe(false);
    expect(isPermanentVerificationTokenError(new PlatformAccountError(429, 'email_verification_rate_limited'))).toBe(false);
    expect(isPermanentVerificationTokenError(new TypeError('Failed to fetch'))).toBe(false);
    expect(isPermanentVerificationTokenError(new DOMException('timed out', 'TimeoutError'))).toBe(false);
    expect(isPermanentVerificationTokenError('network down')).toBe(false);
  });
});

describe('AccountGateView /v1/auth/status failure and retry recovery', () => {
  afterEach(() => {
    activeHarness = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('surfaces HTTP 502 status failure with alert + Retry instead of falling back to Sign-In, guards double-click, and recovers into Setup mode', async () => {
    let resolveRetry!: (res: Response) => void;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'gateway_unreachable' }), {
          status: 502,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockImplementationOnce(
        () => new Promise<Response>((resolve) => { resolveRetry = resolve; }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const harness = createHookHarness();
    const props = {
      locale: 'en' as const,
      onToggleLocale: () => {},
      themeMode: 'light' as const,
      onToggleTheme: () => {},
      onAuthenticated: vi.fn(),
    };

    renderWithHarness(AccountGateView, props, harness);
    await flushMicrotasks();

    const failedTree = renderWithHarness(AccountGateView, props, harness);
    const alerts = findElements(failedTree, (el) => el.props.role === 'alert');
    expect(alerts).toHaveLength(1);
    expect(textContent(alerts[0])).toContain('Gateway is temporarily unreachable');
    // Must NOT silently switch to Sign-In form
    expect(findElements(failedTree, (el) => el.props.id === 'osmat-login-email')).toHaveLength(0);

    const retryBtns = findElements(
      failedTree,
      (el) => el.type === 'button' && el.props.className === 'osmat-auth-submit',
    );
    expect(retryBtns).toHaveLength(1);
    expect(retryBtns[0].props.disabled).toBe(false);
    expect(textContent(retryBtns[0])).toContain('Retry');

    // Click Retry twice while in-flight: second click is ignored
    const onRetry = retryBtns[0].props.onClick as () => void;
    onRetry();
    onRetry();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const retryingTree = renderWithHarness(AccountGateView, props, harness);
    const retryingBtns = findElements(
      retryingTree,
      (el) => el.type === 'button' && el.props.className === 'osmat-auth-submit',
    );
    expect(retryingBtns[0].props.disabled).toBe(true);

    // Resolve retry with needs_setup: true -> transitions into Setup mode
    resolveRetry(
      new Response(JSON.stringify({ needs_setup: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await flushMicrotasks();

    const setupTree = renderWithHarness(AccountGateView, props, harness);
    expect(findElements(setupTree, (el) => el.props.role === 'alert')).toHaveLength(0);
    expect(findElements(setupTree, (el) => el.props.id === 'osmat-setup-name')).toHaveLength(1);
    const heading = findElements(setupTree, (el) => el.props.id === 'osmat-auth-heading')[0];
    expect(textContent(heading)).toBe('Create administrator account');

    unmountHarness(harness);
  });

  it('ignores stale /v1/auth/status rejection after unmount', async () => {
    let rejectStatus!: (err: unknown) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise<Response>((_, reject) => { rejectStatus = reject; })),
    );
    const harness = createHookHarness();
    const props = {
      locale: 'zh' as const,
      onToggleLocale: () => {},
      themeMode: 'light' as const,
      onToggleTheme: () => {},
      onAuthenticated: vi.fn(),
    };
    renderWithHarness(AccountGateView, props, harness);
    unmountHarness(harness);
    rejectStatus(new TypeError('network down'));
    await flushMicrotasks();
    // statusError state must remain null because component unmounted before rejection settled
    expect(harness.states[1]).toBeNull();
  });

  it('switches setup form to sign-in on 409 admin_already_exists while preserving credentials and allowing explicit login', async () => {
    const account = makeAccount('admin@example.com');
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ needs_setup: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'admin_already_exists' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(account), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const onAuthenticated = vi.fn();
    const harness = createHookHarness();
    const props = {
      locale: 'en' as const,
      onToggleLocale: () => {},
      themeMode: 'light' as const,
      onToggleTheme: () => {},
      onAuthenticated,
    };

    renderWithHarness(AccountGateView, props, harness);
    await flushMicrotasks();

    let tree = renderWithHarness(AccountGateView, props, harness);
    expect(findElements(tree, (el) => el.props.id === 'osmat-setup-name')).toHaveLength(1);
    expect(findElements(tree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-link-btn')).toHaveLength(0);

    const nameInput = findElements(tree, (el) => el.props.id === 'osmat-setup-name')[0];
    const emailInput = findElements(tree, (el) => el.props.id === 'osmat-login-email')[0];
    const pwInput = findElements(tree, (el) => el.props.id === 'osmat-login-password')[0];
    (nameInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'Tanner' } });
    (emailInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'admin@example.com' } });
    (pwInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'correct-horse-123' } });

    tree = renderWithHarness(AccountGateView, props, harness);
    const setupForm = findElements(tree, (el) => el.type === 'form')[0];
    await (setupForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => {} });
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe('/v1/auth/setup');
    expect(onAuthenticated).not.toHaveBeenCalled();

    const signInTree = renderWithHarness(AccountGateView, props, harness);
    expect(textContent(findElements(signInTree, (el) => el.props.id === 'osmat-auth-heading')[0])).toBe('Sign in to Osmat');
    expect(findElements(signInTree, (el) => el.props.id === 'osmat-setup-name')).toHaveLength(0);
    const forgotBtns = findElements(signInTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-link-btn');
    expect(forgotBtns).toHaveLength(1);
    expect(textContent(forgotBtns[0])).toBe('Forgot password?');
    const submitBtn = findElements(signInTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-submit')[0];
    expect(textContent(submitBtn)).toBe('Sign in');
    expect(findElements(signInTree, (el) => el.props.id === 'osmat-login-email')[0].props.value).toBe('admin@example.com');
    expect(findElements(signInTree, (el) => el.props.id === 'osmat-login-password')[0].props.value).toBe('correct-horse-123');
    const alerts = findElements(signInTree, (el) => el.props.role === 'alert');
    expect(alerts).toHaveLength(1);
    expect(textContent(alerts[0])).toBe('Administrator account already exists. Please sign in.');

    // Editing email clears the sign-in guidance alert
    const signInEmail = findElements(signInTree, (el) => el.props.id === 'osmat-login-email')[0];
    (signInEmail.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'admin@example.com' } });
    const clearedTree = renderWithHarness(AccountGateView, props, harness);
    expect(findElements(clearedTree, (el) => el.props.role === 'alert')).toHaveLength(0);

    // Explicit submit now calls /v1/auth/login and authenticates
    const loginForm = findElements(clearedTree, (el) => el.type === 'form')[0];
    await (loginForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => {} });
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][0]).toBe('/v1/auth/login');
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toEqual({
      email: 'admin@example.com',
      password: 'correct-horse-123',
    });
    expect(onAuthenticated).toHaveBeenCalledWith(account);

    unmountHarness(harness);
  });

  it('shows localized Chinese sign-in heading and alert when admin_already_exists occurs during setup', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ needs_setup: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'admin_already_exists' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const harness = createHookHarness();
    const props = {
      locale: 'zh' as const,
      onToggleLocale: () => {},
      themeMode: 'dark' as const,
      onToggleTheme: () => {},
      onAuthenticated: vi.fn(),
    };

    renderWithHarness(AccountGateView, props, harness);
    await flushMicrotasks();

    let tree = renderWithHarness(AccountGateView, props, harness);
    (findElements(tree, (el) => el.props.id === 'osmat-login-email')[0].props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'admin@example.com' },
    });
    (findElements(tree, (el) => el.props.id === 'osmat-login-password')[0].props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'correct-horse-123' },
    });

    tree = renderWithHarness(AccountGateView, props, harness);
    await (findElements(tree, (el) => el.type === 'form')[0].props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    await flushMicrotasks();

    const signInTree = renderWithHarness(AccountGateView, props, harness);
    expect(textContent(findElements(signInTree, (el) => el.props.id === 'osmat-auth-heading')[0])).toBe('登录 Osmat');
    expect(textContent(findElements(signInTree, (el) => el.props.role === 'alert')[0])).toBe('管理员账户已初始化，请直接登录');
    expect(findElements(signInTree, (el) => el.props.id === 'osmat-setup-name')).toHaveLength(0);

    // Editing password also clears the guidance alert
    (findElements(signInTree, (el) => el.props.id === 'osmat-login-password')[0].props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'updated-pass-456' },
    });
    const afterEditTree = renderWithHarness(AccountGateView, props, harness);
    expect(findElements(afterEditTree, (el) => el.props.role === 'alert')).toHaveLength(0);

    unmountHarness(harness);
  });

  it('keeps setup mode active on unrelated setup errors and continues submitting to /v1/auth/setup', async () => {
    const cases: Array<() => Promise<Response>> = [
      () => Promise.resolve(new Response(JSON.stringify({ error: 'invalid_password' }), { status: 400, headers: { 'content-type': 'application/json' } })),
      () => Promise.resolve(new Response(JSON.stringify({ error: 'invalid_display_name' }), { status: 400, headers: { 'content-type': 'application/json' } })),
      () => Promise.resolve(new Response(JSON.stringify({ error: 'gateway_unreachable' }), { status: 502, headers: { 'content-type': 'application/json' } })),
      () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
    ];

    for (const makeFailure of cases) {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ needs_setup: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
        .mockImplementationOnce(makeFailure)
        .mockResolvedValueOnce(
          new Response(JSON.stringify(makeAccount('admin@example.com')), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      vi.stubGlobal('fetch', fetchMock);

      const onAuthenticated = vi.fn();
      const harness = createHookHarness();
      const props = {
        locale: 'en' as const,
        onToggleLocale: () => {},
        themeMode: 'light' as const,
        onToggleTheme: () => {},
        onAuthenticated,
      };

      renderWithHarness(AccountGateView, props, harness);
      await flushMicrotasks();

      let tree = renderWithHarness(AccountGateView, props, harness);
      (findElements(tree, (el) => el.props.id === 'osmat-login-email')[0].props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: 'admin@example.com' },
      });
      (findElements(tree, (el) => el.props.id === 'osmat-login-password')[0].props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: 'correct-horse-123' },
      });

      tree = renderWithHarness(AccountGateView, props, harness);
      await (findElements(tree, (el) => el.type === 'form')[0].props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
        preventDefault: () => {},
      });
      await flushMicrotasks();

      const failedTree = renderWithHarness(AccountGateView, props, harness);
      expect(textContent(findElements(failedTree, (el) => el.props.id === 'osmat-auth-heading')[0])).toBe('Create administrator account');
      expect(findElements(failedTree, (el) => el.props.id === 'osmat-setup-name')).toHaveLength(1);
      expect(findElements(failedTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-link-btn')).toHaveLength(0);
      expect(findElements(failedTree, (el) => el.props.role === 'alert')).toHaveLength(1);

      // Retrying still posts to /v1/auth/setup
      await (findElements(failedTree, (el) => el.type === 'form')[0].props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
        preventDefault: () => {},
      });
      await flushMicrotasks();

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls[2][0]).toBe('/v1/auth/setup');
      expect(onAuthenticated).toHaveBeenCalledTimes(1);

      unmountHarness(harness);
      vi.unstubAllGlobals();
    }
  });
});

describe('VerifyEmailView error classification and transient retry', () => {
  const validToken = 'A'.repeat(43);

  afterEach(() => {
    activeHarness = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function stubVerifyWindow(hash: string) {
    const replaceState = vi.fn();
    vi.stubGlobal('window', {
      location: { pathname: '/verify-email', search: '', hash },
      history: { replaceState },
    });
    return replaceState;
  }

  it('scrubs hash token on mount, retries transient 502 with preserved token while disabling Retry during checking, and recovers to verified', async () => {
    const replaceState = stubVerifyWindow(`#token=${validToken}`);
    let resolveSecond!: (res: Response) => void;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'gateway_unreachable' }), {
          status: 502,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockImplementationOnce(
        () => new Promise<Response>((resolve) => { resolveSecond = resolve; }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const harness = createHookHarness();
    const props = {
      locale: 'en' as const,
      onToggleLocale: () => {},
      themeMode: 'light' as const,
      onToggleTheme: () => {},
    };

    renderWithHarness(VerifyEmailView, props, harness);
    expect(replaceState).toHaveBeenCalledWith(null, '', '/verify-email');
    await flushMicrotasks();

    const failedTree = renderWithHarness(VerifyEmailView, props, harness);
    const alerts = findElements(failedTree, (el) => el.props.role === 'alert');
    expect(alerts).toHaveLength(1);
    expect(textContent(alerts[0])).toContain('Gateway is temporarily unreachable');

    const retryBtns = findElements(
      failedTree,
      (el) => el.type === 'button' && el.props.className === 'osmat-auth-submit',
    );
    expect(retryBtns).toHaveLength(1);
    expect(retryBtns[0].props.disabled).toBe(false);

    // Click Retry twice while checking
    const onRetry = retryBtns[0].props.onClick as () => void;
    onRetry();
    onRetry();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ token: validToken });

    const checkingTree = renderWithHarness(VerifyEmailView, props, harness);
    const checkingBtns = findElements(
      checkingTree,
      (el) => el.type === 'button' && el.props.className === 'osmat-auth-submit',
    );
    expect(checkingBtns).toHaveLength(1);
    expect(checkingBtns[0].props.disabled).toBe(true);

    resolveSecond(
      new Response(JSON.stringify(makeAccount('admin@example.com')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await flushMicrotasks();

    const verifiedTree = renderWithHarness(VerifyEmailView, props, harness);
    expect(textContent(verifiedTree)).toContain('Email verified');
    expect(textContent(verifiedTree)).toContain('admin@example.com');
    expect(findElements(verifiedTree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-submit')).toHaveLength(0);

    unmountHarness(harness);
  });

  it('offers Retry on network TypeError and TimeoutError', async () => {
    for (const err of [new TypeError('Failed to fetch'), new DOMException('timed out', 'TimeoutError')]) {
      stubVerifyWindow(`#token=${validToken}`);
      vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValueOnce(err));
      const harness = createHookHarness();
      const props = { locale: 'zh' as const, onToggleLocale: () => {}, themeMode: 'dark' as const, onToggleTheme: () => {} };
      renderWithHarness(VerifyEmailView, props, harness);
      await flushMicrotasks();
      const tree = renderWithHarness(VerifyEmailView, props, harness);
      expect(findElements(tree, (el) => el.props.role === 'alert')).toHaveLength(1);
      expect(findElements(tree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-submit')).toHaveLength(1);
      unmountHarness(harness);
      vi.unstubAllGlobals();
    }
  });

  it('transitions to invalid without Retry on permanent HTTP 400, 404, and 410 rejections', async () => {
    for (const status of [400, 404, 410]) {
      stubVerifyWindow(`#token=${validToken}`);
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>().mockResolvedValueOnce(
          new Response(JSON.stringify({ error: 'invalid_email_verification' }), {
            status,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      );
      const harness = createHookHarness();
      const props = { locale: 'zh' as const, onToggleLocale: () => {}, themeMode: 'light' as const, onToggleTheme: () => {} };
      renderWithHarness(VerifyEmailView, props, harness);
      await flushMicrotasks();
      const tree = renderWithHarness(VerifyEmailView, props, harness);
      expect(findElements(tree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-submit')).toHaveLength(0);
      expect(findElements(tree, (el) => el.type === 'a' && el.props.href === '/' && el.props.className === 'osmat-auth-submit')).toHaveLength(1);
      expect(textContent(tree)).toContain('验证链接无效或已过期');
      unmountHarness(harness);
      vi.unstubAllGlobals();
    }
  });

  it('renders invalid state without Retry or network call when token is malformed', async () => {
    stubVerifyWindow('#token=short');
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const harness = createHookHarness();
    const props = { locale: 'zh' as const, onToggleLocale: () => {}, themeMode: 'light' as const, onToggleTheme: () => {} };
    const tree = renderWithHarness(VerifyEmailView, props, harness);
    await flushMicrotasks();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(findElements(tree, (el) => el.type === 'button' && el.props.className === 'osmat-auth-submit')).toHaveLength(0);
    expect(textContent(tree)).toContain('验证链接无效或不完整。');
    unmountHarness(harness);
  });
});
