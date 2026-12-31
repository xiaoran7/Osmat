/**
 * Behavioral regression tests for `AppEntry` lazy locale loading under `OsmatErrorBoundary`
 * (`app-entry-error-boundary.test.ts`).
 * Verifies that:
 * 1. `AppEntry` imports cleanly without rejecting even when `ensureCoreLocaleMessages` rejects.
 * 2. Rendering `AppEntry` inside `OsmatErrorBoundary` catches locale chunk failures instead of
 *    aborting boot before React mounts.
 * 3. Resetting the lazy wrapper on rejection allows `OsmatErrorBoundary` auto-retry and manual
 *    Retry to re-invoke `ensureCoreLocaleMessages` and mount `App` once the chunk recovers.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { Suspense, createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OsmatErrorBoundary,
  type OsmatErrorBoundaryProps,
  type OsmatErrorBoundaryState,
} from '../src/components/OsmatErrorBoundary';
import { MESSAGES } from '../src/i18n/messages';

const ensureCoreLocaleMessagesMock = vi.fn<(...args: [string]) => Promise<void>>();

vi.mock('../src/i18n/messageCatalogStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messageCatalogStore')>();
  return {
    ...actual,
    ensureCoreLocaleMessages: (...args: [string]) => ensureCoreLocaleMessagesMock(...args),
  };
});

vi.mock('../src/App', () => ({
  App: function MockOsmatApp() {
    return createElement('main', { 'data-testid': 'osmat-app-mounted' }, 'Osmat App Ready');
  },
}));

function createMountedBoundary(props: OsmatErrorBoundaryProps) {
  const boundary = new OsmatErrorBoundary(props);
  boundary.setState = ((
    updater:
      | Partial<OsmatErrorBoundaryState>
      | ((prev: OsmatErrorBoundaryState) => Partial<OsmatErrorBoundaryState> | null)
      | null,
    cb?: () => void,
  ) => {
    const patch = typeof updater === 'function' ? updater(boundary.state) : updater;
    if (patch) {
      boundary.state = { ...boundary.state, ...patch };
    }
    cb?.();
  }) as typeof boundary.setState;
  return boundary;
}

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  return findElement(el.props.children as ReactNode, predicate);
}

async function renderTreeCatchingLazyErrors(
  node: ReactNode,
): Promise<{ html: string; errors: unknown[] }> {
  const errors: unknown[] = [];
  const stream = await renderToReadableStream(node, {
    onError(error) {
      errors.push(error);
    },
  });
  await stream.allReady;
  const html = await new Response(stream).text();
  return { html, errors };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('AppEntry lazy locale loading and OsmatErrorBoundary recovery', () => {
  it('imports AppEntry cleanly without rejecting when ensureCoreLocaleMessages rejects with dynamic-import TypeError', async () => {
    const chunkError = new TypeError(
      'Failed to fetch dynamically imported module: https://osmat.local/assets/coreMessagesZh-deadbeef.js',
    );
    ensureCoreLocaleMessagesMock.mockRejectedValue(chunkError);

    const mod = await import('../src/AppEntry');
    expect(typeof mod.AppEntry).toBe('function');
    // Top-level evaluation must not invoke ensureCoreLocaleMessages before React renders.
    expect(ensureCoreLocaleMessagesMock).not.toHaveBeenCalled();

    const tree = mod.AppEntry() as ReactElement<{ fallback: ReactNode }>;
    expect(tree.type).toBe(Suspense);
    expect(tree.props.fallback).toBeNull();
  });

  it('catches locale chunk failure in OsmatErrorBoundary and recovers on auto-retry once the chunk resolves', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: { reload: vi.fn() },
    });

    const chunkError = new TypeError('Failed to fetch dynamically imported module: coreMessagesZh.js');
    ensureCoreLocaleMessagesMock
      .mockRejectedValueOnce(chunkError)
      .mockResolvedValueOnce(undefined);

    const { AppEntry } = await import('../src/AppEntry');
    const boundary = createMountedBoundary({
      scope: 'root',
      locale: 'en',
      children: createElement(AppEntry),
    });

    // Attempt 1: lazy loader rejects -> boundary catches error and shows recovering status.
    const firstRender = await renderTreeCatchingLazyErrors(boundary.render());
    expect(ensureCoreLocaleMessagesMock).toHaveBeenCalledTimes(1);
    expect(firstRender.errors).toContain(chunkError);

    boundary.setState(OsmatErrorBoundary.getDerivedStateFromError(chunkError));
    boundary.componentDidCatch(chunkError, { componentStack: '\n    at Lazy\n    at Suspense\n    at AppEntry' });
    expect(boundary.state.hasError).toBe(true);
    expect(boundary.state.autoRetryCount).toBe(0);
    const recoveringHtml = renderToStaticMarkup(boundary.render() as ReactElement);
    expect(recoveringHtml).toContain('role="status"');
    expect(recoveringHtml).toContain(MESSAGES.en.errorBoundaryRecovering);

    // 1-shot 220ms auto-retry resets boundary and mounts a fresh lazy wrapper.
    vi.advanceTimersByTime(220);
    expect(boundary.state.hasError).toBe(false);
    expect(boundary.state.autoRetryCount).toBe(1);

    const retryRender = await renderTreeCatchingLazyErrors(boundary.render());
    expect(ensureCoreLocaleMessagesMock).toHaveBeenCalledTimes(2);
    expect(retryRender.errors).toEqual([]);
    expect(retryRender.html).toContain('data-testid="osmat-app-mounted"');
    expect(retryRender.html).toContain('Osmat App Ready');
  });

  it('shows bilingual alert UI after auto-retry fails and succeeds on manual Retry once locale chunk recovers', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: { reload: vi.fn() },
    });

    const firstError = new TypeError('Failed to fetch dynamically imported module: coreMessagesZh.js (attempt 1)');
    const secondError = new TypeError('Failed to fetch dynamically imported module: coreMessagesZh.js (attempt 2)');
    ensureCoreLocaleMessagesMock
      .mockRejectedValueOnce(firstError)
      .mockRejectedValueOnce(secondError)
      .mockResolvedValueOnce(undefined);

    const { AppEntry } = await import('../src/AppEntry');
    const boundary = createMountedBoundary({
      scope: 'root',
      locale: 'zh',
      children: createElement(AppEntry),
    });

    // Attempt 1 fails -> enters 220ms auto-retry.
    const firstRender = await renderTreeCatchingLazyErrors(boundary.render());
    expect(firstRender.errors).toContain(firstError);
    boundary.setState(OsmatErrorBoundary.getDerivedStateFromError(firstError));
    boundary.componentDidCatch(firstError, { componentStack: '\n    at Lazy\n    at AppEntry' });

    vi.advanceTimersByTime(220);
    expect(boundary.state.hasError).toBe(false);
    expect(boundary.state.autoRetryCount).toBe(1);

    // Attempt 2 fails -> auto-retry exhausted, shows manual Retry / Reload alert UI.
    const secondRender = await renderTreeCatchingLazyErrors(boundary.render());
    expect(ensureCoreLocaleMessagesMock).toHaveBeenCalledTimes(2);
    expect(secondRender.errors).toContain(secondError);
    boundary.setState(OsmatErrorBoundary.getDerivedStateFromError(secondError));
    boundary.componentDidCatch(secondError, { componentStack: '\n    at Lazy\n    at AppEntry' });

    const alertTree = boundary.render();
    const alertHtml = renderToStaticMarkup(alertTree as ReactElement);
    expect(alertHtml).toContain('role="alert"');
    expect(alertHtml).toContain(MESSAGES.zh.errorBoundaryTitle);
    expect(alertHtml).toContain(MESSAGES.zh.errorBoundaryRetry);
    expect(alertHtml).toContain(MESSAGES.zh.errorBoundaryReload);

    // Manual Retry resets boundary and re-invokes ensureCoreLocaleMessages on a fresh lazy wrapper.
    const retryBtn = findElement(
      alertTree,
      (el) => el.type === 'button' && el.props.children === MESSAGES.zh.errorBoundaryRetry,
    );
    expect(retryBtn).not.toBeNull();
    (retryBtn!.props.onClick as () => void)();
    expect(boundary.state.hasError).toBe(false);
    expect(boundary.state.autoRetryCount).toBe(0);

    const recoveredRender = await renderTreeCatchingLazyErrors(boundary.render());
    expect(ensureCoreLocaleMessagesMock).toHaveBeenCalledTimes(3);
    expect(recoveredRender.errors).toEqual([]);
    expect(recoveredRender.html).toContain('data-testid="osmat-app-mounted"');
    expect(recoveredRender.html).toContain('Osmat App Ready');
  });

  it('does not import PlatformGatewayShell or platform-gateway.css in standard AppEntry', () => {
    const appEntrySource = readFileSync(new URL('../src/AppEntry.tsx', import.meta.url), 'utf8');
    expect(appEntrySource).not.toContain('PlatformGatewayShell');
    expect(appEntrySource).not.toContain('platform-gateway.css');
  });
});
