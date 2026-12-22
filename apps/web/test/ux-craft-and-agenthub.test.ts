/**
 * Osmat — Unit regressions for Interaction Physics, Experience Continuity, AgentHub FSM,
 * Optimistic Reconciliation, Context Budget Accounting & Desktop Window Controls.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CheckpointsModal,
  CommandPaletteModal,
  MAX_LOCAL_SESSION_RESULTS,
  MAX_REMOTE_SESSION_RESULTS,
  filterPaletteEntries,
  type PaletteEntry,
} from '../src/components/CommandPaletteAndCheckpoints';
import {
  resetComposerDraftScopeForTest,
  syncComposerDraftScope,
} from '../src/components/ComposerAuxiliaryBars';
import { computeContextUsageBreakdown } from '../src/components/ComposerContextRing';
import { computeComposerPopoverBounds } from '../src/components/ComposerModelPopover';
import { DesktopWindowControls } from '../src/components/DesktopWindowControls';
import { I18nProvider } from '../src/i18n/messages';
import {
  deriveGatewayPhase,
  mergeOptimisticTranscript,
  transitionControlFsm,
} from '../src/state/agentHubFsm';
import { setStreamingDeltaSnapshot } from '../src/state/ephemeralStores';
import { DEFAULT_UI_PREFS, applyUiPrefsToDom } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';
import {
  createIdempotencyGuard,
  readPersistedStageState,
  readScrollPosition,
  readSessionDraft,
  saveScrollPosition,
  writePersistedStageState,
  writeSessionDraft,
} from '../src/utils/experienceContinuity';
import {
  GestureDisambiguator,
  SpringAnimator,
  VelocityTracker,
  applyRubberBand,
  createHysteresisLatch,
} from '../src/utils/interactionPhysics';

describe('@osmat/web v2.5.0 UX craft & first-class AgentHub', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalDocument = (globalThis as { document?: unknown }).document;

  afterEach(() => {
    resetComposerDraftScopeForTest();
    setStreamingDeltaSnapshot(null);
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
  });

  it('applies hyperbolic rubber-banding, hysteresis latching, touch-slop disambiguation & spring physics', () => {
    expect(applyRubberBand(0)).toBe(0);
    const smallPull = applyRubberBand(-40, 200, 0.5);
    const bigPull = applyRubberBand(-400, 200, 0.5);
    expect(smallPull).toBeLessThan(0);
    expect(Math.abs(smallPull)).toBeLessThan(40);
    expect(Math.abs(bigPull)).toBeGreaterThan(Math.abs(smallPull));
    expect(Math.abs(bigPull)).toBeLessThan(200);

    const scrollLatch = createHysteresisLatch(12, 4, false);
    expect(scrollLatch.update(10)).toBe(false);
    expect(scrollLatch.update(12)).toBe(true);
    expect(scrollLatch.update(8)).toBe(true);
    expect(scrollLatch.update(4)).toBe(false);

    const followLatch = createHysteresisLatch(40, 128, true);
    expect(followLatch.update(90)).toBe(true);
    expect(followLatch.update(130)).toBe(false);
    expect(followLatch.update(70)).toBe(false);
    expect(followLatch.update(36)).toBe(true);

    const gesture = new GestureDisambiguator({ slopPx: 10, biasRatio: 1.3 });
    gesture.begin(100, 100);
    expect(gesture.move(105, 102).axis).toBe('pending_slop');
    expect(gesture.move(118, 103).axis).toBe('horizontal');
    gesture.reset();
    gesture.begin(100, 100);
    expect(gesture.move(102, 118).axis).toBe('vertical');

    const tracker = new VelocityTracker(100);
    tracker.reset(0, 1000);
    tracker.add(30, 1020);
    tracker.add(80, 1050);
    expect(tracker.velocity(1060)).toBeCloseTo(1.6, 2);
    expect(tracker.velocity(1200)).toBe(0);

    const spring = new SpringAnimator({ stiffness: 320, damping: 28 });
    spring.animateTo({ from: 120, to: 0, initialVelocityPxPerMs: 0.4, onFrame: () => {} });
    // In Node (no window), spring settles gracefully immediately
    expect(spring.current).toBe(0);

    const stepSpring = new SpringAnimator({ stiffness: 320, damping: 28 });
    let settled = false;
    for (let i = 0; i < 200; i += 1) {
      if (stepSpring.step(0.016)) {
        settled = true;
        break;
      }
    }
    expect(settled).toBe(true);
  });

  it('enforces deterministic AgentHub control & gateway FSMs plus optimistic transcript reconciliation', () => {
    expect(transitionControlFsm('readonly', { type: 'BEGIN_ACQUIRE' })).toBe('acquiring');
    expect(transitionControlFsm('acquiring', { type: 'SYNC_HOST', controlConnected: false })).toBe('acquiring');
    expect(transitionControlFsm('acquiring', { type: 'SYNC_HOST', controlConnected: true })).toBe('controlled');
    expect(transitionControlFsm('controlled', { type: 'BEGIN_RELEASE' })).toBe('releasing');
    expect(transitionControlFsm('releasing', { type: 'CMD_FAIL', fallbackControlled: true })).toBe('controlled');

    expect(
      deriveGatewayPhase({
        configured: true,
        browserOnline: false,
        loading: false,
        error: '',
        streamState: 'disconnected',
        hasCachedData: true,
      }),
    ).toBe('offline_cached');

    expect(
      deriveGatewayPhase({
        configured: true,
        browserOnline: true,
        loading: false,
        error: '',
        streamState: 'connected',
        hasCachedData: false,
      }),
    ).toBe('live');

    const mergedPending = mergeOptimisticTranscript(
      [{ id: 'a1', kind: 'assistant', text: 'Ready.' }],
      [
        { id: 'opt1', runnerId: 'r1', hubSessionId: 's1', text: 'Run tests', createdAt: 1, status: 'sending' },
        { id: 'opt2', runnerId: 'r1', hubSessionId: 's1', text: 'Bad cmd', createdAt: 2, status: 'failed', errorMessage: 'timeout' },
      ],
      'r1',
      's1',
    );
    expect(mergedPending).toHaveLength(3);
    expect(mergedPending[1]?.optimisticStatus).toBe('sending');
    expect(mergedPending[2]?.optimisticStatus).toBe('failed');

    // Once canonical user echo arrives, non-failed optimistic item yields cleanly
    const reconciled = mergeOptimisticTranscript(
      [
        { id: 'a1', kind: 'assistant', text: 'Ready.' },
        { id: 'u2', kind: 'user', text: 'Run tests' },
      ],
      [
        { id: 'opt1', runnerId: 'r1', hubSessionId: 's1', text: 'Run tests', createdAt: 1, status: 'sent' },
        { id: 'opt2', runnerId: 'r1', hubSessionId: 's1', text: 'Bad cmd', createdAt: 2, status: 'failed', errorMessage: 'timeout' },
      ],
      'r1',
      's1',
    );
    expect(reconciled).toHaveLength(3);
    expect(reconciled.some((it) => it.id === 'opt1')).toBe(false);
    expect(reconciled.some((it) => it.id === 'opt2')).toBe(true);
  });

  it('persists stage state, drafts, scroll positions & enforces idempotency without mutating root font-size', () => {
    const ls = new Map<string, string>();
    const ss = new Map<string, string>();
    const cssVars = new Map<string, string>();
    const styleMock = {
      fontSize: '',
      setProperty: (k: string, v: string) => { cssVars.set(k, v); },
    };
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => ls.get(k) ?? null,
        setItem: (k: string, v: string) => { ls.set(k, v); },
        removeItem: (k: string) => { ls.delete(k); },
      },
      sessionStorage: {
        getItem: (k: string) => ss.get(k) ?? null,
        setItem: (k: string, v: string) => { ss.set(k, v); },
      },
    };
    const datasetMock: Record<string, string> = { theme: 'light' };
    (globalThis as { document?: unknown }).document = {
      documentElement: { lang: 'zh-CN', dataset: datasetMock, style: styleMock },
    };

    applyUiPrefsToDom({ ...DEFAULT_UI_PREFS, textSize: 'large', chat: { ...DEFAULT_UI_PREFS.chat, zoomPct: 110 } });
    expect(styleMock.fontSize).toBe('');
    // Font scale must NOT double-scale by zoomPct (zoom is applied once via WebView2 set_zoom / html.style.zoom)
    expect(Number(cssVars.get('--osmat-font-scale'))).toBeCloseTo(1.125, 3);
    expect(datasetMock.ultraGlass).toBe('false');
    expect(datasetMock.hasBackdrop).toBe('false');

    // Ultra-glass activates on low alpha + low veil, and automatically turns off when light veil >= 35%
    applyUiPrefsToDom({
      ...DEFAULT_UI_PREFS,
      surfaceStyle: 'acrylic',
      background: { ...DEFAULT_UI_PREFS.background, mode: 'default', glassAlpha: 0.15, veilPct: 8 },
    });
    expect(datasetMock.ultraGlass).toBe('true');
    applyUiPrefsToDom({
      ...DEFAULT_UI_PREFS,
      surfaceStyle: 'acrylic',
      background: { ...DEFAULT_UI_PREFS.background, mode: 'default', glassAlpha: 0.15, veilPct: 40 },
    });
    expect(datasetMock.ultraGlass).toBe('false');

    // Browser CSS zoom popover coordinates divide by cssZoom so fixed portaled popovers stay aligned & in-bounds
    const zoomedBounds = computeComposerPopoverBounds({
      vpW: 1280,
      vpH: 800,
      windowInnerH: 800,
      isMobile: false,
      triggerRect: { left: 1100, top: 700, width: 120 },
      cardRect: { left: 300, top: 680, width: 700 },
      desiredDesktopWidth: 320,
      cssZoom: 1.1,
    });
    expect(zoomedBounds).not.toBeNull();
    expect(zoomedBounds!.left + Number(zoomedBounds!.width)).toBeLessThanOrEqual(Math.floor(1280 / 1.1) - 12);
    expect(zoomedBounds!.bottom).toBe(Math.round(800 / 1.1 - 700 / 1.1 + 10));

    writePersistedStageState({
      stage: 'local',
      lastRemoteTarget: { runnerId: 'pc-1', hubSessionId: 'hub-9' },
    });
    expect(readPersistedStageState()).toEqual({
      stage: 'local',
      lastRemoteTarget: { runnerId: 'pc-1', hubSessionId: 'hub-9' },
    });
    writePersistedStageState({ stage: 'magpie', hubSubView: 'workstations', lastRemoteTarget: null });
    expect(readPersistedStageState().stage).toBe('magpie');

    writeSessionDraft('local:sess-1', 'Unsent draft text');
    expect(readSessionDraft('local:sess-1')).toBe('Unsent draft text');
    writeSessionDraft('local:sess-1', '');
    expect(readSessionDraft('local:sess-1')).toBe('');

    // Welcome <-> Session composer draft scope switching never overwrites existing session drafts
    writeSessionDraft('__welcome__', 'welcome draft idea');
    writeSessionDraft('sess-42', 'existing session 42 draft');
    let liveText = '';
    const setLiveText = (next: string) => { liveText = next; };
    syncComposerDraftScope('__welcome__', liveText, setLiveText);
    expect(liveText).toBe('welcome draft idea');
    liveText = 'updated welcome draft';
    syncComposerDraftScope('sess-42', liveText, setLiveText);
    expect(liveText).toBe('existing session 42 draft');
    expect(readSessionDraft('__welcome__')).toBe('updated welcome draft');
    expect(readSessionDraft('sess-42')).toBe('existing session 42 draft');
    liveText = '';
    syncComposerDraftScope('sess-42', liveText, setLiveText);
    expect(liveText).toBe('');
    syncComposerDraftScope('__welcome__', liveText, setLiveText);
    expect(liveText).toBe('updated welcome draft');
    expect(readSessionDraft('sess-42')).toBe('');

    saveScrollPosition('ah:hub:workstations', 342);
    expect(readScrollPosition('ah:hub:workstations')).toBe(342);
    saveScrollPosition('ah:hub:workstations', null);
    expect(readScrollPosition('ah:hub:workstations')).toBeNull();

    const guard = createIdempotencyGuard(1000);
    expect(guard.tryAcquire('approve:a1', 100)).toBe(true);
    expect(guard.tryAcquire('approve:a1', 150)).toBe(false);
    guard.release('approve:a1', false, 200);
    expect(guard.tryAcquire('approve:a1', 250)).toBe(true);
    guard.release('approve:a1', true, 300);
    expect(guard.tryAcquire('approve:a1', 500)).toBe(false);
    expect(guard.tryAcquire('approve:a1', 1400)).toBe(true);
  });

  it('computes context token budgets with compaction & live deltas and gates DesktopWindowControls on Tauri host', () => {
    const baseStore = {
      activeSession: null,
      streamingRun: null,
      quotes: [],
      models: [{ id: 'anthropic/claude-opus-4-6', displayName: 'Claude Opus 4.6', provider: 'anthropic' }],
      selectedModelId: 'anthropic/claude-opus-4-6',
      skills: [],
      memory: { memoryEntries: [], userEntries: [], memoryChars: 0, memoryLimit: 2200, userChars: 0, userLimit: 1375, updatedAt: '' },
      settings: { startInstruction: '', defaultModelId: 'anthropic/claude-opus-4-6' },
    } as unknown as OsmatProductStore;

    const breakdown = computeContextUsageBreakdown(baseStore, '检查上下文用量');
    expect(breakdown.maxTokens).toBe(200_000);
    expect(breakdown.usedTokens).toBeGreaterThan(0);
    expect(breakdown.freeTokens).toBe(breakdown.maxTokens - breakdown.usedTokens);
    expect(breakdown.segments).toHaveLength(5);

    // Pre-compaction 4000-char entry (~1053 tokens) is dropped; live streaming delta (~540 tokens) is counted
    const liveStreamStore = {
      ...baseStore,
      activeSession: {
        sessionId: 'sess-live',
        title: 'Live',
        entries: [
          { id: 'e1', parentId: null, timestamp: '2026-12-07T00:00:00Z', kind: 'user', harnessMode: 'auto', content: 'A'.repeat(4000) },
          { id: 'c1', parentId: 'e1', timestamp: '2026-12-07T00:01:00Z', kind: 'compaction', harnessMode: 'auto', content: 'Compact summary' },
          { id: 'e2', parentId: 'c1', timestamp: '2026-12-07T00:02:00Z', kind: 'user', harnessMode: 'auto', content: 'Follow up' },
        ],
        todos: [],
      },
      streamingRun: { runId: 'r1', sessionId: 'sess-live', startedAtMs: 0, thinkingText: '', assistantText: '', activeTools: [], todos: [] },
    } as unknown as OsmatProductStore;
    setStreamingDeltaSnapshot({ runId: 'r1', sessionId: 'sess-live', thinkingText: '', assistantText: 'Streaming output '.repeat(120) });
    const liveBreakdown = computeContextUsageBreakdown(liveStreamStore, '');
    setStreamingDeltaSnapshot(null);
    const msgsSeg = liveBreakdown.segments.find((s) => s.id === 'messages')!;
    expect(msgsSeg.tokens).toBeGreaterThan(400);
    expect(msgsSeg.tokens).toBeLessThan(900);

    const hiddenControlsHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(DesktopWindowControls, { inTauriHost: false }),
      ),
    );
    expect(hiddenControlsHtml).toBe('');

    const controlsHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(DesktopWindowControls, { inTauriHost: true }),
      ),
    );
    expect(controlsHtml).toContain('win-caption-group');
    expect(controlsHtml).toContain('最小化窗口');
    expect(controlsHtml).toContain('关闭窗口');
  });

  it('filters full local and remote sessions before applying display caps and localizes CommandPaletteModal & CheckpointsModal', () => {
    const entries: PaletteEntry[] = [
      { id: 'ah-sidebar', group: 'sessions', label: 'Open all conversations', keywords: 'conversations 全部对话', run: () => {} },
      ...Array.from({ length: 12 }, (_, idx): PaletteEntry => {
        const n = String(idx + 1).padStart(2, '0');
        return {
          id: `ah-sess-r1-h${n}`,
          group: 'remote',
          capBucket: 'remoteSessions',
          label: `Remote session: RemoteSession-${n}`,
          keywords: `remote session 远端 会话 RemoteSession-${n}`,
          run: () => {},
        };
      }),
      ...Array.from({ length: 20 }, (_, idx): PaletteEntry => {
        const n = String(idx + 1).padStart(2, '0');
        return {
          id: `sess-local-${n}`,
          group: 'sessions',
          capBucket: 'localSessions',
          label: `AuditSession-${n}`,
          keywords: `AuditSession-${n} session 会话`,
          run: () => {},
        };
      }),
    ];

    // Empty query preserves default caps (8 remote, 15 local) without capping non-session entries
    const defaultFiltered = filterPaletteEntries(entries, '');
    expect(defaultFiltered.filter((e) => e.capBucket === 'remoteSessions')).toHaveLength(MAX_REMOTE_SESSION_RESULTS);
    expect(defaultFiltered.filter((e) => e.capBucket === 'localSessions')).toHaveLength(MAX_LOCAL_SESSION_RESULTS);
    expect(defaultFiltered.some((e) => e.id === 'ah-sidebar')).toBe(true);

    // Exact queries find sessions past the default display caps
    const matchLocal20 = filterPaletteEntries(entries, 'AuditSession-20');
    expect(matchLocal20.map((e) => e.id)).toEqual(['sess-local-20']);
    const matchRemote12 = filterPaletteEntries(entries, 'RemoteSession-12');
    expect(matchRemote12.map((e) => e.id)).toEqual(['ah-sess-r1-h12']);

    // Broad queries still cap matched results per bucket
    expect(filterPaletteEntries(entries, 'AuditSession')).toHaveLength(MAX_LOCAL_SESSION_RESULTS);
    expect(filterPaletteEntries(entries, 'RemoteSession')).toHaveLength(MAX_REMOTE_SESSION_RESULTS);

    const mockStore = {
      connectionMode: 'local-hub',
      hostCapabilities: { platform: 'desktop-web' },
      commandPaletteOpen: true,
      checkpointsModalOpen: true,
      setCommandPaletteOpen: () => {},
      setCheckpointsModalOpen: () => {},
      openContextSidebar: () => {},
      openWelcome: () => {},
      setStrengthProfile: () => {},
      refreshBootstrap: async () => {},
      setSettingsOpen: () => {},
      setFindInChatOpen: () => {},
      exportSessionMarkdown: async () => {},
      selectSession: () => {},
      setActivePage: () => {},
      toggleSkill: async () => {},
      rollbackCheckpoint: async () => {},
      activeSession: { sessionId: 'sess-1' },
      sessions: [
        { sessionId: 'sess-1', title: 'AuditSession-01', modelId: 'openai/gpt-5', pinned: true, archived: false },
        { sessionId: 'sess-2', title: 'AuditSession-02', modelId: 'openai/gpt-5', pinned: false, archived: true },
      ],
      skills: [
        { id: 'sk-1', name: 'CodeReview', summary: 'Review diffs', category: 'dev', enabled: true },
        { id: 'sk-2', name: 'DocGen', summary: 'Generate docs', category: 'docs', enabled: false },
      ],
      checkpoints: [
        { checkpointId: 'cp-1', sessionId: 'sess-1', filePath: 'src/app.ts', additions: 3, deletions: 1, rolledBack: false, diffPatch: '+const x = 1;' },
        { checkpointId: 'cp-2', sessionId: 'sess-2', filePath: 'src/old.ts', additions: 1, deletions: 0, rolledBack: true, diffPatch: '' },
      ],
    } as unknown as OsmatProductStore;

    const mockAgentHub = {
      runners: [{ id: 'r1', deviceName: 'Workstation-A' }],
      sessions: [
        { runnerId: 'r1', hubSessionId: 'h1', title: 'RemoteBuild-01', agent: 'codex', workspacePath: '/repo' },
      ],
      refreshSnapshot: async () => {},
    } as unknown as Parameters<typeof CommandPaletteModal>[0]['agentHub'];

    const renderModals = (locale: 'en' | 'zh') => ({
      paletteHtml: renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale, setLocale: () => {} },
          createElement(CommandPaletteModal, {
            store: mockStore,
            localChatId: 'sess-1',
            agentHub: mockAgentHub,
            themeMode: 'light',
            onOpenAgentHubSidebar: () => {},
            onOpenSettingsUsage: () => {},
            onOpenSettingsRunner: () => {},
            onOpenRemoteSession: () => {},
            onToggleQuickTheme: () => {},
          }),
        ),
      ),
      checkpointsHtml: renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale, setLocale: () => {} },
          createElement(CheckpointsModal, { store: mockStore }),
        ),
      ),
    });

    const en = renderModals('en');
    expect(en.paletteHtml).not.toMatch(/[\u4e00-\u9fff]/);
    expect(en.paletteHtml).toContain('Command Palette');
    expect(en.paletteHtml).toContain('Remote session: RemoteBuild-01');
    expect(en.paletteHtml).toContain('Sessions');
    expect(en.paletteHtml).toContain('Pinned');
    expect(en.paletteHtml).toContain('Archived');
    expect(en.paletteHtml).toContain('Disable skill: CodeReview');
    expect(en.checkpointsHtml).not.toMatch(/[\u4e00-\u9fff]/);
    expect(en.checkpointsHtml).toContain('File Checkpoints &amp; Rollback');
    expect(en.checkpointsHtml).toContain('Current session (1)');
    expect(en.checkpointsHtml).toContain('All checkpoints (2)');
    expect(en.checkpointsHtml).toContain('Rollback file');

    const zh = renderModals('zh');
    expect(zh.paletteHtml).toContain('全局命令面板');
    expect(zh.paletteHtml).toContain('远端会话：RemoteBuild-01');
    expect(zh.paletteHtml).toContain('已置顶');
    expect(zh.paletteHtml).toContain('已归档');
    expect(zh.checkpointsHtml).toContain('文件检查点与回滚');
    expect(zh.checkpointsHtml).toContain('当前会话 (1)');
    expect(zh.checkpointsHtml).toContain('全部检查点 (2)');
    expect(zh.checkpointsHtml).toContain('一键回滚文件');
  });
});
