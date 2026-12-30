/**
 * Osmat — Unit regressions for first-launch welcome setup banner and
 * missing-model (`no_model`) error localization & one-click recovery.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import {
  OsmatWelcome,
  deriveWelcomeGatewayBannerState,
  runWelcomeGatewayBannerAction,
} from '../src/components/OsmatWelcome';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import { I18nProvider, MESSAGES } from '../src/i18n/messages';
import {
  createRunStreamEventProcessor,
  isMissingModelErrorText,
} from '../src/state/productRunStreamProcessor';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { SessionTreeEntry } from '@osmat/protocol';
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

    // Pre-bootstrap defaults (browser-local + magpieConnected: false) must not flash the setup card
    expect(renderWelcome({ connectionMode: 'browser-local', magpieConnected: false, bootstrapped: false })).not.toContain('quick-provider-setup-card');
    expect(renderWelcome({ connectionMode: 'browser-local', magpieConnected: false, bootstrapped: true })).toContain('quick-provider-setup-card');
    expect(renderWelcome({ connectionMode: 'android-standalone', bootstrapped: false })).not.toContain('quick-provider-setup-card');
    expect(renderWelcome({ connectionMode: 'android-standalone', bootstrapped: true })).toContain('quick-provider-setup-card');

    // server-hub states render inline QuickProviderSetupCard instead of one-line welcome-gateway-banner
    expect(renderWelcome({ bootstrapped: false })).not.toContain('quick-provider-setup-card');
    const unconfiguredHub = renderWelcome({ bootstrapped: true });
    expect(unconfiguredHub).toContain('quick-provider-setup-card');
    expect(unconfiguredHub).not.toContain('welcome-gateway-banner');
    expect(renderWelcome({ bootstrapped: true, models: [{ id: 'gpt-5' }] })).not.toContain('quick-provider-setup-card');
    expect(renderWelcome({ bootstrapped: true, upstreamBaseUrl: 'https://api.example.com/v1' })).not.toContain('quick-provider-setup-card');
    expect(renderWelcome({ bootstrapped: true, upstreamApiKey: 'sk-test' })).not.toContain('quick-provider-setup-card');
    expect(renderWelcome({ bootstrapped: true, hasUpstreamApiKey: true })).not.toContain('quick-provider-setup-card');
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
    expect(otherRes.entries.at(-1)?.isError).toBe(true);
    expect(otherRes.entries.at(-1)?.errorCode).toBe('timeout_network');
  });

  it('localizes classified run_error in en/zh, preserves partial streamed text, and ignores manual aborts', () => {
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
        cancelAnimationFrame: () => {},
      },
    });
    try {
      const runSequence = (
        locale: 'zh' | 'en',
        events: Array<
          | { type: 'text_delta'; sessionId: string; turn: number; delta: string }
          | { type: 'run_error'; sessionId: string; turn: number; message: string; code?: string; aborted?: boolean }
        >,
      ) => {
        const pushToast = vi.fn();
        const onOpenModelSettings = vi.fn();
        const setLastRunAborted = vi.fn();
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
            setLastRunAborted,
            setCheckpoints: vi.fn(),
            setCompiledPrompt: vi.fn(),
            setPendingApprovals: vi.fn(),
            pushToast,
            onOpenModelSettings,
            getLocale: () => locale,
          },
          { sid: 's1', initialRunId: 'r1', myEpoch: 1, initialModel: 'm1', initialMode: 'pi-sovereign', initialEntries: [] },
        );
        for (const ev of events) processor.handleEvent(ev);
        processor.finalizeTail();
        return { pushToast, onOpenModelSettings, setLastRunAborted, entries: sessions[0]?.entries ?? [] };
      };

      // English auth error attaches Model Settings toast action and flags entry
      const enAuth = runSequence('en', [
        { type: 'run_error', sessionId: 's1', turn: 1, code: 'auth', message: 'HTTP 401 Unauthorized' },
      ]);
      expect(enAuth.pushToast).toHaveBeenCalledWith(
        `${MESSAGES.en.runErrorToastPrefix}HTTP 401 Unauthorized`,
        MESSAGES.en.openModelSettingsAction,
        enAuth.onOpenModelSettings,
      );
      expect(enAuth.entries.at(-1)?.content).toBe(`${MESSAGES.en.runErrorMessagePrefix}HTTP 401 Unauthorized`);
      expect(enAuth.entries.at(-1)?.isError).toBe(true);
      expect(enAuth.entries.at(-1)?.errorCode).toBe('auth');

      // Partial streamed text before error remains intact while entry is marked isError + errorCode
      const partial = runSequence('zh', [
        { type: 'text_delta', sessionId: 's1', turn: 1, delta: 'Partial answer before drop' },
        { type: 'run_error', sessionId: 's1', turn: 1, message: 'HTTP 429 Too Many Requests' },
      ]);
      expect(partial.entries.at(-1)?.content).toBe('Partial answer before drop');
      expect(partial.entries.at(-1)?.isError).toBe(true);
      expect(partial.entries.at(-1)?.errorCode).toBe('rate_limit');

      // Manual abort must not mark entry as error or emit error toast
      const aborted = runSequence('en', [
        { type: 'text_delta', sessionId: 's1', turn: 1, delta: 'Stopped mid-way' },
        { type: 'run_error', sessionId: 's1', turn: 1, message: 'Aborted by user', aborted: true },
      ]);
      expect(aborted.setLastRunAborted).toHaveBeenCalledWith(true);
      expect(aborted.pushToast).not.toHaveBeenCalled();
      expect(aborted.entries.at(-1)?.isError).toBeUndefined();
      expect(aborted.entries.at(-1)?.errorCode).toBeUndefined();
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: prevWindow });
    }
  });

  it('renders localized inline diagnosis, Retry, and conditional Model Settings in OsmatRemoteTimeline', () => {
    const renderTimeline = (opts: {
      locale: 'zh' | 'en';
      entries: SessionTreeEntry[];
      streaming?: boolean;
    }) => {
      const store = {
        activeSession: {
          sessionId: 's1',
          title: 'Error Recovery Test',
          modelId: 'm1',
          activeLeafId: opts.entries.at(-1)?.id ?? null,
          entries: opts.entries,
          todos: [],
        },
        models: [{ id: 'm1', displayName: 'Test Model' }],
        streamingRun: opts.streaming ? { sessionId: 'other', runId: 'r-other', todos: [], activeTools: [] } : null,
        sessionHistory: 'ready',
        findInChatOpen: false,
        findInChatQuery: '',
        searchJumpTarget: null,
        clearSearchJumpTarget: () => {},
        addQuote: () => {},
        sendPrompt: async () => {},
        selectSession: () => {},
        setFindInChatOpen: () => {},
        setFindInChatQuery: () => {},
        regenerateFromEntry: vi.fn(),
        retryLastTurn: vi.fn(),
      } as unknown as OsmatProductStore;

      return renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: opts.locale, setLocale: () => {} },
          createElement(OsmatRemoteTimeline, {
            store,
            isMobile: false,
            chatPrefs: DEFAULT_UI_PREFS.chat,
            onOpenModelSettings: vi.fn(),
          }),
        ),
      );
    };

    const userEntry: SessionTreeEntry = {
      id: 'u1', parentId: null, timestamp: '2026-12-25T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Hello',
    };

    // Auth failure in English: diagnosis + Retry + Model Settings
    const authHtml = renderTimeline({
      locale: 'en',
      entries: [
        userEntry,
        { id: 'a1', parentId: 'u1', timestamp: '2026-12-25T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Run encountered an error: HTTP 401 Unauthorized', isError: true, errorCode: 'auth' },
      ],
    });
    expect(authHtml).toContain('run-error-recovery');
    expect(authHtml).toContain('data-error-code="auth"');
    expect(authHtml).toContain(MESSAGES.en.runErrorDiagnosis.auth.label);
    expect(authHtml).toContain(MESSAGES.en.runErrorDiagnosis.auth.hint);
    expect(authHtml).toContain(MESSAGES.en.runErrorRetryAction);
    expect(authHtml).toContain(MESSAGES.en.openModelSettingsAction);

    // Timeout failure in Chinese: diagnosis + Retry, NO Model Settings; disabled when streaming
    const timeoutHtml = renderTimeline({
      locale: 'zh',
      streaming: true,
      entries: [
        userEntry,
        { id: 'a2', parentId: 'u1', timestamp: '2026-12-25T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: '执行遇到问题：Upstream timeout', isError: true, errorCode: 'timeout_network' },
      ],
    });
    expect(timeoutHtml).toContain('data-error-code="timeout_network"');
    expect(timeoutHtml).toContain(MESSAGES.zh.runErrorDiagnosis.timeout_network.label);
    expect(timeoutHtml).toContain(MESSAGES.zh.runErrorRetryAction);
    expect(timeoutHtml).not.toContain(MESSAGES.zh.openModelSettingsAction);
    expect(timeoutHtml).toContain('disabled=""');

    // Legacy persisted failed entry without errorCode falls back to classifyRunError({ message })
    const legacyHtml = renderTimeline({
      locale: 'zh',
      entries: [
        userEntry,
        { id: 'a3', parentId: 'u1', timestamp: '2026-12-25T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'HTTP 429 Too Many Requests', toolStatus: 'failed' },
      ],
    });
    expect(legacyHtml).toContain('data-error-code="rate_limit"');
    expect(legacyHtml).toContain(MESSAGES.zh.runErrorDiagnosis.rate_limit.label);
    expect(legacyHtml).toContain(MESSAGES.zh.openModelSettingsAction);

    // Normal assistant reply must not show error recovery block
    const normalHtml = renderTimeline({
      locale: 'en',
      entries: [
        userEntry,
        { id: 'a4', parentId: 'u1', timestamp: '2026-12-25T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'All good.' },
      ],
    });
    expect(normalHtml).not.toContain('run-error-recovery');
  });

  it('derives distinct platform-gateway banner states, renders zh/en copy, and adds urgent approval title tooltip', () => {
    const runner = { id: 'r1', deviceName: 'Workstation-1', online: false } as unknown as AgentHubGlobalStore['runners'][number];
    const onlineRunner = { id: 'r2', deviceName: 'Workstation-2', online: true } as unknown as AgentHubGlobalStore['runners'][number];

    const confirmed = { lastSyncedAt: 42, fromCache: false, snapshotPartial: false };
    expect(deriveWelcomeGatewayBannerState(false, { ...confirmed, loading: false, error: 'boom', runners: [], onlineRunners: [] })).toEqual({ kind: 'none' });
    expect(deriveWelcomeGatewayBannerState(true, { ...confirmed, loading: true, error: '', runners: [], onlineRunners: [] })).toEqual({ kind: 'none' });
    expect(deriveWelcomeGatewayBannerState(true, { ...confirmed, loading: true, error: 'boom', runners: [], onlineRunners: [] })).toEqual({
      kind: 'gateway-retrying',
      error: 'boom',
    });
    expect(deriveWelcomeGatewayBannerState(true, { ...confirmed, loading: false, error: '502 Bad Gateway', runners: [], onlineRunners: [] })).toEqual({
      kind: 'gateway-error',
      error: '502 Bad Gateway',
    });
    expect(deriveWelcomeGatewayBannerState(true, { ...confirmed, loading: false, error: '   ', runners: [], onlineRunners: [] })).toEqual({
      kind: 'no-workstation',
    });
    expect(deriveWelcomeGatewayBannerState(true, { ...confirmed, loading: false, error: '', runners: [runner, runner], onlineRunners: [] })).toEqual({
      kind: 'workstations-offline',
      pairedCount: 2,
    });
    expect(deriveWelcomeGatewayBannerState(true, { ...confirmed, loading: false, error: '', runners: [onlineRunner], onlineRunners: [onlineRunner] })).toEqual({
      kind: 'none',
    });
    const unknown = { loading: false, error: '', runners: [], onlineRunners: [] };
    expect(deriveWelcomeGatewayBannerState(true, { ...unknown, ...confirmed, lastSyncedAt: null })).toEqual({ kind: 'none' });
    expect(deriveWelcomeGatewayBannerState(true, { ...unknown, ...confirmed, fromCache: true, runners: [runner] })).toEqual({ kind: 'none' });
    expect(deriveWelcomeGatewayBannerState(true, { ...unknown, ...confirmed, snapshotPartial: true })).toEqual({ kind: 'none' });
    expect(deriveWelcomeGatewayBannerState(true, { ...unknown, ...confirmed, lastSyncedAt: null, error: 'offline' })).toEqual({
      kind: 'gateway-error',
      error: 'offline',
    });

    const gatewayStore = {
      connectionMode: 'platform-gateway',
      magpieConnected: false,
      bootstrapped: true,
      models: [],
      settings: { upstreamBaseUrl: '', upstreamApiKey: '', hasUpstreamApiKey: false },
      setSettingsOpen: vi.fn(),
    } as unknown as OsmatProductStore;

    const renderGatewayWelcome = (
      locale: 'zh' | 'en',
      agentHub: Partial<AgentHubGlobalStore>,
    ) =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale, setLocale: () => {} },
          createElement(OsmatWelcome, {
            store: gatewayStore,
            agentHub: {
              configured: true,
              loading: false,
              error: '',
              lastSyncedAt: 42,
              fromCache: false,
              snapshotPartial: false,
              runners: [],
              onlineRunners: [],
              allPendingApprovals: [],
              allPendingQuestions: [],
              refreshSnapshot: vi.fn(async () => {}),
              ...agentHub,
            } as unknown as AgentHubGlobalStore,
            isMobile: true,
            onOpenWorkstationSettings: vi.fn(),
          }),
        ),
      );

    // (a) Gateway error state (zh & en)
    const errZh = renderGatewayWelcome('zh', { error: 'Network offline', runners: [runner], onlineRunners: [] });
    expect(errZh).toContain('welcome-gateway-banner');
    expect(errZh).toContain('网关连接异常');
    expect(errZh).not.toContain('绑定电脑设备');
    expect(errZh).not.toContain('aria-busy="true"');
    expect(errZh).not.toContain('aria-disabled="true"');
    const errEn = renderGatewayWelcome('en', { error: 'Network offline', runners: [], onlineRunners: [] });
    expect(errEn).toContain('Gateway connection failed');
    expect(errEn).not.toContain('No paired workstation');

    // (a2) Gateway retrying state keeps button mounted with inline busy semantics and no native disabled
    const retryingZh = renderGatewayWelcome('zh', { loading: true, error: 'Network offline', runners: [], onlineRunners: [] });
    expect(retryingZh).toContain('welcome-gateway-banner');
    expect(retryingZh).toContain('网关连接异常 · 正在重试同步…');
    expect(retryingZh).toContain('aria-busy="true"');
    expect(retryingZh).toContain('aria-disabled="true"');
    expect(retryingZh).toContain('aria-live="polite"');
    expect(retryingZh).not.toMatch(/<button[^>]*welcome-gateway-banner[^>]*\sdisabled(?:=|\s|>)/);
    const retryingEn = renderGatewayWelcome('en', { loading: true, error: 'Network offline', runners: [], onlineRunners: [] });
    expect(retryingEn).toContain('Gateway connection failed · Retrying…');
    expect(retryingEn).toContain('aria-busy="true"');
    expect(retryingEn).toContain('aria-disabled="true"');
    expect(retryingEn).not.toMatch(/<button[^>]*welcome-gateway-banner[^>]*\sdisabled(?:=|\s|>)/);

    // (b) Paired workstations offline state (zh & en)
    const offlineZh = renderGatewayWelcome('zh', { runners: [runner, runner], onlineRunners: [] });
    expect(offlineZh).toContain('已绑定 2 台工作站均离线');
    expect(offlineZh).not.toContain('尚未绑定工作站');
    const offlineEnSingle = renderGatewayWelcome('en', { runners: [runner], onlineRunners: [] });
    expect(offlineEnSingle).toContain('1 paired workstation offline');
    const offlineEnPlural = renderGatewayWelcome('en', { runners: [runner, runner], onlineRunners: [] });
    expect(offlineEnPlural).toContain('2 paired workstations offline');

    // Unknown/partial/cached data must not assert a workstation is unpaired or offline.
    expect(renderGatewayWelcome('zh', { lastSyncedAt: null })).not.toContain('尚未绑定工作站');
    expect(renderGatewayWelcome('en', { fromCache: true, runners: [runner] })).not.toContain('paired workstation offline');
    expect(renderGatewayWelcome('en', { snapshotPartial: true })).not.toContain('No paired workstation');

    // (c) No paired workstation state (zh & en)
    const unpairedZh = renderGatewayWelcome('zh', { runners: [], onlineRunners: [] });
    expect(unpairedZh).toContain('尚未绑定工作站 · 前往设置绑定电脑设备');
    const unpairedEn = renderGatewayWelcome('en', { runners: [], onlineRunners: [] });
    expect(unpairedEn).toContain('No paired workstation yet · Open Settings to pair a computer');

    // (d) Urgent approval inner span exposes full preview string via title attribute
    const longCommand = 'npm run verify --workspace @osmat/web -- --reporter=verbose --bail=1 --runInBand';
    const urgentHtml = renderGatewayWelcome('en', {
      runners: [onlineRunner],
      onlineRunners: [onlineRunner],
      allPendingApprovals: [
        {
          id: 'ap-1',
          runnerId: 'r2',
          hubSessionId: 's-1',
          toolName: 'exec_command',
          commandPreview: longCommand,
          sessionTitle: 'Build session',
        } as unknown as AgentHubGlobalStore['allPendingApprovals'][number],
      ],
    });
    expect(urgentHtml).toContain('class="welcome-urgent-inline-copy"');
    expect(urgentHtml).toContain(`title="exec_command · ${longCommand}"`);

    // (e) Pending question urgent strip also exposes full preview title and coexists with gateway-error banner
    const longQuestionPrompt = 'Confirm applying database migration 20261226_add_index across production replicas?';
    const questionWithGatewayErrorHtml = renderGatewayWelcome('zh', {
      error: '502 Bad Gateway',
      runners: [onlineRunner],
      onlineRunners: [onlineRunner],
      allPendingApprovals: [],
      allPendingQuestions: [
        {
          questionId: 'q-1',
          runnerId: 'r2',
          hubSessionId: 's-2',
          header: '生产迁移确认',
          prompt: longQuestionPrompt,
          sessionTitle: 'DB migration',
          options: [],
          multiSelect: false,
        } as unknown as AgentHubGlobalStore['allPendingQuestions'][number],
      ],
    });
    expect(questionWithGatewayErrorHtml).toContain('welcome-gateway-banner');
    expect(questionWithGatewayErrorHtml).toContain('网关连接异常');
    expect(questionWithGatewayErrorHtml).toContain('welcome-urgent-inline');
    expect(questionWithGatewayErrorHtml).toContain(`title="生产迁移确认 · ${longQuestionPrompt}"`);
    expect(questionWithGatewayErrorHtml).toContain('立即回复');

    // Click dispatch: gateway-error invokes refreshSnapshot (with settings fallback), offline/unpaired open workstation settings
    const refreshSnapshot = vi.fn(async () => {});
    const onOpenWorkstationSettings = vi.fn();
    const onOpenModelSettings = vi.fn();
    const openFallbackSettings = vi.fn();

    runWelcomeGatewayBannerAction(
      { kind: 'gateway-retrying', error: 'timeout' },
      { refreshSnapshot, onOpenWorkstationSettings, onOpenModelSettings, openFallbackSettings },
    );
    expect(refreshSnapshot).not.toHaveBeenCalled();
    expect(onOpenWorkstationSettings).not.toHaveBeenCalled();
    expect(onOpenModelSettings).not.toHaveBeenCalled();
    expect(openFallbackSettings).not.toHaveBeenCalled();

    runWelcomeGatewayBannerAction(
      { kind: 'gateway-error', error: 'timeout' },
      { refreshSnapshot, onOpenWorkstationSettings, onOpenModelSettings, openFallbackSettings },
    );
    expect(refreshSnapshot).toHaveBeenCalledTimes(1);
    expect(onOpenWorkstationSettings).not.toHaveBeenCalled();

    runWelcomeGatewayBannerAction(
      { kind: 'gateway-error', error: 'timeout' },
      { onOpenWorkstationSettings, onOpenModelSettings, openFallbackSettings },
    );
    expect(onOpenWorkstationSettings).toHaveBeenCalledTimes(1);

    runWelcomeGatewayBannerAction(
      { kind: 'workstations-offline', pairedCount: 2 },
      { refreshSnapshot, onOpenWorkstationSettings, onOpenModelSettings, openFallbackSettings },
    );
    expect(onOpenWorkstationSettings).toHaveBeenCalledTimes(2);

    runWelcomeGatewayBannerAction(
      { kind: 'no-workstation' },
      { refreshSnapshot, onOpenModelSettings, openFallbackSettings },
    );
    expect(openFallbackSettings).toHaveBeenCalledTimes(1);
  });
});
