/**
 * Behavioral English Render Guard for Secondary Panels, Embedded Device Cards,
 * Tools Catalog & Root Error Boundary (`panel-i18n-en-guard.test.ts`).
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
import { ContextWorkspaceFilesPanel } from '../src/components/ContextWorkspaceFilesPanel';
import { DevicesAndNodesPage } from '../src/components/DevicesAndNodesPage';
import { MagpiePluginSheet } from '../src/components/MagpiePluginSheet';
import { MagpieStageQuotasTab, MagpieStageUsageTab } from '../src/components/MagpieStageTabs';
import { MagpieTelemetrySheet } from '../src/components/MagpieTelemetrySheet';
import { OsmatErrorBoundary } from '../src/components/OsmatErrorBoundary';
import { ThemeToggleButton } from '../src/components/Primitives';
import { PromptSkillsMemoryPage } from '../src/components/PromptSkillsMemoryPage';
import { RemoteDesktopTopbar } from '../src/components/RemoteDesktopStageChrome';
import { TerminalAndPrivilegePage } from '../src/components/TerminalAndPrivilegePage';
import { WindowsControlPanel } from '../src/components/WindowsControlPanel';
import { WindowsLiveDriverCard } from '../src/components/WindowsLiveDriverCard';
import {
  I18nProvider,
  MESSAGES,
  TOOL_DESCRIPTIONS_EN,
  TOOL_DESCRIPTIONS_ZH,
  classifyToolGroup,
  getAndroidNativeToolSchemas,
  getToolDescription,
  type OsmatLocale,
} from '../src/i18n/messages';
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

describe('Modular i18n catalog parity & tools catalog', () => {
  it('keeps identical message keys between zh and en catalogs', () => {
    const zhKeys = Object.keys(MESSAGES.zh).sort();
    const enKeys = Object.keys(MESSAGES.en).sort();
    expect(enKeys).toEqual(zhKeys);
  });

  it('provides CJK-free English tool descriptions, schemas, and group names', () => {
    for (const [name, desc] of Object.entries(TOOL_DESCRIPTIONS_EN)) {
      assertNoUnexpectedCjk(desc, `TOOL_DESCRIPTIONS_EN[${name}]`);
    }
    expect(Object.keys(TOOL_DESCRIPTIONS_EN).sort()).toEqual(Object.keys(TOOL_DESCRIPTIONS_ZH).sort());
    for (const schema of getAndroidNativeToolSchemas('en')) {
      assertNoUnexpectedCjk(schema.description, `AndroidNativeSchema[${schema.name}]`);
      assertNoUnexpectedCjk(classifyToolGroup(schema.name, 'en'), `classifyToolGroup(${schema.name})`);
      assertNoUnexpectedCjk(getToolDescription(schema.name, 'en'), `getToolDescription(${schema.name})`);
    }
    expect(classifyToolGroup('read_file', 'zh')).toMatch(CJK_RE);
    expect(classifyToolGroup('read_file', 'en')).not.toMatch(CJK_RE);
  });
});

describe('Secondary panels English render guard (locale="en")', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders Collaboration & Workspace Files panels cleanly in English and Chinese', () => {
    const store = makeProductStore();
    const collabEn = renderInLocale('en', createElement(ContextCollabPanel, { store }));
    assertNoUnexpectedCjk(collabEn, 'ContextCollabPanel(en)');
    expect(collabEn).toContain('Refresh');

    const collabZh = renderInLocale('zh', createElement(ContextCollabPanel, { store }));
    expect(collabZh).toMatch(CJK_RE);

    const filesEn = renderInLocale('en', createElement(ContextWorkspaceFilesPanel, { store }));
    assertNoUnexpectedCjk(filesEn, 'ContextWorkspaceFilesPanel(en)');
    expect(filesEn).toContain('Current Directory');

    const filesZh = renderInLocale('zh', createElement(ContextWorkspaceFilesPanel, { store }));
    expect(filesZh).toMatch(CJK_RE);
  });

  it('renders DevicesAndNodesPage, embedded device cards, and TerminalAndPrivilegePage cleanly in English', () => {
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

    const terminalEn = renderInLocale('en', createElement(TerminalAndPrivilegePage, { store }));
    assertNoUnexpectedCjk(terminalEn, 'TerminalAndPrivilegePage(en)');

    const devicesZh = renderInLocale('zh', createElement(DevicesAndNodesPage, { store }));
    expect(devicesZh).toMatch(CJK_RE);
  });

  it('renders PromptSkillsMemoryPage cleanly in English', () => {
    const store = makeProductStore();
    const skillsEn = renderInLocale('en', createElement(PromptSkillsMemoryPage, { store }));
    assertNoUnexpectedCjk(skillsEn, 'PromptSkillsMemoryPage(en)');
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

describe('OsmatErrorBoundary bilingual recovery UI', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderBoundaryInState(
    locale: OsmatLocale | null,
    autoRetryCount: number,
  ): string {
    const boundary = new OsmatErrorBoundary({ children: null });
    boundary.state = {
      hasError: true,
      errorMessage: 'Simulated render crash',
      autoRetryCount,
    };
    if (locale !== null) {
      boundary.context = {
        locale,
        t: MESSAGES[locale],
        m: MESSAGES[locale],
        setLocale: () => {},
      };
    } else {
      boundary.context = null;
    }
    return renderToStaticMarkup(boundary.render() as ReactElement);
  }

  it('honors I18nContext locale="en" for both auto-retry and manual recovery states', () => {
    const retryingEn = renderBoundaryInState('en', 0);
    assertNoUnexpectedCjk(retryingEn, 'OsmatErrorBoundary(ctx=en, retry=0)');
    expect(retryingEn).toContain('Recovering view');

    const manualEn = renderBoundaryInState('en', 1);
    assertNoUnexpectedCjk(manualEn, 'OsmatErrorBoundary(ctx=en, retry=1)');
    expect(manualEn).toContain('The interface encountered a rendering error');
    expect(manualEn).toContain('Recover Now');
    expect(manualEn).toContain('Reload Page');
  });

  it('falls back to persisted localStorage locale="en" when mounted at root outside I18nProvider', () => {
    const store = new Map<string, string>([['osmat.v24.ui-prefs', JSON.stringify({ locale: 'en' })]]);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
    });
    const manualEn = renderBoundaryInState(null, 1);
    assertNoUnexpectedCjk(manualEn, 'OsmatErrorBoundary(root localStorage=en)');
    expect(manualEn).toContain('The interface encountered a rendering error');
  });

  it('falls back to document.documentElement.lang="en" when mounted at root without localStorage', () => {
    vi.stubGlobal('localStorage', { getItem: () => null });
    vi.stubGlobal('document', { documentElement: { lang: 'en' } });
    const manualEn = renderBoundaryInState(null, 1);
    assertNoUnexpectedCjk(manualEn, 'OsmatErrorBoundary(root doc.lang=en)');
    expect(manualEn).toContain('Recover Now');
  });

  it('renders Chinese recovery copy by default when locale is zh', () => {
    vi.stubGlobal('localStorage', { getItem: () => null });
    vi.stubGlobal('document', { documentElement: { lang: 'zh-CN' } });
    const manualZh = renderBoundaryInState(null, 1);
    expect(manualZh).toContain('界面刚刚遇到渲染异常');
    expect(manualZh).toContain('立即恢复');
  });
});
