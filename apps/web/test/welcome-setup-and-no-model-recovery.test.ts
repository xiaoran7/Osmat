/**
 * Osmat — Unit regressions for first-launch welcome setup banner and
 * missing-model (`no_model`) error localization & one-click recovery.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { OsmatWelcome } from '../src/components/OsmatWelcome';
import { I18nProvider, MESSAGES } from '../src/i18n/messages';
import {
  createRunStreamEventProcessor,
  isMissingModelErrorText,
} from '../src/state/productRunStreamProcessor';
import type { ConnectionRuntimeMode, OsmatProductStore } from '../src/types/product';

describe('Welcome setup banner and no_model error recovery', () => {
  it('shows OsmatWelcome setup banner only after bootstrap resolves when unconfigured', () => {
    const renderWelcome = (overrides: {
      connectionMode?: ConnectionRuntimeMode;
      magpieConnected?: boolean;
      bootstrapped?: boolean;
      models?: Array<{ id: string }>;
      upstreamBaseUrl?: string;
      upstreamApiKey?: string;
      hasUpstreamApiKey?: boolean;
    }) =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'zh', setLocale: () => {} },
          createElement(OsmatWelcome, {
            isMobile: false,
            onOpenModelSettings: vi.fn(),
            store: {
              connectionMode: overrides.connectionMode ?? 'server-hub',
              magpieConnected: overrides.magpieConnected ?? false,
              bootstrapped: overrides.bootstrapped ?? false,
              models: overrides.models ?? [],
              settings: {
                upstreamBaseUrl: overrides.upstreamBaseUrl ?? '',
                upstreamApiKey: overrides.upstreamApiKey ?? '',
                hasUpstreamApiKey: overrides.hasUpstreamApiKey ?? false,
              },
              setSettingsOpen: vi.fn(),
            } as unknown as OsmatProductStore,
          }),
        ),
      );

    // Pre-bootstrap defaults (browser-local + magpieConnected: false) must not flash the setup banner
    expect(renderWelcome({ connectionMode: 'browser-local', magpieConnected: false, bootstrapped: false })).not.toContain('welcome-gateway-banner');
    expect(renderWelcome({ connectionMode: 'browser-local', magpieConnected: false, bootstrapped: true })).toContain('welcome-gateway-banner');
    expect(renderWelcome({ connectionMode: 'android-standalone', bootstrapped: false })).not.toContain('welcome-gateway-banner');
    expect(renderWelcome({ connectionMode: 'android-standalone', bootstrapped: true })).toContain('welcome-gateway-banner');

    // server-hub states
    expect(renderWelcome({ bootstrapped: false })).not.toContain('welcome-gateway-banner');
    expect(renderWelcome({ bootstrapped: true })).toContain('welcome-gateway-banner');
    expect(renderWelcome({ bootstrapped: true, models: [{ id: 'gpt-5' }] })).not.toContain('welcome-gateway-banner');
    expect(renderWelcome({ bootstrapped: true, upstreamBaseUrl: 'https://api.example.com/v1' })).not.toContain('welcome-gateway-banner');
    expect(renderWelcome({ bootstrapped: true, upstreamApiKey: 'sk-test' })).not.toContain('welcome-gateway-banner');
    expect(renderWelcome({ bootstrapped: true, hasUpstreamApiKey: true })).not.toContain('welcome-gateway-banner');
  });

  it('localizes missing-model run_error and attaches Model Settings toast CTA in zh and en', () => {
    const runCase = (
      locale: 'zh' | 'en',
      ev: { type: 'run_error'; sessionId: string; turn: number; message: string; code?: string },
    ) => {
      const pushToast = vi.fn();
      const onOpenModelSettings = vi.fn();
      let sessions: OsmatProductStore['sessions'] = [
        { sessionId: 's1', title: 'New', entries: [], todos: [] } as unknown as OsmatProductStore['sessions'][number],
      ];
      const processor = createRunStreamEventProcessor(
        {
          liveEntriesRef: { current: [] },
          sessionsRef: { current: sessions },
          streamingRunRef: { current: null },
          runEpochRef: { current: 1 },
          manualAbortedRef: { current: false },
          deletedSessionIdsRef: { current: new Set() },
          setSessions: (updater) => {
            sessions = typeof updater === 'function' ? updater(sessions) : updater;
          },
          setStreamingRun: vi.fn(),
          setLastRunAborted: vi.fn(),
          setCheckpoints: vi.fn(),
          setCompiledPrompt: vi.fn(),
          setPendingApprovals: vi.fn(),
          pushToast,
          onOpenModelSettings,
          getLocale: () => locale,
        },
        { sid: 's1', initialRunId: 'r1', myEpoch: 1, initialModel: '', initialMode: 'pi-sovereign', initialEntries: [] },
      );
      processor.handleEvent(ev);
      processor.finalizeTail();
      return { pushToast, onOpenModelSettings, entries: sessions[0]?.entries ?? [] };
    };

    const zhRes = runCase('zh', { type: 'run_error', sessionId: 's1', turn: 0, code: 'no_model', message: 'No model selected.' });
    expect(zhRes.pushToast).toHaveBeenCalledWith(MESSAGES.zh.noModelErrorToast, MESSAGES.zh.openModelSettingsAction, zhRes.onOpenModelSettings);
    const zhAction = zhRes.pushToast.mock.calls[0]?.[2] as (() => void) | undefined;
    zhAction?.();
    expect(zhRes.onOpenModelSettings).toHaveBeenCalledTimes(1);
    expect(zhRes.entries.at(-1)?.content).toBe(MESSAGES.zh.noModelErrorMessage);
    expect(isMissingModelErrorText(zhRes.entries.at(-1)?.content ?? '')).toBe(true);

    const enRes = runCase('en', {
      type: 'run_error',
      sessionId: 's1',
      turn: 0,
      message: 'No model selected or discovered. Configure an API endpoint or select a model in Settings.',
    });
    expect(enRes.pushToast).toHaveBeenCalledWith(MESSAGES.en.noModelErrorToast, MESSAGES.en.openModelSettingsAction, enRes.onOpenModelSettings);
    expect(enRes.entries.at(-1)?.content).toBe(MESSAGES.en.noModelErrorMessage);
    expect(isMissingModelErrorText(enRes.entries.at(-1)?.content ?? '')).toBe(true);

    const otherRes = runCase('zh', { type: 'run_error', sessionId: 's1', turn: 1, message: 'Upstream timeout' });
    expect(otherRes.pushToast).toHaveBeenCalledWith('执行未完成：Upstream timeout');
    expect(isMissingModelErrorText(otherRes.entries.at(-1)?.content ?? '')).toBe(false);
  });
});
