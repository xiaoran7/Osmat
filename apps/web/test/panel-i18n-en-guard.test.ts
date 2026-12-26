/**
 * Behavioral English Render Guard for Secondary Panels & Embedded Device Cards
 * (`panel-i18n-en-guard.test.ts`).
 * Renders real components via `renderToStaticMarkup` inside `I18nProvider` (`locale="en"`)
 * and fails if any unexpected CJK UI copy leaks into English output.
 * Author: Tanner
 */
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  MagpieDashboardSnapshot,
  MagpieKeyLimitResponse,
  MagpieQuotaCard,
  MagpieUsageRequestRow,
  MagpieUsageSummaryResponse,
} from '@osmat/protocol';
import { InsightsActivityHeatmap, InsightsTrendChart } from '../src/components/AgentHubInsightsCharts';
import { AgentHubInsightsPanel, resolveInsightsOutputSpeed } from '../src/components/AgentHubInsightsPanel';
import { AgentHubRemoteCard } from '../src/components/AgentHubRemoteCard';
import { AgentHubRunnerSidecarCard } from '../src/components/AgentHubRunnerSidecarCard';
import { AndroidApkAuditCard } from '../src/components/AndroidApkAuditCard';
import { ContextCollabPanel } from '../src/components/ContextCollabPanel';
import { DevicesAndNodesPage } from '../src/components/DevicesAndNodesPage';
import { MagpiePluginSheet } from '../src/components/MagpiePluginSheet';
import { MagpieStageQuotasTab, MagpieStageUsageTab } from '../src/components/MagpieStageTabs';
import { MagpieTelemetrySheet } from '../src/components/MagpieTelemetrySheet';
import { ThemeToggleButton } from '../src/components/Primitives';
import { RemoteDesktopTopbar } from '../src/components/RemoteDesktopStageChrome';
import { WindowsControlPanel } from '../src/components/WindowsControlPanel';
import { WindowsLiveDriverCard } from '../src/components/WindowsLiveDriverCard';
import {
  I18nProvider,
  MESSAGES,
  type OsmatLocale,
} from '../src/i18n/messages';
import {
  STORE_TOAST_MESSAGES_EN,
  STORE_TOAST_MESSAGES_ZH,
} from '../src/i18n/storeToastMessages';
import type { RemoteRunnerInfo, RemoteUsageDigest } from '../src/lib/agenthubRemoteClient';
import { formatMagpieMcpTestOutput } from '../src/lib/magpieStageHelpers';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';

const CJK_RE = /[\u4e00-\u9fff]/;

function renderInLocale(locale: OsmatLocale, element: ReactElement): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, { locale, setLocale: () => {}, children: element }),
  );
}

function assertNoUnexpectedCjk(html: string, label: string): void {
  const match = html.match(/[^\s<>]*[\u4e00-\u9fff][^\s<>]*/);
  expect(
    CJK_RE.test(html),
    `${label} leaked unexpected CJK in locale="en": ${match ? match[0] : ''}`,
  ).toBe(false);
}

function makeProductStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    selectedWorkspacePath: '/workspace/osmat',
    selectedAgentId: 'osmat',
    selectedModelId: 'gpt-5',
    selectedSessionId: 'sess-1',
    models: [{ id: 'gpt-5', label: 'GPT-5', provider: 'openai' }],
    skills: [
      {
        id: 'skill-code',
        name: 'Code Review',
        description: 'Inspect patches and report regressions.',
        category: 'coding',
        enabled: true,
        source: 'builtin',
        tools: ['read_file', 'search_workspace', 'run_command'],
      },
    ],
    skillsLoading: false,
    sessions: [],
    activeSession: null,
    compiledPrompt: {
      systemPrompt: 'System',
      registeredTools: [
        { name: 'read_file', description: 'Read a file from workspace' },
        { name: 'run_command', description: 'Run a shell command' },
        { name: 'win_click', description: 'Click at Windows desktop coordinates' },
      ],
    },
    hostCapabilities: {
      platform: 'win32',
      workspaceRoot: '/workspace/osmat',
      canRunLocalShell: true,
      canUseWindowsControl: true,
      canUseAndroidAdb: true,
      adbConnectedCount: 1,
      terminalMode: 'interactive',
      osmatVersion: '2.10.7',
    },
    desktopConfig: {
      modelId: 'gpt-5',
      apiBaseUrl: 'https://api.example.com',
      hasApiKey: true,
      agentHubBaseUrl: '',
      agentHubHasToken: false,
    },
    settings: {
      agentHubBaseUrl: '',
      agentHubHasToken: false,
    },
    desktopPrivilege: {
      privilegeMode: 'standard',
      confirmBeforeWrite: true,
      confirmBeforeShell: true,
    },
    commandHistoryRing: [],
    terminalHistory: [],
    terminalOutput: [],
    remoteHub: {
      configured: false,
      loading: false,
      error: '',
      runners: [],
      sessions: [],
      recoverableSessions: [],
      refresh: vi.fn(),
      openRemoteSession: vi.fn(),
      resumeLocalSession: vi.fn(),
      startNewSessionInFolder: vi.fn(),
    },
    pushToast: vi.fn(),
    selectWorkspacePath: vi.fn(),
    createNewSession: vi.fn(),
    refreshWorkspaceGit: vi.fn(),
    refreshSkills: vi.fn(),
    toggleSkill: vi.fn(),
    saveSkill: vi.fn(),
    deleteSkill: vi.fn(),
    openFilePreview: vi.fn(),
    appendComposerQuote: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

function makeMagpieStore(): MagpiePluginStore {
  const limit: MagpieKeyLimitResponse = {
    full: false,
    label: 'team-key',
    dailySpentUsd: 1.25,
    dailyBudgetUsd: 10,
    monthlySpentUsd: 12.5,
    monthlyBudgetUsd: 100,
    rpmLimit: 60,
  };
  const cards: MagpieQuotaCard[] = [
    {
      id: 'card-active',
      label: 'OpenAI Pro',
      provider: 'openai',
      account: 'ops@example.com',
      plan: 'Pro',
      balance: '$24.00',
      stale: true,
      remainingPct: 78,
      windows: [{ label: '5h Window', remainingPct: 78, resetsAt: '2026-12-25T00:00:00Z' }],
    },
    {
      id: 'card-issue',
      label: 'Anthropic Backup',
      provider: 'anthropic',
      account: 'backup@example.com',
      error: '401 Unauthorized',
      windows: [],
    },
    {
      id: 'card-unread',
      label: 'Gemini On-Demand',
      provider: 'gemini',
      account: 'lazy@example.com',
      unread: true,
      windows: [],
    },
  ];
  const usage: MagpieUsageSummaryResponse = {
    ok: true,
    window: '7d',
    requests: 42,
    inputTokens: 120_000,
    outputTokens: 34_000,
    totalTokens: 154_000,
    cacheReadTokens: 18_000,
    costUsd: 1.85,
    byModel: [{ key: 'gpt-5', label: 'gpt-5', requests: 42, totalTokens: 154_000, costUsd: 1.85 }],
    byProvider: [{ key: 'openai', label: 'openai', requests: 42, totalTokens: 154_000, costUsd: 1.85 }],
  };
  const recentRequests: MagpieUsageRequestRow[] = [
    {
      id: 'req-1',
      model: 'gpt-5',
      provider: 'openai',
      inputTokens: 1200,
      outputTokens: 400,
      cacheReadTokens: 300,
      costUsd: 0.02,
      latencyMs: 850,
      status: 200,
    },
  ];
  const dashboard: MagpieDashboardSnapshot = {
    ok: true,
    probedAt: Date.now(),
    heldKeyMode: true,
    degradedEndpoints: ['/quotas'],
    hello: { version: '1.4.0' },
    quotas: { cards },
    limit,
    usage,
    recentRequests,
    concurrency: { ok: true, active: 2, waiting: 1, requests: [] },
    accounts: [{ id: 'acc-1', label: 'primary', provider: 'openai', active: true }],
    trace: [{ id: 'tr-1', model: 'gpt-5', provider: 'openai', status: 200, ttftMs: 120, latencyMs: 540 }],
    mcpServers: [{ name: 'web-search', endpoint: 'https://magpie.example.com/mcp/web-search', description: 'Search' }],
  };
  return {
    config: {
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: 'https://magpie.example.com',
      effectiveBaseUrl: 'https://magpie.example.com',
      hasApiKey: true,
      apiKeyMasked: 'sk-****1234',
      pinnedAccount: '',
      enabledMcpServers: ['web-search'],
    },
    dashboard,
    loadingDashboard: false,
    refreshingQuotas: false,
    savingConfig: false,
    dashboardError: '',
    statuslineError: '',
    window: '7d',
    sheetOpen: true,
    setSheetOpen: vi.fn(),
    setWindow: vi.fn(),
    saveConfig: vi.fn(async () => true),
    probeConnection: vi.fn(async () => ({ ok: true, modelsCount: 5, baseUrl: 'https://magpie.example.com' })),
    refreshDashboard: vi.fn(async () => {}),
    refreshQuotas: vi.fn(async () => {}),
    toggleMcpServer: vi.fn(async () => {}),
    listMcpTools: vi.fn(async () => ({ ok: true, tools: [{ name: 'search' }] })),
  } as unknown as MagpiePluginStore;
}

