/**
 * Regression tests for Web platform-gateway sidebar footer status (`OsmatRemoteSidebar`)
 * and localized banner error classification (`formatAgentHubBannerError`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OsmatRemoteSidebar } from '../src/components/OsmatRemoteSidebar';
import { I18nProvider, MESSAGES, type OsmatLocale } from '../src/i18n/messages';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteFold';
import { formatAgentHubBannerError } from '../src/lib/agenthubWorkspaceFormat';
import { deriveGatewayPhase, type AgentHubGatewayPhase } from '../src/state/agentHubFsm';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { ConnectionRuntimeMode, OsmatProductStore } from '../src/types/product';
import { formatGatewayPhaseLabel } from '../src/utils/copyLabels';

const CJK_RE = /[\u4e00-\u9fff]/;

function makeRunner(id = 'runner-1'): RemoteRunnerInfo {
  return {
    id,
    deviceName: 'workstation-1',
    online: true,
    hostGeneration: 'gen-1',
    workspaces: [],
    workspaceLabels: {},
    remoteFsSupported: true,
    candidates: [],
  };
}

function makeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'platform-gateway',
    connectionLabel: '云端网关已连接',
    gatewayBaseUrl: '',
    androidStatus: null,
    magpieConnected: false,
    drawerOpen: false,
    sidebarCollapsed: false,
    sidebarWidth: 280,
    sessions: [],
    activeSession: null,
    pendingApproval: null,
    pendingApprovalsBySession: {},
    settings: {
      agentHubBaseUrl: 'https://gateway.example.invalid',
    },
    setDrawerOpen: () => {},
    toggleSidebarCollapsed: () => {},
    setSidebarWidth: () => {},
    setCommandPaletteOpen: () => {},
    setSettingsOpen: () => {},
    selectSession: () => {},
    openWelcome: () => {},
    refreshBootstrap: async () => {},
    resolvePendingApproval: async () => {},
    ...overrides,
  } as unknown as OsmatProductStore;
}

function makeAgentHub(overrides: Partial<AgentHubGlobalStore> = {}): AgentHubGlobalStore {
  return {
    configured: true,
    loading: false,
    error: '',
    streamState: 'disconnected',
    browserOnline: true,
    gatewayPhase: 'live',
    runners: [],
    onlineRunners: [],
    sessions: [],
    activeTarget: null,
    allPendingApprovals: [],
    allPendingQuestions: [],
    pendingCountForSession: () => 0,
    refreshSnapshot: async () => {},
    clearRemoteTarget: () => {},
    ...overrides,
  } as unknown as AgentHubGlobalStore;
}

function renderSidebarFooter(
  locale: OsmatLocale,
  store: OsmatProductStore,
  agentHub: AgentHubGlobalStore,
): { html: string; buttonHtml: string; dotClass: string; labelText: string } {
  const html = renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale, setLocale: () => {} },
      createElement(OsmatRemoteSidebar, {
        store,
        agentHub,
        isMobile: false,
      }),
    ),
  );
  const btnMatch = html.match(/<button[^>]*class="sidebar-quiet-status"[^>]*>([\s\S]*?)<\/button>/);
  expect(btnMatch, 'Expected .sidebar-quiet-status button in OsmatRemoteSidebar').not.toBeNull();
  const buttonHtml = btnMatch![0];
  const dotMatch = buttonHtml.match(/class="([^"]*remote-status-dot[^"]*)"/);
  const spanMatch = buttonHtml.match(/<\/span><span>([^<]*)<\/span>/);
  return {
    html,
    buttonHtml,
    dotClass: dotMatch?.[1] ?? '',
    labelText: spanMatch?.[1] ?? '',
  };
}

describe('OsmatRemoteSidebar platform-gateway footer status', () => {
  const nonLivePhases: ReadonlyArray<Exclude<AgentHubGatewayPhase, 'live'>> = [
    'offline_cached',
    'auth_required',
    'error',
    'connecting',
    'reconnecting',
    'unconfigured',
  ];

  it.each(nonLivePhases)(
    'renders inactive dot and localized non-connected label for phase "%s" in zh and en',
    (phase) => {
      for (const locale of ['zh', 'en'] as const) {
        const expected = formatGatewayPhaseLabel(phase, locale);
        const { dotClass, labelText } = renderSidebarFooter(
          locale,
          makeStore({ connectionMode: 'platform-gateway' }),
          makeAgentHub({ gatewayPhase: phase, streamState: 'disconnected', onlineRunners: [] }),
        );
        expect(dotClass.split(/\s+/)).not.toContain('online');
        expect(labelText).toBe(expected);
        expect(labelText).not.toContain('Cloud gateway connected');
        expect(labelText).not.toContain('云端网关已连接');
        if (locale === 'en') {
          expect(CJK_RE.test(labelText)).toBe(false);
        }
      }
    },
  );

  it('does not render green dot or stale "1 online" count when browser is offline with a cached runner', () => {
    const staleRunner = makeRunner('cached-pc');
    for (const phase of ['offline_cached', 'error'] as const) {
      for (const locale of ['zh', 'en'] as const) {
        const { dotClass, labelText } = renderSidebarFooter(
          locale,
          makeStore({ connectionMode: 'platform-gateway' }),
          makeAgentHub({
            gatewayPhase: phase,
            browserOnline: false,
            streamState: 'connected',
            runners: [staleRunner],
            onlineRunners: [staleRunner],
          }),
        );
        expect(dotClass.split(/\s+/)).not.toContain('online');
        expect(labelText).toBe(formatGatewayPhaseLabel(phase, locale));
        expect(labelText).not.toContain('1 online');
        expect(labelText).not.toContain('1 台工作站在线');
      }
    }
  });

  it('renders localized zh/en sign-in required labels for auth_required and preserves offline_cached precedence over authPaused', () => {
    expect(formatGatewayPhaseLabel('auth_required', 'zh')).toBe('需要重新登录');
    expect(formatGatewayPhaseLabel('auth_required', 'en')).toBe('Sign-in required');
    expect(CJK_RE.test(formatGatewayPhaseLabel('auth_required', 'en'))).toBe(false);

    expect(deriveGatewayPhase({
      configured: true,
      browserOnline: true,
      loading: false,
      error: 'AgentHub 登录已失效 (HTTP 401)',
      streamState: 'disconnected',
      hasCachedData: true,
      authPaused: true,
    })).toBe('auth_required');

    expect(deriveGatewayPhase({
      configured: true,
      browserOnline: false,
      loading: false,
      error: 'AgentHub 登录已失效 (HTTP 401)',
      streamState: 'disconnected',
      hasCachedData: true,
      authPaused: true,
    })).toBe('offline_cached');
  });

  it('renders green online dot and runner count or connected label only when gatewayPhase is "live"', () => {
    for (const locale of ['zh', 'en'] as const) {
      const zeroRunners = renderSidebarFooter(
        locale,
        makeStore({ connectionMode: 'platform-gateway' }),
        makeAgentHub({ gatewayPhase: 'live', streamState: 'connected', onlineRunners: [] }),
      );
      expect(zeroRunners.dotClass.split(/\s+/)).toContain('online');
      expect(zeroRunners.labelText).toBe(locale === 'en' ? 'Cloud gateway connected' : '云端网关已连接');

      const twoRunners = renderSidebarFooter(
        locale,
        makeStore({ connectionMode: 'platform-gateway' }),
        makeAgentHub({
          gatewayPhase: 'live',
          streamState: 'connected',
          onlineRunners: [makeRunner('r1'), makeRunner('r2')],
        }),
      );
      expect(twoRunners.dotClass.split(/\s+/)).toContain('online');
      expect(twoRunners.labelText).toBe(locale === 'en' ? '2 online' : '2 台工作站在线');
    }
  });

  it('preserves non-platform-gateway connection modes (server-hub, android-standalone, browser-local)', () => {
    const cases: ReadonlyArray<{
      mode: ConnectionRuntimeMode;
      zhLabel: string;
      enExpected: string;
      expectOnline: boolean;
    }> = [
      { mode: 'server-hub', zhLabel: '本地中心已连接', enExpected: MESSAGES.en.connLocalHub, expectOnline: true },
      { mode: 'android-standalone', zhLabel: '手机端离线模式', enExpected: MESSAGES.en.connPhoneStandalone, expectOnline: true },
      { mode: 'browser-local', zhLabel: '浏览器本地模式', enExpected: MESSAGES.en.connBrowserLocal, expectOnline: false },
    ];
    for (const item of cases) {
      const zh = renderSidebarFooter(
        'zh',
        makeStore({ connectionMode: item.mode, connectionLabel: item.zhLabel }),
        makeAgentHub({ gatewayPhase: 'error', onlineRunners: [] }),
      );
      expect(zh.dotClass.split(/\s+/).includes('online')).toBe(item.expectOnline);
      expect(zh.labelText).toBe(item.zhLabel);

      const en = renderSidebarFooter(
        'en',
        makeStore({ connectionMode: item.mode, connectionLabel: item.zhLabel }),
        makeAgentHub({ gatewayPhase: 'error', onlineRunners: [] }),
      );
      expect(en.dotClass.split(/\s+/).includes('online')).toBe(item.expectOnline);
      expect(en.labelText).toBe(item.enExpected);
    }
  });
});

describe('formatAgentHubBannerError classification in zh and en', () => {
  it('classifies HTTP 408 and timeout errors into the localized timeout branch without CJK leaks in en', () => {
    const timeoutSamples = [
      'HTTP 408',
      'REQUEST_TIMEOUT',
      '请求超时（30s），请检查网络连接或网关状态后重试',
      '请求超时，请检查网络连接或网关状态后重试',
      'AgentHub 网关离线 (HTTP 408)',
    ];
    for (const raw of timeoutSamples) {
      const zh = formatAgentHubBannerError(raw, false);
      const en = formatAgentHubBannerError(raw, true);
      expect(zh.summary).toContain('连接超时');
      expect(zh.detail).toBe(raw);
      expect(en.summary).toContain('timed out');
      expect(en.summary).toContain('retrying');
      expect(CJK_RE.test(en.summary)).toBe(false);
      expect(en.detail).toBe(raw);
    }
  });

  it('classifies Chrome Failed to fetch, Safari Load failed, Firefox NetworkError, and Chinese network errors into unreachable', () => {
    const networkSamples = [
      'Failed to fetch',
      'TypeError: Failed to fetch',
      '网络连接失败（Failed to fetch）',
      'Load failed',
      'TypeError: Load failed',
      '网络连接失败（Load failed）',
      'NetworkError when attempting to fetch resource.',
      '网络连接失败，请检查网关连通性后重试',
      'AgentHub 网关离线',
    ];
    for (const raw of networkSamples) {
      const zh = formatAgentHubBannerError(raw, false);
      const en = formatAgentHubBannerError(raw, true);
      expect(zh.summary).toContain('暂时不可达');
      expect(zh.detail).toBe(raw);
      expect(en.summary).toContain('unreachable');
      expect(en.summary).toContain('retrying');
      expect(CJK_RE.test(en.summary)).toBe(false);
      expect(en.detail).toBe(raw);
    }
  });

  it('classifies 401, 429, and 503 gateway errors accurately in both zh and en', () => {
    const err401 = 'AgentHub 登录已失效，请重新登录 (HTTP 401 · unauthorized): Token expired';
    expect(formatAgentHubBannerError(err401, false).summary).toContain('登录已失效');
    const en401 = formatAgentHubBannerError(err401, true);
    expect(en401.summary).toContain('sign-in expired');
    expect(CJK_RE.test(en401.summary)).toBe(false);

    const err429 = 'AgentHub 网关请求过于频繁，正在退避重试 (HTTP 429 · rate_limited)';
    expect(formatAgentHubBannerError(err429, false).summary).toContain('请求过于频繁');
    const en429 = formatAgentHubBannerError(err429, true);
    expect(en429.summary).toContain('rate-limited');
    expect(CJK_RE.test(en429.summary)).toBe(false);

    for (const err503 of ['HTTP 503 Service Unavailable', 'AgentHub 网关离线 (HTTP 503)']) {
      expect(formatAgentHubBannerError(err503, false).summary).toContain('暂时异常');
      const en503 = formatAgentHubBannerError(err503, true);
      expect(en503.summary).toContain('temporarily unavailable');
      expect(CJK_RE.test(en503.summary)).toBe(false);
    }
  });

  it('does not misclassify port numbers like 4080 as HTTP 408 timeout', () => {
    const res = formatAgentHubBannerError('Upstream error at http://localhost:4080/health', true);
    expect(res.summary).not.toContain('timed out');
  });
});
