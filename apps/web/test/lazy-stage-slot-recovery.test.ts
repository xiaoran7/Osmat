/**
 * Osmat — Unit tests for `LazyStageSlot`, `OsmatErrorBoundary` bilingual recovery,
 * 1-shot 220ms auto-retry, collapsed technical details, and `SettingsLoadingShell` i18n.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LazyStageSlot, renderLazyFallback } from '../src/components/LazyStageSlot';
import {
  OsmatErrorBoundary,
  resolveBoundaryLocale,
  type OsmatErrorBoundaryProps,
} from '../src/components/OsmatErrorBoundary';
import { SettingsLoadingShell } from '../src/components/SettingsLoadingShell';
import { I18nProvider, MESSAGES } from '../src/i18n/messages';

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

function createMountedBoundary(props: OsmatErrorBoundaryProps) {
  const instance = new OsmatErrorBoundary(props);
  instance.setState = ((updater: unknown) => {
    const patch =
      typeof updater === 'function'
        ? (updater as (prev: typeof instance.state) => Partial<typeof instance.state>)(instance.state)
        : (updater as Partial<typeof instance.state>);
    instance.state = { ...instance.state, ...patch };
  }) as typeof instance.setState;
  return instance;
}

describe('LazyStageSlot & OsmatErrorBoundary localized recovery', () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as { window?: unknown }).window = prevWindow;
    (globalThis as { document?: unknown }).document = prevDocument;
  });

  it('keeps sibling workspace intact when a scoped boundary catches a render error', () => {
    const failedDovet = createMountedBoundary({
      scope: 'dovet-stage',
      locale: 'zh',
      onDismiss: () => {},
      children: createElement('div', null, 'dovet-content'),
    });
    failedDovet.state = {
      ...failedDovet.state,
      ...OsmatErrorBoundary.getDerivedStateFromError(new Error('Dovet render boom')),
      autoRetryCount: 1,
    };

    const workspaceHtml = renderToStaticMarkup(
      createElement(
        'div',
        { className: 'remote-stage-host' },
        createElement('div', { className: 'osmat-stage-pane' }, failedDovet.render()),
        createElement(
          'div',
          { className: 'osmat-stage-pane' },
          createElement('div', { className: 'remote-session-view' }, 'active-chat-session-alive'),
        ),
      ),
    );

    expect(workspaceHtml).toContain('active-chat-session-alive');
    expect(workspaceHtml).toContain('data-error-scope="dovet-stage"');
    expect(workspaceHtml).toContain(MESSAGES.zh.errorBoundaryTitle);
  });

  it('performs a 1-shot 220ms auto-retry, then stops and shows the recovery alert on repeat failure', () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    (globalThis as { window?: unknown }).window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: { reload: vi.fn() },
    };

    const boundary = createMountedBoundary({
      scope: 'magpie-stage',
      locale: 'en',
      children: createElement('div', null, 'healthy-magpie'),
    });

    // First failure -> recovering status + schedules single 220ms retry
    boundary.state = {
      ...boundary.state,
      ...OsmatErrorBoundary.getDerivedStateFromError(new Error('Transient reconnect error')),
    };
    const recoveringHtml = renderToStaticMarkup(boundary.render());
    expect(recoveringHtml).toContain('role="status"');
    expect(recoveringHtml).toContain(MESSAGES.en.errorBoundaryRecovering);

    boundary.componentDidCatch(new Error('Transient reconnect error'), { componentStack: '' });
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 220);

    // After 220ms -> resets hasError and increments autoRetryCount to 1
    vi.advanceTimersByTime(220);
    expect(boundary.state.hasError).toBe(false);
    expect(boundary.state.autoRetryCount).toBe(1);
    expect(renderToStaticMarkup(boundary.render())).toContain('healthy-magpie');

    // Second failure -> does NOT schedule another auto-retry; renders alert UI
    boundary.state = {
      ...boundary.state,
      ...OsmatErrorBoundary.getDerivedStateFromError(new Error('Persistent crash')),
    };
    boundary.componentDidCatch(new Error('Persistent crash'), { componentStack: '' });
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);

    const alertHtml = renderToStaticMarkup(boundary.render());
    expect(alertHtml).toContain('role="alert"');
    expect(alertHtml).toContain(MESSAGES.en.errorBoundaryTitle);

    // Manual retry resets autoRetryCount back to 0
    const retryBtn = findElement(
      boundary.render(),
      (el) => el.type === 'button' && el.props.children === MESSAGES.en.errorBoundaryRetry,
    );
    expect(retryBtn).not.toBeNull();
    (retryBtn!.props.onClick as () => void)();
    expect(boundary.state).toMatchObject({
      hasError: false,
      errorMessage: '',
      errorStack: '',
      componentStack: '',
      autoRetryCount: 0,
      detailsOpen: false,
      copyStatus: 'idle',
    });

    // Unmount clears pending timer cleanly
    boundary.state = {
      ...boundary.state,
      ...OsmatErrorBoundary.getDerivedStateFromError(new Error('Unmount glitch')),
    };
    boundary.componentDidCatch(new Error('Unmount glitch'), { componentStack: '' });
    boundary.componentWillUnmount();
    expect(clearTimeoutSpy).toHaveBeenCalled();
  });

  it('hides raw error.message inside collapsed technical details by default and switches zh/en copy', () => {
    const rawMessage = 'TypeError: Cannot read properties of undefined (reading foo)';
    for (const locale of ['zh', 'en'] as const) {
      const boundary = createMountedBoundary({
        scope: 'context-sidebar',
        locale,
        variant: 'sidebar',
        onDismiss: () => {},
        dismissLabel: MESSAGES[locale].errorBoundaryClose,
        children: createElement('div', null, 'sidebar'),
      });
      boundary.state = {
        ...boundary.state,
        ...OsmatErrorBoundary.getDerivedStateFromError(new Error(rawMessage)),
        autoRetryCount: 1,
      };

      const collapsedTree = boundary.render();
      const html = renderToStaticMarkup(collapsedTree);
      expect(html).toContain('osmat-context-sidebar');
      expect(html).toContain(MESSAGES[locale].errorBoundaryTitle);
      expect(html).toContain(MESSAGES[locale].errorBoundaryDesc);
      expect(html).toContain(MESSAGES[locale].errorBoundaryRetry);
      expect(html).toContain(MESSAGES[locale].errorBoundaryClose);
      expect(html).toContain(MESSAGES[locale].errorBoundaryReload);
      expect(html).toContain(MESSAGES[locale].errorBoundaryCopyReport);

      // Raw error message must NOT appear in main alert description or collapsed DOM
      const descMatch = html.match(/<p class="osmat-error-desc">([\s\S]*?)<\/p>/);
      expect(descMatch?.[1]).toBe(MESSAGES[locale].errorBoundaryDesc);
      expect(descMatch?.[1]).not.toContain(rawMessage);
      expect(html).toContain('aria-expanded="false"');
      expect(html).not.toContain('<textarea');

      // Expanding technical details reveals the read-only diagnostic report containing rawMessage
      const toggleBtn = findElement(
        collapsedTree,
        (el) => el.type === 'button' && el.props['aria-expanded'] === false,
      );
      expect(toggleBtn).not.toBeNull();
      (toggleBtn!.props.onClick as () => void)();
      const expandedHtml = renderToStaticMarkup(boundary.render());
      expect(expandedHtml).toContain('aria-expanded="true"');
      expect(expandedHtml).toContain(MESSAGES[locale].errorBoundaryHideDetails);
      expect(expandedHtml).toContain('<textarea');
      expect(expandedHtml).toContain(rawMessage);
    }
  });

  it('invokes onDismiss callback and resets boundary state, and omits dismiss button when absent', () => {
    const onDismiss = vi.fn();
    const withDismiss = createMountedBoundary({
      scope: 'command-palette',
      locale: 'en',
      variant: 'modal',
      onDismiss,
      dismissLabel: MESSAGES.en.errorBoundaryClose,
      children: createElement('div', null, 'palette'),
    });
    withDismiss.state = {
      ...withDismiss.state,
      ...OsmatErrorBoundary.getDerivedStateFromError(new Error('Modal crash')),
      autoRetryCount: 1,
    };

    const modalTree = withDismiss.render();
    const modalHtml = renderToStaticMarkup(modalTree);
    expect(modalHtml).toContain('osmat-lazy-modal-backdrop');
    expect(modalHtml).toContain('remote-modal-card');

    const closeBtn = findElement(
      modalTree,
      (el) => el.type === 'button' && el.props.children === MESSAGES.en.errorBoundaryClose,
    );
    expect(closeBtn).not.toBeNull();
    (closeBtn!.props.onClick as () => void)();
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(withDismiss.state).toMatchObject({
      hasError: false,
      errorMessage: '',
      errorStack: '',
      componentStack: '',
      autoRetryCount: 0,
      detailsOpen: false,
      copyStatus: 'idle',
    });

    // Root boundary without onDismiss renders only Retry and Reload
    const rootBoundary = createMountedBoundary({
      scope: 'root',
      locale: 'en',
      children: createElement('div', null, 'app'),
    });
    rootBoundary.state = {
      ...rootBoundary.state,
      ...OsmatErrorBoundary.getDerivedStateFromError(new Error('Root crash')),
      autoRetryCount: 1,
    };
    const rootHtml = renderToStaticMarkup(rootBoundary.render());
    expect(rootHtml).toContain(MESSAGES.en.errorBoundaryRetry);
    expect(rootHtml).toContain(MESSAGES.en.errorBoundaryReload);
    expect(rootHtml).not.toContain(MESSAGES.en.errorBoundaryBackToChat);
    expect(rootHtml).not.toContain(MESSAGES.en.errorBoundaryClose);
  });

  it('resolves locale cleanly outside I18nProvider from document.documentElement.lang', () => {
    (globalThis as { document?: unknown }).document = { documentElement: { lang: 'en-US' } };
    expect(resolveBoundaryLocale()).toBe('en');

    (globalThis as { document?: unknown }).document = { documentElement: { lang: 'zh-CN' } };
    expect(resolveBoundaryLocale()).toBe('zh');
    expect(resolveBoundaryLocale('en')).toBe('en');
  });

  it('renders localized LazyStageSlot fallbacks for stage, sidebar, modal, and SettingsLoadingShell', () => {
    const stageHtmlZh = renderToStaticMarkup(renderLazyFallback('stage', MESSAGES.zh.lazyLoadingDovet));
    expect(stageHtmlZh).toContain('osmat-lazy-fallback is-stage');
    expect(stageHtmlZh).toContain(MESSAGES.zh.lazyLoadingDovet);

    const sidebarHtmlEn = renderToStaticMarkup(renderLazyFallback('sidebar', MESSAGES.en.lazyLoadingSidebar));
    expect(sidebarHtmlEn).toContain('osmat-context-sidebar');
    expect(sidebarHtmlEn).toContain('osmat-skeleton-card');
    expect(sidebarHtmlEn).toContain(MESSAGES.en.lazyLoadingSidebar);

    const modalHtmlEn = renderToStaticMarkup(renderLazyFallback('modal', MESSAGES.en.lazyLoadingCheckpoints));
    expect(modalHtmlEn).toContain('osmat-lazy-modal-backdrop');
    expect(modalHtmlEn).toContain('remote-modal-card');
    expect(modalHtmlEn).toContain(MESSAGES.en.lazyLoadingCheckpoints);

    const slotHealthyHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(
          LazyStageSlot,
          { scope: 'dovet-stage', loadingLabel: MESSAGES.en.lazyLoadingDovet },
          createElement('div', null, 'dovet-ready'),
        ),
      ),
    );
    expect(slotHealthyHtml).toContain('dovet-ready');

    const settingsZh = renderToStaticMarkup(
      createElement(SettingsLoadingShell, { open: true, isMobile: false, locale: 'zh' }),
    );
    expect(settingsZh).toContain(`aria-label="${MESSAGES.zh.lazyLoadingSettings}"`);

    const settingsEn = renderToStaticMarkup(
      createElement(SettingsLoadingShell, { open: true, isMobile: false, locale: 'en' }),
    );
    expect(settingsEn).toContain(`aria-label="${MESSAGES.en.lazyLoadingSettings}"`);
  });

  it('resets error boundary state when resetKey switches to another remote session and grants a fresh auto-retry', () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    (globalThis as { window?: unknown }).window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: { reload: vi.fn() },
    };

    const sessionAProps: OsmatErrorBoundaryProps = {
      scope: 'agenthub-stage',
      locale: 'zh',
      resetKey: 'runner-1:session-a',
      children: createElement('div', null, 'session-a-content'),
    };
    const boundary = createMountedBoundary(sessionAProps);

    // Session A fails and exhausts its 1-shot 220ms auto-retry
    boundary.state = {
      ...boundary.state,
      ...OsmatErrorBoundary.getDerivedStateFromError(new Error('Session A transient')),
    };
    boundary.componentDidCatch(new Error('Session A transient'), { componentStack: '' });
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(220);
    expect(boundary.state.autoRetryCount).toBe(1);

    boundary.state = {
      ...boundary.state,
      ...OsmatErrorBoundary.getDerivedStateFromError(new Error('Session A fatal')),
    };
    boundary.componentDidCatch(new Error('Session A fatal'), { componentStack: '' });
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(renderToStaticMarkup(boundary.render())).toContain('data-error-scope="agenthub-stage"');

    // Re-rendering within the same session (same resetKey) keeps the error fallback locked
    const sameSessionPrevProps = boundary.props;
    boundary.props = { ...sessionAProps };
    boundary.componentDidUpdate(sameSessionPrevProps);
    expect(boundary.state.hasError).toBe(true);
    expect(boundary.state.autoRetryCount).toBe(1);

    // Switching resetKey to healthy session B resets error state and renders session B immediately
    const prevPropsBeforeSwitch = boundary.props;
    boundary.props = {
      ...sessionAProps,
      resetKey: 'runner-1:session-b',
      children: createElement('div', null, 'session-b-healthy'),
    };
    boundary.componentDidUpdate(prevPropsBeforeSwitch);
    expect(boundary.state).toMatchObject({
      hasError: false,
      errorMessage: '',
      errorStack: '',
      componentStack: '',
      autoRetryCount: 0,
      detailsOpen: false,
      copyStatus: 'idle',
    });
    expect(renderToStaticMarkup(boundary.render())).toContain('session-b-healthy');

    // If session B later throws, it still gets a full 1-shot 220ms auto-retry
    boundary.state = {
      ...boundary.state,
      ...OsmatErrorBoundary.getDerivedStateFromError(new Error('Session B transient')),
    };
    boundary.componentDidCatch(new Error('Session B transient'), { componentStack: '' });
    expect(setTimeoutSpy).toHaveBeenCalledTimes(2);
    expect(renderToStaticMarkup(boundary.render())).toContain('role="status"');
    vi.advanceTimersByTime(220);
    expect(boundary.state.hasError).toBe(false);
    expect(boundary.state.autoRetryCount).toBe(1);
    expect(renderToStaticMarkup(boundary.render())).toContain('session-b-healthy');
  });

  it('cancels pending 220ms retry timer when switching resetKey mid-countdown', () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    (globalThis as { window?: unknown }).window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: { reload: vi.fn() },
    };

    const boundary = createMountedBoundary({
      scope: 'agenthub-stage',
      locale: 'en',
      resetKey: 'runner-1:session-a',
      children: createElement('div', null, 'session-a'),
    });

    boundary.state = {
      ...boundary.state,
      ...OsmatErrorBoundary.getDerivedStateFromError(new Error('Session A glitch')),
    };
    boundary.componentDidCatch(new Error('Session A glitch'), { componentStack: '' });
    expect(boundary.state.hasError).toBe(true);
    expect(boundary.state.autoRetryCount).toBe(0);

    // Switch to session B before the 220ms timer fires
    const prevProps = boundary.props;
    boundary.props = {
      ...prevProps,
      resetKey: 'runner-1:session-b',
      children: createElement('div', null, 'session-b-ready'),
    };
    boundary.componentDidUpdate(prevProps);

    expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(boundary.state.hasError).toBe(false);
    expect(boundary.state.autoRetryCount).toBe(0);
    expect(renderToStaticMarkup(boundary.render())).toContain('session-b-ready');

    // Advancing past 220ms must not fire the stale timer or increment autoRetryCount
    vi.advanceTimersByTime(500);
    expect(boundary.state.hasError).toBe(false);
    expect(boundary.state.autoRetryCount).toBe(0);
  });

  it('forwards resetKey from LazyStageSlot to OsmatErrorBoundary and binds session resetKey in App.tsx', () => {
    let capturedResetKey: string | number | null | undefined;
    const origRender = OsmatErrorBoundary.prototype.render;
    const renderSpy = vi.spyOn(OsmatErrorBoundary.prototype, 'render').mockImplementation(function (
      this: OsmatErrorBoundary,
    ) {
      capturedResetKey = this.props.resetKey;
      return origRender.call(this);
    });

    try {
      const html = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en', setLocale: () => {} },
          createElement(
            LazyStageSlot,
            { scope: 'agenthub-stage', resetKey: 'runner-9:hub-42' },
            createElement('div', null, 'remote-stage-ok'),
          ),
        ),
      );
      expect(html).toContain('remote-stage-ok');
      expect(capturedResetKey).toBe('runner-9:hub-42');
    } finally {
      renderSpy.mockRestore();
    }

    const appSource = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
    const stageSlotMatch = appSource.match(/<LazyStageSlot[\s\S]*?scope="agenthub-stage"[\s\S]*?>/);
    expect(stageSlotMatch).not.toBeNull();
    expect(stageSlotMatch![0]).toContain(
      'resetKey={`${agentHub.activeSession.runnerId}:${agentHub.activeSession.hubSessionId}`}',
    );
  });
});