describe('Modular i18n catalog parity', () => {
  it('keeps identical message keys between zh and en catalogs', () => {
    const zhKeys = Object.keys(MESSAGES.zh).sort();
    const enKeys = Object.keys(MESSAGES.en).sort();
    expect(enKeys).toEqual(zhKeys);
  });

  it('uses action verbs for English plugin toggle buttons distinct from status badges', () => {
    expect(MESSAGES.en.ahInsightsEnabled).toBe('Enabled');
    expect(MESSAGES.en.ahInsightsDisabled).toBe('Disabled');
    expect(MESSAGES.en.ahInsightsEnableAction).toBe('Enable');
    expect(MESSAGES.en.ahInsightsDisableAction).toBe('Disable');
  });

  it('provides English translations without CJK for WindowsLiveDriverCard lock and scan error states', () => {
    for (const key of ['winDesktopLocked', 'winDesktopDisconnected', 'winScanBlocked', 'winListFailedFallback'] as const) {
      expect(MESSAGES.en[key].length).toBeGreaterThan(0);
      assertNoUnexpectedCjk(MESSAGES.en[key], `MESSAGES.en.${key}`);
      expect(MESSAGES.zh[key]).toMatch(CJK_RE);
    }
  });

  it('keeps zero CJK characters in every STORE_TOAST_MESSAGES_EN entry and preserves dynamic values', () => {
    expect(Object.keys(STORE_TOAST_MESSAGES_EN).sort()).toEqual(
      Object.keys(STORE_TOAST_MESSAGES_ZH).sort(),
    );
    for (const [key, entry] of Object.entries(STORE_TOAST_MESSAGES_EN)) {
      if (typeof entry === 'function') {
        const rendered = (entry as (...args: string[]) => string)('src/app.ts', 'feature/i18n');
        expect(rendered.length).toBeGreaterThan(0);
        expect(rendered).toContain('src/app.ts');
        assertNoUnexpectedCjk(rendered, `STORE_TOAST_MESSAGES_EN.${key}`);
      } else {
        expect(entry.length).toBeGreaterThan(0);
        assertNoUnexpectedCjk(entry, `STORE_TOAST_MESSAGES_EN.${key}`);
      }
    }
    expect(STORE_TOAST_MESSAGES_EN.toastCreateSessionFailed()).not.toMatch(CJK_RE);
    expect(STORE_TOAST_MESSAGES_EN.toastWorkspaceSwitched('Osmat', 'main')).toContain('Osmat (main)');
  });
});

