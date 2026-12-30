/**
 * Osmat v2.7.9 Regression Suite (`v279-polish-and-magpie.test.ts`):
 * - Item 1: Duplicate identical sessions collapsed by `(runnerId, providerSessionId)`
 * - Item 2: Live Codex `running` state never wiped by generic `idle` discovery without `desktopActive: false`
 * - Item 3 & 4: Title-only flowing shimmer, zero corner dot / active section / "正在打开…"
 * - Item 5: Single-layer composer shell (`border: 0`), no standalone `/` toolbar button
 * - Item 7: Magpie live `:3425` normalizers (`rows`, `concurrency.active`, window aggregation) & accessible scrollable tabs + CSS
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { normalizeRequestRow, summarizeUsageWindowFromSeries } from '@osmat/plugins';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  buildAgentHubSidebarModel,
  enrichSessionsWithRunners,
} from '../src/lib/agenthubSessionTree';
import {
  DEFAULT_MAGPIE_PUBLIC_CONFIG,
  fetchMagpieDashboard,
  fetchMagpieModelsRemote,
  fetchMagpieStatusline,
  probeMagpiePlugin,
} from '../src/lib/magpiePluginClient';
import {
  formatMagpieHttpStatus,
  getMagpieQuotaScaleX,
  getMagpieQuotaWidthPct,
  resolveMagpieQuotaRemainingPct,
} from '../src/lib/magpieStageHelpers';
import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { MagpiePluginSheet } from '../src/components/MagpiePluginSheet';
import { MagpieStage } from '../src/components/MagpieStage';
import { MagpieTelemetrySheet } from '../src/components/MagpieTelemetrySheet';
import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { I18nProvider } from '../src/i18n/messages';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../src/types/product';

function createStubStore(): OsmatProductStore {
  return {
    sessions: [],
    activeSessionId: '',
    connectionMode: 'hub-local',
    hostCapabilities: { platform: 'windows', workspaceRoot: 'D:\\DemoSpace' },
    settings: {
      upstreamBaseUrl: 'http://127.0.0.1:3425',
      defaultModelId: 'gpt-5',
      defaultHarnessMode: 'plan',
      defaultReasoningEffort: 'medium',
      workspacePath: 'D:\\DemoSpace',
    },
    pushToast: () => {},
  } as unknown as OsmatProductStore;
}

describe('v2.7.9 Sidebar Dedup, Live Codex Running State, Single-Layer Composer & Magpie Overhaul', () => {
  it('Item 1: collapses duplicate bound sessions sharing the same (runnerId, providerSessionId)', () => {
    const runners: RemoteRunnerInfo[] = [
      { id: 'r1', deviceName: 'demo-pc', online: true, agents: ['antigravity'], workspaces: ['ws_1'] },
    ];
    const dupSessions: RemoteSessionInfo[] = [
      {
        runnerId: 'r1',
        hubSessionId: 'hub-old',
        provider: 'antigravity',
        providerSessionId: 'conv-same-id',
        title: 'Verify AgentHub Dovet',
        workspacePath: 'D:\\DemoSpace',
        online: true,
        controlConnected: false,
        executionState: 'idle',
        lastActivityAtMs: 1_700_000_000_000,
      },
      {
        runnerId: 'r1',
        hubSessionId: 'hub-new',
        provider: 'antigravity',
        providerSessionId: 'conv-same-id',
        title: 'Verify AgentHub Dovet',
        workspacePath: 'D:\\DemoSpace',
        online: true,
        controlConnected: true,
        executionState: 'idle',
        lastActivityAtMs: 1_700_000_050_000,
      },
    ];
    const model = buildAgentHubSidebarModel({
      runners,
      sessions: dupSessions,
      pendingCountForSession: () => 0,
      selectedRunnerId: 'r1',
      selectedAgentId: 'all',
      searchQuery: '',
      isEn: false,
    });
    expect(model.items).toHaveLength(1);
    expect(model.items[0]?.hubSessionId).toBe('hub-new');
  });

  it('Item 2: preserves live Codex running state when discovery candidate reports generic idle without desktopActive=false', () => {
    const runners: RemoteRunnerInfo[] = [
      {
        id: 'r1',
        deviceName: 'demo-pc',
        online: true,
        agents: ['codex'],
        workspaces: ['ws_1'],
        candidates: [
          {
            provider: 'codex',
            providerSessionId: 'codex-live-1',
            title: '优化 Dovet 消息与文件交互',
            workspacePath: 'D:\\DemoSpace\\Osmat',
            executionState: 'idle',
            lastActivityAtMs: 1_700_000_100_000,
          },
          {
            provider: 'codex',
            providerSessionId: 'codex-stopped-2',
            title: '已停止的旧任务',
            workspacePath: 'D:\\DemoSpace\\Osmat',
            executionState: 'idle',
            desktopActive: false,
            lastActivityAtMs: 1_700_000_100_000,
          },
        ],
      },
    ];
    const sessions: RemoteSessionInfo[] = [
      {
        runnerId: 'r1',
        hubSessionId: 'hub-live',
        provider: 'codex',
        providerSessionId: 'codex-live-1',
        title: '优化 Dovet 消息与文件交互',
        workspacePath: 'D:\\DemoSpace\\Osmat',
        online: true,
        controlConnected: false,
        executionState: 'running',
        lastActivityAtMs: 1_700_000_090_000,
      },
      {
        runnerId: 'r1',
        hubSessionId: 'hub-stopped',
        provider: 'codex',
        providerSessionId: 'codex-stopped-2',
        title: '已停止的旧任务',
        workspacePath: 'D:\\DemoSpace\\Osmat',
        online: true,
        controlConnected: false,
        executionState: 'running',
        lastActivityAtMs: 1_700_000_090_000,
      },
    ];

    const enriched = enrichSessionsWithRunners(sessions, runners);
    expect(enriched.find((s) => s.hubSessionId === 'hub-live')?.executionState).toBe('running');
    expect(enriched.find((s) => s.hubSessionId === 'hub-stopped')?.executionState).toBe('idle');
  });

  it('keeps the activity ring on the selected row until completion, retry or approval', () => {
    const runners: RemoteRunnerInfo[] = [
      { id: 'r1', deviceName: 'demo-pc', online: true, agents: ['codex'], workspaces: ['ws_1'] },
    ];
    const sessions: RemoteSessionInfo[] = [
      {
        runnerId: 'r1',
        hubSessionId: 'hub-live',
        provider: 'codex',
        providerSessionId: 'codex-live-1',
        title: '优化 Dovet 消息与文件交互',
        workspacePath: 'D:\\DemoSpace\\Osmat',
        online: true,
        controlConnected: true,
        executionState: 'running',
        lastActivityAtMs: Date.now(),
      },
    ];
    const stubHub = {
      configured: true,
      loading: false,
      launchingKey: 'codex-live-1',
      runners,
      onlineRunners: runners,
      sessions,
      activeTarget: null,
      allPendingApprovals: [],
      allPendingQuestions: [],
      pendingCountForSession: () => 0,
      refreshSnapshot: async () => {},
      bindDiscoveredSession: async () => null,
      launchWorkspaceSession: async () => null,
    } as unknown as AgentHubGlobalStore;

    const render = (state: string, retry = false) => renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(SidebarAgentHubPanel, {
          store: createStubStore(),
          agentHub: { ...stubHub, activeTarget: { runnerId: 'r1', hubSessionId: 'hub-live' },
            sessions: [{ ...sessions[0]!, executionState: state }], activeRetry: retry ? { sinceMs: 1 } : null } as AgentHubGlobalStore,
        }),
      ),
    );
    const html = render('running');
    expect(html).toContain('ah-tree-row selected is-live-active');
    expect(html).toContain('turn-progress-indicator');
    expect(html.indexOf('turn-progress-indicator')).toBeGreaterThan(html.indexOf('ah-tree-trailing'));
    expect(html.indexOf('turn-progress-indicator')).toBeLessThan(html.indexOf('ah-tree-copy-btn'));
    for (const state of ['idle', 'completed', 'cancelled', 'awaiting_permission', 'reconnecting']) {
      expect(render(state)).not.toContain('turn-progress-indicator');
    }
    expect(render('running', true)).not.toContain('turn-progress-indicator');
    expect(html).toContain('ah-tree-title is-running-shimmer');
    expect(html).not.toContain('remote-session-state-dot');
    expect(html).not.toContain('活跃会话');
    expect(html).not.toContain('桌面端运行中');
    expect(html).not.toContain('正在打开');
  });

  it('Item 5: renders single-layer composer shell with zero standalone slash button', () => {
    const session: RemoteSessionInfo = {
      runnerId: 'r1',
      hubSessionId: 'hub-1',
      provider: 'codex',
      providerSessionId: 'codex-1',
      title: 'Test Session',
      workspacePath: 'D:\\DemoSpace',
      online: true,
      controlConnected: true,
      executionState: 'idle',
      lastActivityAtMs: Date.now(),
    };
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(AgentHubComposer, {
          session,
          runnerLabel: 'demo-pc',
          modelOptions: [{ id: 'gpt-5', label: 'GPT-5' }],
          isMobile: false,
          isEn: false,
          isControlled: true,
          isRemoteRunning: false,
          cmdBusy: false,
          browserOnline: true,
          promptDraft: '',
          queuedPrompt: '',
          onPromptDraftChange: () => {},
          onSubmitPrompt: async () => {},
          onInterrupt: () => {},
          onFlushQueuedNow: () => {},
          onEditQueued: () => {},
          onCancelQueued: () => {},
        }),
      ),
    );
    expect(html).toContain('ah-composer-card');
    expect(html).not.toContain('data-icon="slash"');
    expect(html).not.toContain('插入斜杠命令');
    expect(html).not.toContain('Insert slash command');

    const composerCss = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/remote-timeline-composer.css'), 'utf8');
    expect(composerCss).toMatch(/\.remote-composer-shell\s*\{[^}]*border:\s*0/);
  });

  it('Item 7: normalizes live Magpie :3425 rows/series and renders accessible scrollable Magpie tabs & CSS classes', () => {
    const row = normalizeRequestRow(
      {
        route_id: 'rt-1',
        t: 1_796_970_000_000,
        model_name: 'claude-sonnet-4-6',
        served: 'claude-sonnet-4-6',
        providerName: 'Claude',
        agentName: 'Codex',
        in: 1200,
        out: 450,
        cache_read: 300,
        cost: 0.012,
        ms: 2100,
        ttft_ms: 480,
        status: 200,
      },
      0,
    );
    expect(row.id).toBe('rt-1');
    expect(row.model).toBe('claude-sonnet-4-6');
    expect(row.provider).toBe('Claude');
    expect(row.account).toBe('Codex');
    expect(row.inputTokens).toBe(1200);
    expect(row.outputTokens).toBe(450);
    expect(row.cacheReadTokens).toBe(300);
    expect(row.latencyMs).toBe(2100);
    expect(row.ttftMs).toBe(480);

    const recentIso = new Date(Date.now() - 2 * 3600_000).toISOString();
    const oldIso = new Date(Date.now() - 12 * 86400_000).toISOString();
    const agg24h = summarizeUsageWindowFromSeries(
      {
        series: [
          { time: recentIso, requests: 5, tokens: 10_000, input: 7000, output: 3000, cost: 0.5, errors: 0 },
          { time: oldIso, requests: 99, tokens: 900_000, input: 600_000, output: 300_000, cost: 20, errors: 2 },
        ],
      },
      '24h',
    );
    expect(agg24h?.requests).toBe(5);
    expect(agg24h?.totalTokens).toBe(10_000);
    expect(agg24h?.costUsd).toBe(0.5);

    const stubMagpie: MagpiePluginStore = {
      config: {
        ...DEFAULT_MAGPIE_PUBLIC_CONFIG,
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'http://127.0.0.1:3425',
        effectiveBaseUrl: 'http://127.0.0.1:3425',
      },
      statusline: {
        ok: true,
        text: 'Codex 65% · $0.42',
        compact: '65% · $0.42',
        activeRequests: 1,
        todayCostUsd: 0.42,
        lowestQuotaPct: 65,
      },
      dashboard: {
        ok: true,
        configured: true,
        enabled: true,
        probedAt: '2026-12-22T09:00:00.000Z',
        effectiveBaseUrl: 'http://127.0.0.1:3425',
        heldKeyMode: false,
        degradedEndpoints: [],
        hello: { ok: true, service: 'magpie', version: '2.9.0', modelsCount: 1 },
        statusline: { ok: true, text: 'Codex 65%', compact: '65%' },
        limit: null,
        usage: {
          ok: true,
          window: '24h',
          requests: 12,
          totalTokens: 50_000,
          inputTokens: 30_000,
          outputTokens: 20_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0.42,
          errors: 0,
          byModel: [],
          byProvider: [],
          byAccount: [],
        },
        recentRequests: [row],
        concurrency: {
          ok: true,
          active: 1,
          waiting: 0,
          requests: [{ id: 'inflight-1', model: 'gpt-5', provider: 'OpenAI', agent: 'Codex', phase: 'streaming', ms: 1200 }],
          keys: [],
          tools: [],
        },
        quotas: {
          ok: true,
          cards: [{ id: 'q1', provider: 'OpenAI', label: 'Primary', usedPct: 35, remainingPct: 65, status: 'ok', windows: [] }],
        },
        accounts: [],
        trace: [],
        mcpServers: [],
      },
      window: '24h',
      setWindow: () => {},
      sheetOpen: false,
      setSheetOpen: () => {},
      loadingDashboard: false,
      refreshingQuotas: false,
      savingConfig: false,
      reloadConfig: async () => {},
      saveConfig: async () => true,
      probeConnection: async () => ({ ok: true }),
      refreshDashboard: async () => {},
      refreshQuotas: async () => {},
      toggleMcpServer: async () => {},
      listMcpTools: async () => ({ ok: true, server: '', tools: [] }),
      invokeMcpTool: async () => ({ ok: true, server: '', tool: '', contentText: '' }),
      fetchSessionRoute: async () => null,
    };

    const magpieHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieStage, {
          store: createStubStore(),
          magpiePlugin: stubMagpie,
          onBackToChat: () => {},
        }),
      ),
    );
    expect(magpieHtml).toContain('role="tablist"');
    expect(magpieHtml).toContain('mp-stage-tablist');
    expect(magpieHtml).toContain('mp-quota-bar');

    const magpieCss = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/magpie-stage.css'), 'utf8');
    expect(magpieCss).toContain('.mp-stage-tablist');
    expect(magpieCss).toContain('.mp-quota-bar-fill');
    expect(magpieCss).toContain('.mp-model-search');
  });

  it('audits main.tsx CSS cascade so no horizontal scroller is overridden with overflow-x clip/hidden and portals/gestures stay safe', () => {
    const mainTsx = readFileSync(resolve(process.cwd(), 'apps/web/src/main.tsx'), 'utf8');
    const workbenchStylesTs = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/workbenchStyles.ts'), 'utf8');
    const mainCssImports = Array.from(mainTsx.matchAll(/import\s+['"](\.\/styles\/[^'"]+\.css)['"];/g), (m) => m[1]!);
    const workbenchCssImports = Array.from(workbenchStylesTs.matchAll(/import\s+['"](\.\/[^'"]+\.css)['"];/g), (m) => `./styles/${m[1]!.slice(2)}`);
    const eagerCssImports = [...mainCssImports, ...workbenchCssImports];
    expect(eagerCssImports.length).toBeGreaterThan(15);
    const cssImports = [...eagerCssImports, './styles/magpie-plugin.css', './styles/magpie-stage.css'];

    const targets = [
      '.remote-composer-left',
      '.ah-composer-tools-left',
      '.composer-workspace-bar',
      '.mp-stage-tablist',
      '.mp-tablist',
      '.product-tablist',
      '.ht-seg-track.is-scrollable',
      '.ah-runner-ribbon',
    ];
    const cascaded = new Map<string, { overflowX?: string; overscrollX?: string; touchAction?: string }>();

    for (const rel of cssImports) {
      const css = readFileSync(resolve(process.cwd(), 'apps/web/src', rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      const ruleRe = /([^{}@]+)\{([^{}]+)\}/g;
      let match: RegExpExecArray | null;
      while ((match = ruleRe.exec(css)) !== null) {
        const selectors = match[1]!.split(',').map((s) => s.trim());
        const body = match[2]!;
        const ovx = /overflow-x\s*:\s*([^;]+)/i.exec(body)?.[1]?.trim();
        const osx = /overscroll-behavior-x\s*:\s*([^;]+)/i.exec(body)?.[1]?.trim();
        const ta = /touch-action\s*:\s*([^;]+)/i.exec(body)?.[1]?.trim();
        if (!ovx && !osx && !ta) continue;
        for (const target of targets) {
          if (selectors.includes(target)) {
            const cur = cascaded.get(target) ?? {};
            if (ovx) cur.overflowX = ovx;
            if (osx) cur.overscrollX = osx;
            if (ta) cur.touchAction = ta;
            cascaded.set(target, cur);
          }
        }
      }
    }

    for (const target of targets) {
      const state = cascaded.get(target);
      expect(state, `Missing horizontal scroller cascade for ${target}`).toBeDefined();
      expect(state?.overflowX, `${target} overflow-x must be auto`).toBe('auto');
      expect(state?.overscrollX, `${target} overscroll-behavior-x must be contain`).toBe('contain');
      expect(state?.touchAction, `${target} touch-action must allow pan-x pan-y`).toBe('pan-x pan-y');
    }

    const remotePickerSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/components/ComposerRemoteTargetPicker.tsx'), 'utf8');
    expect(remotePickerSrc).toContain("if (typeof document !== 'undefined')");
    expect(remotePickerSrc).not.toContain("if (boxStyle && typeof document !== 'undefined')");

    const wsMenuSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/components/ComposerWorkspaceMenu.tsx'), 'utf8');
    expect(wsMenuSrc).toContain("const canPortal = typeof document !== 'undefined'");
    expect(wsMenuSrc).toContain('canPortal ? createPortal(panel, document.body) : panel');
    expect(wsMenuSrc).not.toContain('ws-sheet-backdrop');

    const gestureSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/utils/useMobileGesturesAndViewport.ts'), 'utf8');
    expect(gestureSrc).toContain('.mp-stage-tablist');
    expect(gestureSrc).toContain('.ht-seg-track');
    expect(gestureSrc).toContain('.dovet-channel-list');
    expect(gestureSrc).toContain('.ah-effort-strip');
    const composerCss = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/remote-timeline-composer.css'), 'utf8');
    expect(composerCss).toMatch(/\.ah-effort-strip input\s*\{[^}]*touch-action:\s*pan-y;/);
    expect(gestureSrc).toContain('node.scrollWidth > node.clientWidth + 2');
  });

  it('propagates honest ok flags, AbortSignal, raw-count quota normalization, and reusePrimary in magpiePluginClient', async () => {
    const origFetch = globalThis.fetch;
    const seenBodies: Array<Record<string, unknown>> = [];
    let abortObserved = false;

    globalThis.fetch = (async (input, init) => {
      const u = String(input);
      if (init?.signal?.aborted) {
        abortObserved = true;
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      if (u.includes('/v1/plugins/magpie/statusline')) {
        return new Response(JSON.stringify({ ok: false, statusline: { ok: false, text: 'degraded' } }), { status: 200 });
      }
      if (u.includes('/v1/plugins/magpie/dashboard')) {
        return new Response(
          JSON.stringify({
            ok: false,
            configured: true,
            enabled: true,
            probedAt: '2026-12-22T09:30:00.000Z',
            effectiveBaseUrl: 'http://127.0.0.1:3425',
            heldKeyMode: false,
            degradedEndpoints: ['quotas', 'usage', 'trace'],
            error: 'HTTP 429 rate limited',
            statusline: { ok: false, text: '' },
            quotas: {
              ok: false,
              cards: [
                {
                  id: 'raw-count',
                  provider: 'openai',
                  label: 'Raw Count Card',
                  windows: [
                    { label: 'Daily', used: 100, limit: 500, resets_at: '2026-12-23T00:00:00Z' },
                    { label: 'Explicit Amount', used: 100, amount: 100, limit: 500 },
                  ],
                },
                {
                  id: '',
                  key: 'card-key-2',
                  provider: '',
                  kind: 'subscription',
                  label: '',
                  name: 'Card Fallback Name',
                  used_pct: 80,
                  windows: [{ used: 20 }],
                },
              ],
            },
            usage: { ok: false, window: '7d', requests: '', input_tokens: 1000, output_tokens: 200, cache_read_tokens: 800 },
          }),
          { status: 429 },
        );
      }
      if (u.includes('/v1/plugins/magpie/probe')) {
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, baseUrl: 'http://127.0.0.1:3425', modelsCount: 2 }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, models: [] }), { status: 200 });
    }) as typeof fetch;

    try {
      const st = await fetchMagpieStatusline();
      expect(st?.ok).toBe(false);

      const dash = await fetchMagpieDashboard('7d');
      expect(dash?.ok).toBe(false);
      expect(dash?.statusline?.ok).toBe(false);
      expect(dash?.quotas?.ok).toBe(false);
      expect(dash?.quotas?.cards[0]?.windows[0]?.usedPct).toBe(20);
      expect(dash?.quotas?.cards[0]?.windows[0]?.remainingPct).toBe(80);
      expect(dash?.quotas?.cards[0]?.windows[1]?.usedPct).toBe(20);
      expect(dash?.quotas?.cards[0]?.windows[1]?.remainingPct).toBe(80);
      expect(dash?.quotas?.cards[1]).toMatchObject({
        id: 'card-key-2',
        provider: 'subscription',
        label: 'Card Fallback Name',
        usedPct: 80,
        remainingPct: 20,
      });
      expect(dash?.usage?.ok).toBe(false);
      expect(dash?.usage?.totalTokens).toBe(1200);
      expect(dash?.degradedEndpoints).toEqual(['quotas', 'usage', 'trace']);
      expect(dash?.error).toContain('429');

      const ac = new AbortController();
      ac.abort();
      const abortedModels = await fetchMagpieModelsRemote({ signal: ac.signal });
      expect(abortedModels).toEqual([]);
      expect(abortObserved).toBe(true);

      const probe = await probeMagpiePlugin({ reusePrimaryEndpoint: true });
      expect(probe.ok).toBe(true);
      expect(seenBodies[0]?.reusePrimaryEndpoint).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('renders unknown, zero, stale, degraded, probedAt, and missing-status telemetry honestly and gates header/stage visibility', () => {
    expect(resolveMagpieQuotaRemainingPct(undefined, undefined)).toBeNull();
    expect(resolveMagpieQuotaRemainingPct(0, 100)).toBe(0);
    expect(getMagpieQuotaScaleX(null)).toBe(0);
    expect(getMagpieQuotaScaleX(0)).toBe(0);
    expect(getMagpieQuotaWidthPct(null)).toBe(0);
    expect(getMagpieQuotaWidthPct(0)).toBe(0);
    expect(formatMagpieHttpStatus(undefined)).toEqual({ label: '--', pillClass: 'pill-muted' });
    expect(formatMagpieHttpStatus(502, 'HTTP ')).toEqual({ label: 'HTTP 502', pillClass: 'pill-danger' });

    const honestMagpie: MagpiePluginStore = {
      config: {
        ...DEFAULT_MAGPIE_PUBLIC_CONFIG,
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'http://127.0.0.1:3425',
        effectiveBaseUrl: 'http://127.0.0.1:3425',
      },
      statusline: { ok: false, text: '', compact: 'Magpie' },
      dashboard: {
        ok: false,
        configured: true,
        enabled: true,
        probedAt: '2026-12-22T09:15:00.000Z',
        effectiveBaseUrl: 'http://127.0.0.1:3425',
        heldKeyMode: false,
        degradedEndpoints: ['trace', 'usage'],
        error: 'Upstream timeout',
        hello: null,
        statusline: { ok: false, text: '', compact: 'Magpie' },
        limit: null,
        quotas: {
          ok: true,
          cards: [
            { id: 'c-unk', provider: 'openai', label: 'Unknown Card', stale: true, windows: [{ label: '5h' }] },
            { id: 'c-zero', provider: 'anthropic', label: 'Zero Card', windows: [{ label: 'Daily', remainingPct: 0, usedPct: 100 }] },
          ],
        },
        accounts: [],
        usage: null,
        recentRequests: [{ id: 'r-nostatus', timestamp: '', model: 'gpt-5', inputTokens: 10, outputTokens: 5 }],
        concurrency: null,
        trace: [{ id: 't-nostatus', timestamp: '', model: 'gpt-5' }],
        mcpServers: [],
      },
      window: '24h',
      setWindow: () => {},
      sheetOpen: false,
      setSheetOpen: () => {},
      loadingDashboard: false,
      refreshingQuotas: false,
      savingConfig: false,
      reloadConfig: async () => {},
      saveConfig: async () => true,
      probeConnection: async () => ({ ok: true }),
      refreshDashboard: async () => {},
      refreshQuotas: async () => {},
      toggleMcpServer: async () => {},
      listMcpTools: async () => ({ ok: true, server: '', tools: [] }),
      invokeMcpTool: async () => ({ ok: true, server: '', tool: '', contentText: '' }),
      fetchSessionRoute: async () => null,
    };

    const stageHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieStage, { store: createStubStore(), magpiePlugin: honestMagpie, visible: true, onBackToChat: () => {} }),
      ),
    );
    expect(stageHtml).toContain('数据过期');
    expect(stageHtml).toContain('部分只读接口降级：trace, usage');
    expect(stageHtml).toContain('Upstream timeout');
    expect(stageHtml).toContain('同步于');
    expect(stageHtml).toContain('scaleX(0)');
    expect(stageHtml).not.toContain('余 100%');

    const sheetHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MagpieTelemetrySheet, { inline: true, magpiePlugin: honestMagpie, onOpenSettings: () => {} }),
      ),
    );
    expect(sheetHtml).toContain('数据过期');
    expect(sheetHtml).toContain('部分只读接口降级：trace, usage');
    expect(sheetHtml).toContain('Upstream timeout');
    expect(sheetHtml).toContain('width:0%');
    expect(sheetHtml).not.toContain('width:2%');

    // Header must hide Magpie button when config.enabled === false even if store.magpieConnected === true
    const disabledStore = { ...createStubStore(), magpieConnected: true } as unknown as OsmatProductStore;
    const disabledPlugin: MagpiePluginStore = { ...honestMagpie, config: { ...honestMagpie.config, enabled: false } };
    const headerDisabledHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatRemoteHeader, {
          store: disabledStore,
          magpiePlugin: disabledPlugin,
          isMobile: false,
          primaryStage: 'local',
          onSwitchStage: () => {},
          onOpenSettings: () => {},
        }),
      ),
    );
    expect(headerDisabledHtml).not.toContain('打开 Magpie 控制台');
    expect(headerDisabledHtml).not.toContain('mp-header-status-dot');

    // Enabled with statusline.ok === false shows button without online dot
    const headerUnhealthyHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatRemoteHeader, {
          store: disabledStore,
          magpiePlugin: honestMagpie,
          isMobile: false,
          primaryStage: 'local',
          onSwitchStage: () => {},
          onOpenSettings: () => {},
        }),
      ),
    );
    expect(headerUnhealthyHtml).toContain('打开 Magpie 控制台');
    expect(headerUnhealthyHtml).not.toContain('mp-header-status-dot');

    // MagpiePluginSheet uses noValidate so disabling with a scheme-less URL is never blocked
    const pluginSheetHtml = renderToStaticMarkup(
      createElement(MagpiePluginSheet, {
        open: true,
        inline: true,
        onClose: () => {},
        magpiePlugin: { ...honestMagpie, config: { ...honestMagpie.config, baseUrl: 'magpie.local:3425' } },
        onToast: () => {},
        onOpenTelemetry: () => {},
      }),
    );
    expect(pluginSheetHtml).toContain('noValidate=""');

    // Verify store/App/sheet abort & visibility guards remain intact
    const storeSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/state/useMagpiePluginStore.ts'), 'utf8');
    expect(storeSrc).toContain('dashboardGenRef');
    expect(storeSrc).toContain('dashboardAbortRef');
    expect(storeSrc).toContain('quotasGenRef');
    expect(storeSrc).toContain('statuslineAbortRef');
    const stagesSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/plugins/HostPluginStages.tsx'), 'utf8');
    expect(stagesSrc).toContain('!mountedStageIds.includes(plugin.id)');
    expect(stagesSrc).toContain('visible: isVisible');
    const adapterSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/plugins/builtinAdapters.tsx'), 'utf8');
    expect(adapterSrc).toContain('visible={visible}');
    const telSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/components/MagpieTelemetrySheet.tsx'), 'utf8');
    expect(telSrc).toContain('if (!inline || !config.enabled) return;');
  });
});
