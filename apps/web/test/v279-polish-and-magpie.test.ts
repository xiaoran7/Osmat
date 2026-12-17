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
import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { MagpieStage } from '../src/components/MagpieStage';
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

    const stubMagpie = {
      config: {
        enabled: true,
        baseUrl: 'http://127.0.0.1:3425',
        hasApiKey: false,
        hasCfAccess: false,
        pollIntervalSec: 30,
      },
      dashboard: {
        fetchedAt: new Date().toISOString(),
        window: '24h',
        health: { ok: true, status: 'ok', version: '2.9.0' },
        models: [{ id: 'gpt-5', displayName: 'GPT-5', provider: 'OpenAI' }],
        usage: {
          window: '24h',
          totalRequests: 12,
          totalTokens: 50_000,
          inputTokens: 30_000,
          outputTokens: 20_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalCostUsd: 0.42,
          errorCount: 0,
          byModel: [],
          byProvider: [],
          byAgent: [],
        },
        recentRequests: [row],
        concurrency: {
          inFlight: 1,
          queueDepth: 0,
          requests: [{ id: 'inflight-1', model: 'gpt-5', provider: 'OpenAI', agent: 'Codex', phase: 'streaming', elapsedMs: 1200 }],
        },
        quotas: {
          ok: true,
          cards: [{ id: 'q1', provider: 'OpenAI', label: 'Primary', usedPct: 35, remainingPct: 65, status: 'ok', windows: [] }],
        },
        providers: [],
        trace: [],
        notifications: [],
        unreadCount: 0,
      },
      window: '24h',
      loading: false,
      refreshing: false,
      error: '',
      setWindow: () => {},
      refreshDashboard: async () => {},
      refreshConfig: async () => {},
      saveConfig: async () => ({ ok: true }),
    } as unknown as MagpiePluginStore;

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
    const cssImports = Array.from(mainTsx.matchAll(/import\s+['"](\.\/styles\/[^'"]+\.css)['"];/g), (m) => m[1]!);
    expect(cssImports.length).toBeGreaterThan(15);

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
    expect(wsMenuSrc).toContain('if (canPortal)');

    const gestureSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/utils/useMobileGesturesAndViewport.ts'), 'utf8');
    expect(gestureSrc).toContain('.mp-stage-tablist');
    expect(gestureSrc).toContain('.ht-seg-track');
    expect(gestureSrc).toContain('.dovet-channel-list');
    expect(gestureSrc).toContain('.ah-effort-strip');
    const composerCss = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/remote-timeline-composer.css'), 'utf8');
    expect(composerCss).toMatch(/\.ah-effort-strip input\s*\{[^}]*touch-action:\s*pan-y;/);
    expect(gestureSrc).toContain('node.scrollWidth > node.clientWidth + 2');
  });
});