describe('Secondary panels English render guard (locale="en")', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders Collaboration panel cleanly in English and Chinese', () => {
    const store = makeProductStore();
    const collabEn = renderInLocale('en', createElement(ContextCollabPanel, { store }));
    assertNoUnexpectedCjk(collabEn, 'ContextCollabPanel(en)');
    expect(collabEn).toContain('Refresh');

    const collabZh = renderInLocale('zh', createElement(ContextCollabPanel, { store }));
    expect(collabZh).toMatch(CJK_RE);
  });

  it('renders DevicesAndNodesPage and embedded device cards cleanly in English', () => {
    const store = makeProductStore();
    const devicesEn = renderInLocale('en', createElement(DevicesAndNodesPage, { store }));
    assertNoUnexpectedCjk(devicesEn, 'DevicesAndNodesPage(en)');
    expect(devicesEn).toContain('Desktop Window Inspection');

    const winDriverEn = renderInLocale('en', createElement(WindowsLiveDriverCard, { open: true }));
    assertNoUnexpectedCjk(winDriverEn, 'WindowsLiveDriverCard(en)');

    const winCtrlEn = renderInLocale('en', createElement(WindowsControlPanel, { open: true }));
    assertNoUnexpectedCjk(winCtrlEn, 'WindowsControlPanel(en)');

    const apkAuditEn = renderInLocale('en', createElement(AndroidApkAuditCard, { open: true }));
    assertNoUnexpectedCjk(apkAuditEn, 'AndroidApkAuditCard(en)');

    const devicesZh = renderInLocale('zh', createElement(DevicesAndNodesPage, { store }));
    expect(devicesZh).toMatch(CJK_RE);
  });

  it('renders AgentHub secondary cards and insights helpers cleanly in English', () => {
    const store = makeProductStore();
    const runners: RemoteRunnerInfo[] = [
      { id: 'runner-1', deviceName: 'Workstation-A', online: true } as RemoteRunnerInfo,
    ];
    const remoteCardEn = renderInLocale('en', createElement(AgentHubRemoteCard, { store }));
    assertNoUnexpectedCjk(remoteCardEn, 'AgentHubRemoteCard(en)');
    expect(remoteCardEn).toContain('AgentHub');

    const sidecarEn = renderInLocale('en', createElement(AgentHubRunnerSidecarCard, { store }));
    assertNoUnexpectedCjk(sidecarEn, 'AgentHubRunnerSidecarCard(en)');

    const insightsEn = renderInLocale(
      'en',
      createElement(AgentHubInsightsPanel, { runners, onToast: () => {} }),
    );
    assertNoUnexpectedCjk(insightsEn, 'AgentHubInsightsPanel(en)');

    const digest: RemoteUsageDigest = {
      tokens: 10000,
      input: 7000,
      output: 3000,
      cache_read: 1200,
      cache_write: 0,
      cost: 0.42,
      calls: 5,
      sessions: 2,
      errors: 0,
      ttft_ms: 1500,
      ttft_n: 3,
      dur_ms: 3000,
      gen_ms: 2000,
      series: [],
      heat: [],
      by: { model: [], agent: [], provider: [] },
    };
    const speedEn = resolveInsightsOutputSpeed(digest, 'en');
    assertNoUnexpectedCjk(`${speedEn.label} ${speedEn.sub}`, 'resolveInsightsOutputSpeed(en)');
    const speedZh = resolveInsightsOutputSpeed(digest, 'zh');
    expect(speedZh.label).toMatch(CJK_RE);

    const trendEn = renderInLocale(
      'en',
      createElement(InsightsTrendChart, {
        series: [
          {
            t: Date.UTC(2026, 11, 24, 10, 0, 0),
            calls: 4,
            input: 800,
            output: 400,
            cache_read: 100,
            cache_write: 0,
            tokens: 1200,
            cost: 0.12,
            errors: 1,
            floor_out: 400,
            floor_ms: 1000,
          },
        ],
        metric: 'cost',
        seriesMaxVal: 1,
      }),
    );
    assertNoUnexpectedCjk(trendEn, 'InsightsTrendChart(en)');

    const heatEn = renderInLocale(
      'en',
      createElement(InsightsActivityHeatmap, {
        heat: [{ date: '2026-12-24', calls: 4, tokens: 1200, cost: 0.12, errors: 1 }],
        heatMaxTokens: 1200,
      }),
    );
    assertNoUnexpectedCjk(heatEn, 'InsightsActivityHeatmap(en)');
  });

  it('renders Magpie plugin sheet, telemetry sheet, stage tabs, and MCP helper cleanly in English', () => {
    const magpiePlugin = makeMagpieStore();
    const sheetEn = renderInLocale(
      'en',
      createElement(MagpiePluginSheet, {
        open: true,
        inline: true,
        onClose: () => {},
        magpiePlugin,
        onToast: () => {},
        onOpenTelemetry: () => {},
      }),
    );
    assertNoUnexpectedCjk(sheetEn, 'MagpiePluginSheet(en)');

    const telemetryEn = renderInLocale(
      'en',
      createElement(MagpieTelemetrySheet, {
        inline: true,
        magpiePlugin,
        onOpenSettings: () => {},
      }),
    );
    assertNoUnexpectedCjk(telemetryEn, 'MagpieTelemetrySheet(en)');

    const cards = magpiePlugin.dashboard!.quotas!.cards;
    const quotasTabEn = renderInLocale(
      'en',
      createElement(MagpieStageQuotasTab, {
        isEn: true,
        enabled: true,
        loadingDashboard: false,
        limit: magpiePlugin.dashboard!.limit!,
        activeQuotaCards: [cards[0]!],
        issueCards: [cards[1]!],
        unreadCards: [cards[2]!],
      }),
    );
    assertNoUnexpectedCjk(quotasTabEn, 'MagpieStageQuotasTab(en)');

    const usageTabEn = renderInLocale(
      'en',
      createElement(MagpieStageUsageTab, {
        win: '7d',
        onChangeWindow: () => {},
        usage: magpiePlugin.dashboard!.usage!,
        requests: magpiePlugin.dashboard!.recentRequests!,
      }),
    );
    assertNoUnexpectedCjk(usageTabEn, 'MagpieStageUsageTab(en)');

    const mcpOutEn = formatMagpieMcpTestOutput('web-search', { ok: true, tools: [{ name: 'search' }] }, 'en');
    assertNoUnexpectedCjk(mcpOutEn, 'formatMagpieMcpTestOutput(en)');
    expect(mcpOutEn).toContain('found 1 tool');
  });

  it('renders Primitives ThemeToggleButton and RemoteDesktopTopbar cleanly in English', () => {
    const themeEn = renderInLocale('en', createElement(ThemeToggleButton));
    assertNoUnexpectedCjk(themeEn, 'ThemeToggleButton(en)');

    const topbarEn = renderInLocale(
      'en',
      createElement(RemoteDesktopTopbar, {
        isEn: true,
        deviceName: 'Studio-PC',
        connected: true,
        reconnecting: false,
        stats: { fps: 30, kbps: 1200, rttMs: 18, width: 1920, height: 1080 },
        monitors: [{ id: 0, name: 'Main', width: 1920, height: 1080, isPrimary: true }],
        activeMonitorId: 0,
        quality: 'balanced',
        onSwitchMonitor: () => {},
        onChangeQuality: () => {},
        onOpenClipboard: () => {},
        onSendShortcut: () => {},
        onToggleFullscreen: () => {},
        onDisconnect: () => {},
        onBack: () => {},
      }),
    );
    assertNoUnexpectedCjk(topbarEn, 'RemoteDesktopTopbar(en)');
  });
});
