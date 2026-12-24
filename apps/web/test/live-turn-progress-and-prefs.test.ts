/**
 * Regression tests for:
 * 1) UI Preferences schema migrations (backdrop, palette, glass blur, opt-in crossDevice default)
 * 2) Notification permission & dispatch state machine (Tauri Windows desktop, Android bridge, mute guard)
 * 3) Local integration discovery fingerprint & AgentHub live turn progress (`liveTurnProgress.ts` + `foldRemoteEvents`)
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { LocalIntegrationCandidate } from '@osmat/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeUnconnectedFingerprint } from '../src/components/LocalIntegrationPromptDialog';
import {
  foldRemoteEvents,
  type RemoteEventEnvelope,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
  type SnapshotBindingUpdate,
} from '../src/lib/agenthubRemoteClient';
import { applyAcceptedTurnStartToSessions, canApplyTurnStart } from '../src/lib/remoteCommandRetry';
import { stabilizeSessions } from '../src/state/agentHubDiff';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import {
  MAX_REMOTE_TURN_ANCHORS,
  REMOTE_TURN_IDLE_FLICKER_GRACE_MS,
  extractLivePlanSteps,
  extractRunningBackgroundTasks,
  formatElapsedCompact,
  formatToolActionPhrase,
  getRemoteTurnAnchorCountForTest,
  looksLikeBackgroundTaskOutput,
  parsePlanStepsFromTool,
  resetRemoteTurnStartAnchorsForTest,
  resolveAnchoredRemoteTurnStart,
  resolveLiveActivityLabel,
} from '../src/lib/liveTurnProgress';
import {
  ACCENT_PALETTES,
  type AccentPresetId,
  CURRENT_GLASS_SCHEMA_VER,
  CURRENT_PALETTE_VER,
  DEFAULT_UI_PREFS,
  applySurfaceMaterialChoice,
  applyUiPrefsToDom,
  computeEffectiveGlassBlurPx,
  dispatchOsmatNotification,
  readNotificationPermissionState,
  readStoredUiPrefs,
  requestNotificationPermissionAction,
} from '../src/state/uiPreferences';

function withMockLocalStorage(initial: Record<string, string>, fn: () => void): void {
  const store = new Map<string, string>(Object.entries(initial));
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
    addEventListener: () => {},
  };
  try {
    fn();
  } finally {
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
  }
}

describe('UI preferences migrations, notifications FSM & live turn progress', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    [undefined, 'solid', 'none'],
    [{ surfaceStyle: 'solid', background: { mode: 'none', glassSchemaVer: 3, hasStoredBlob: true } }, 'solid', 'none'],
    [{ surfaceStyle: 'solid', background: { mode: 'preset', preset: 'aurora', glassSchemaVer: 3 } }, 'solid', 'preset'],
    [{ surfaceStyle: 'acrylic', background: { mode: 'diy', glassSchemaVer: 5 } }, 'acrylic', 'diy'],
    [{ surfaceStyle: 'acrylic', background: { ...DEFAULT_UI_PREFS.background, mode: 'default', glassSchemaVer: 6 } }, 'solid', 'none'],
    [{ surfaceStyle: 'acrylic', background: { mode: 'default', glassSchemaVer: 6, veilPct: 0 } }, 'acrylic', 'default'],
    [{ surfaceStyle: 'acrylic', background: { mode: 'default', glassSchemaVer: 6, glassAlpha: 0 } }, 'acrylic', 'default'],
    [{ surfaceStyle: 'solid', background: { mode: 'default', glassSchemaVer: 6 } }, 'solid', 'default'],
    [{ surfaceStyle: 'acrylic', background: { mode: 'default', glassSchemaVer: CURRENT_GLASS_SCHEMA_VER } }, 'acrylic', 'default'],
  ] as const)('keeps first paint and saved wallpaper choices in sync for %j', (raw, surface, mode) => {
    const boot = readFileSync(new URL('../public/theme-boot.js', import.meta.url), 'utf8');
    withMockLocalStorage(raw ? { 'osmat.v24.ui-prefs': JSON.stringify(raw) } : {}, () => {
      const prefs = readStoredUiPrefs();
      const dataset = {};
      runInNewContext(boot, {
        window: { location: { search: '' } }, localStorage: window.localStorage, URLSearchParams,
        document: { documentElement: { dataset, style: { setProperty() {} } }, querySelector: () => null },
      });
      expect(dataset).toMatchObject({ surface, backdropKind: mode, hasBackdrop: String(mode !== 'none') });
      expect(prefs.surfaceStyle).toBe(surface);
      expect(prefs.background.mode).toBe(mode);
      expect(prefs.background.glassSchemaVer).toBe(CURRENT_GLASS_SCHEMA_VER);
      expect(prefs.background.hasStoredBlob).toBe(false);
    });
  });

  it.each([
    { mediaKind: 'image', hasStoredBlob: true, mediaExternalUrl: '' },
    { mediaKind: 'video', hasStoredBlob: false, mediaExternalUrl: 'https://example.com/wallpaper.mp4' },
  ])('remembers an inactive wallpaper without enabling it on reload', media => {
    const background = { ...DEFAULT_UI_PREFS.background, ...media, mode: 'none' };
    withMockLocalStorage({ 'osmat.v24.ui-prefs': JSON.stringify({ background }) }, () => {
      expect(readStoredUiPrefs().background).toMatchObject({ mode: 'none', ...media });
    });
  });

  it.each([[true, 'always'], [false, 'auto'], ['never', 'never'], ['auto', 'auto']] as const)('preserves wrap choice %s', (wrapCode, expected) => {
    withMockLocalStorage({ 'osmat.v24.ui-prefs': JSON.stringify({ chat: { wrapCode } }) }, () => {
      expect(readStoredUiPrefs().chat.wrapCode).toBe(expected);
    });
  });

  it('preserves active custom media/DIY and respects explicit v5 solid+none choice', () => {
    withMockLocalStorage(
      {
        'osmat.v24.ui-prefs': JSON.stringify({
          surfaceStyle: 'liquid',
          background: { mode: 'media', hasStoredBlob: true, glassSchemaVer: 3 },
        }),
      },
      () => {
        const prefs = readStoredUiPrefs();
        expect(prefs.background.mode).toBe('media');
        expect(prefs.surfaceStyle).toBe('liquid');
        expect(prefs.background.hasStoredBlob).toBe(true);
      },
    );

    withMockLocalStorage(
      {
        'osmat.v24.ui-prefs': JSON.stringify({
          surfaceStyle: 'solid',
          background: { mode: 'none', glassSchemaVer: CURRENT_GLASS_SCHEMA_VER },
        }),
      },
      () => {
        const prefs = readStoredUiPrefs();
        expect(prefs.background.mode).toBe('none');
        expect(prefs.surfaceStyle).toBe('solid');
      },
    );

    const solidChoice = applySurfaceMaterialChoice(
      { ...readStoredUiPrefs(), surfaceStyle: 'acrylic' },
      'solid',
    );
    expect(solidChoice.surfaceStyle).toBe('solid');
    expect(solidChoice.background.glassSchemaVer).toBe(CURRENT_GLASS_SCHEMA_VER);

    // Legacy v5 overly-transparent acrylic auto-lifts to readable frosted default, while explicit v6 alpha=0 is preserved
    withMockLocalStorage(
      {
        'osmat.v24.ui-prefs': JSON.stringify({
          surfaceStyle: 'acrylic',
          background: { mode: 'default', glassAlpha: 0.26, acrylicBlurPx: 10, glassSchemaVer: 5, hasStoredBlob: false, mediaExternalUrl: '' },
        }),
      },
      () => {
        const lifted = readStoredUiPrefs();
        expect(lifted.background.glassSchemaVer).toBe(CURRENT_GLASS_SCHEMA_VER);
        expect(lifted.background.glassAlpha).toBeGreaterThanOrEqual(0.68);
        expect(lifted.background.acrylicBlurPx).toBeGreaterThanOrEqual(18);
      },
    );

    withMockLocalStorage(
      {
        'osmat.v24.ui-prefs': JSON.stringify({
          surfaceStyle: 'acrylic',
          background: { mode: 'default', glassAlpha: 0, acrylicBlurPx: 16, glassSchemaVer: CURRENT_GLASS_SCHEMA_VER, hasStoredBlob: false, mediaExternalUrl: '' },
        }),
      },
      () => {
        const explicitV6 = readStoredUiPrefs();
        expect(explicitV6.background.glassAlpha).toBeCloseTo(0, 2);
        expect(explicitV6.background.acrylicBlurPx).toBe(16);
      },
    );
  });

  it('migrates paletteVer osmanthus default, preserves surface/blur/font-scale math, and defaults crossDevice opt-in to false', () => {
    expect(DEFAULT_UI_PREFS.accent).toBe('osmanthus');
    expect(DEFAULT_UI_PREFS.paletteVer).toBe(CURRENT_PALETTE_VER);
    expect(DEFAULT_UI_PREFS.crossDevice?.allowRemoteDeviceControl).toBe(false);

    withMockLocalStorage(
      {
        'osmat.v24.ui-prefs': JSON.stringify({
          accent: 'forest',
          surfaceStyle: 'acrylic',
          background: { mode: 'default', glassSchemaVer: CURRENT_GLASS_SCHEMA_VER },
        }),
      },
      () => {
        expect(readStoredUiPrefs().accent).toBe('osmanthus');
      },
    );

    withMockLocalStorage(
      {
        'osmat.v24.ui-prefs': JSON.stringify({
          accent: 'forest',
          paletteVer: CURRENT_PALETTE_VER,
          surfaceStyle: 'acrylic',
          background: { mode: 'default', glassSchemaVer: CURRENT_GLASS_SCHEMA_VER },
        }),
      },
      () => {
        expect(readStoredUiPrefs().accent).toBe('forest');
      },
    );

    const liquidPrefs = applySurfaceMaterialChoice(DEFAULT_UI_PREFS, 'liquid');
    expect(liquidPrefs.surfaceStyle).toBe('liquid');
    expect(liquidPrefs.background.acrylicBlurPx).toBe(20);
    expect(liquidPrefs.background.specularPct).toBe(88);

    const acrylicPrefs = applySurfaceMaterialChoice(liquidPrefs, 'acrylic');
    expect(acrylicPrefs.surfaceStyle).toBe('acrylic');
    expect(acrylicPrefs.background.acrylicBlurPx).toBe(22);
    expect(acrylicPrefs.background.specularPct).toBe(64);

    expect(computeEffectiveGlassBlurPx({ acrylicBlurPx: 22, glassAlpha: 0.72, veilPct: 14 })).toBe(22);
    expect(computeEffectiveGlassBlurPx({ acrylicBlurPx: 22, glassAlpha: 0.18, veilPct: 0 })).toBe(0);
    expect(computeEffectiveGlassBlurPx({ acrylicBlurPx: 22, glassAlpha: 0, veilPct: 14 })).toBe(0);

    const cssVars = new Map<string, string>();
    const dataset: Record<string, string> = { theme: 'light' };
    vi.stubGlobal('document', {
      documentElement: {
        lang: 'zh-CN',
        dataset,
        style: { setProperty: (k: string, v: string) => { cssVars.set(k, v); } },
      },
    });
    applyUiPrefsToDom({ ...DEFAULT_UI_PREFS, textSize: 'small' });
    expect(Number(cssVars.get('--osmat-font-scale'))).toBeCloseTo(0.875, 3);
    applyUiPrefsToDom({ ...DEFAULT_UI_PREFS, textSize: 'largest' });
    expect(Number(cssVars.get('--osmat-font-scale'))).toBeCloseTo(1.25, 3);
    expect(cssVars.get('--cds-clay')).toBe('#b8591e');

    applyUiPrefsToDom({
      ...DEFAULT_UI_PREFS,
      surfaceStyle: 'acrylic',
      background: { ...DEFAULT_UI_PREFS.background, mode: 'default', glassAlpha: 0.12, veilPct: 0, acrylicBlurPx: 22 },
    });
    expect(dataset.ultraGlass).toBe('true');
    expect(dataset.glassBlurZero).toBe('true');
    expect(cssVars.get('--acrylic-blur')).toBe('0px');
    expect(cssVars.get('--glass-chrome-backdrop-filter')).toBe('none');
    expect(cssVars.get('--glass-backdrop-filter')).toBe('none');
  });

  it('keeps accent text above 4.5:1 at rest and on hover for each surface', () => {
    const luminance = (hex: string) => {
      const linear = (offset: number) => {
        const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
    };
    const vars = new Map<string, string>();
    const root = { dataset: { theme: '' }, style: { setProperty: (k: string, v: string) => vars.set(k, v) } };
    vi.stubGlobal('document', { documentElement: root });
    for (const accent of Object.keys(ACCENT_PALETTES) as AccentPresetId[]) {
      for (const theme of ['light', 'dark']) {
        root.dataset.theme = theme;
        for (const surfaceStyle of ['solid', 'acrylic', 'liquid'] as const) {
          applyUiPrefsToDom({ ...DEFAULT_UI_PREFS, accent, surfaceStyle });
          const ink = luminance(vars.get('--cds-on-clay')!);
          for (const token of ['--cds-clay', '--cds-clay-hover', '--remote-accent']) {
            const fill = luminance(vars.get(token)!);
            const ratio = (Math.max(ink, fill) + 0.05) / (Math.min(ink, fill) + 0.05);
            expect(ratio, [accent, theme, surfaceStyle, token].join(' ')).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    }
  });

  it('keeps focused browser and desktop quiet, while Android plays only the foreground alerts it owns', async () => {
    const prefs = { ...DEFAULT_UI_PREFS.notifications, enabled: true, fcmEnabled: false, ntfyEnabled: false };
    const desktop = vi.fn(async () => true);
    const browser = vi.fn();
    Object.assign(browser, { permission: 'granted' });
    vi.stubGlobal('document', { hidden: false, hasFocus: () => true });
    vi.stubGlobal('Notification', browser);
    vi.stubGlobal('window', { Notification: browser, __TAURI_INTERNALS__: { invoke: desktop } });
    await dispatchOsmatNotification('title', 'work', prefs);
    expect(desktop).not.toHaveBeenCalled();
    await dispatchOsmatNotification('title', 'test', prefs, true);
    expect(desktop).toHaveBeenCalledTimes(1);
    vi.stubGlobal('window', { Notification: browser });
    await dispatchOsmatNotification('title', 'work', prefs);
    expect(browser).not.toHaveBeenCalled();

    const sound = vi.fn(() => true);
    const post = vi.fn(() => true);
    const bridge = { postAlertNotification: post, playAlertSound: sound, isAppInForeground: () => true };
    vi.stubGlobal('window', { OsmatAndroidBridge: bridge });
    await dispatchOsmatNotification('title', 'web', prefs);
    await dispatchOsmatNotification('title', 'native', prefs, false, undefined, true);
    await dispatchOsmatNotification('title', 'muted', { ...prefs, enabled: false });
    expect(sound).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    bridge.isAppInForeground = () => false;
    await dispatchOsmatNotification('title', 'background', prefs);
    expect(post).toHaveBeenCalledOnce();
    expect(sound).toHaveBeenCalledOnce();
  });

  it('handles Tauri desktop & Android notification permission FSMs, mute gating, and local integration fingerprints', async () => {
    const dispatched: CustomEvent[] = [];
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke: vi.fn(async () => true) },
      dispatchEvent: (ev: CustomEvent) => {
        dispatched.push(ev);
        return true;
      },
    });
    vi.stubGlobal('Notification', {
      permission: 'denied',
      requestPermission: vi.fn(async () => 'denied'),
    });

    expect(readNotificationPermissionState()).toBe('granted');
    expect(await requestNotificationPermissionAction()).toBe('granted');
    const desktopRes = await dispatchOsmatNotification(
      '任务已完成',
      '桌面端工作站回复已生成',
      { ...DEFAULT_UI_PREFS.notifications, enabled: true, desktopBanner: true, ntfyEnabled: false },
      false,
    );
    expect(desktopRes.localShown).toBe(true);
    expect(dispatched).toHaveLength(0);
    expect(window.__TAURI_INTERNALS__.invoke).toHaveBeenCalledWith('osmat_notify_desktop', expect.objectContaining({ title: '任务已完成' }));

    const requestMock = vi.fn(() => false);
    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        getNotificationPermissionState: () => 'prompt',
        requestNotificationPermission: requestMock,
        openNotificationSettings: () => true,
      },
    });
    expect(readNotificationPermissionState()).toBe('prompt');
    expect(await requestNotificationPermissionAction()).toBe('pending');
    expect(requestMock).toHaveBeenCalledTimes(1);

    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        getNotificationPermissionState: () => 'blocked',
        requestNotificationPermission: requestMock,
        openNotificationSettings: () => true,
      },
    });
    expect(readNotificationPermissionState()).toBe('blocked');

    vi.stubGlobal('window', {
      OsmatAndroidBridge: {
        getNotificationPermissionState: () => 'granted',
        requestNotificationPermission: () => true,
        openNotificationSettings: () => true,
      },
    });
    expect(readNotificationPermissionState()).toBe('granted');

    const mutedRes = await dispatchOsmatNotification(
      'Muted',
      'Should not fire when master switch is off',
      { ...DEFAULT_UI_PREFS.notifications, enabled: false },
      false,
    );
    expect(mutedRes).toEqual({ localShown: false, ntfySent: false });

    const candidates: LocalIntegrationCandidate[] = [
      { id: 'ccs', name: 'CC Switch (CCS)', installed: true, running: false, alreadyConnected: false, summary: 'CCS', canConnectProxy: true },
      { id: 'magpie', name: 'Magpie', installed: true, running: true, alreadyConnected: false, summary: 'Magpie', canConnectProxy: true },
    ];
    expect(computeUnconnectedFingerprint(candidates)).toBe('ccs,magpie');
    expect(computeUnconnectedFingerprint(candidates.map((i) => ({ ...i, alreadyConnected: true })))).toBe('');
  });

  it('parses AgentHub v2.8.45 live action phrases, step checklist payloads & background tasks', () => {
    expect(formatElapsedCompact(0)).toBe('0s');
    expect(formatElapsedCompact(74)).toBe('1m 14s');
    expect(formatElapsedCompact(3720)).toBe('1h 2m');

    expect(
      formatToolActionPhrase({ id: 't1', kind: 'tool', title: 'edit_file', command: '{"Path":"D:/repo/App.tsx"}' }),
    ).toBe('Editing App.tsx');
    expect(
      formatToolActionPhrase({ id: 't2', kind: 'tool', title: 'read_file', command: '{"path":"src/main.kt"}' }),
    ).toBe('Reading main.kt');
    expect(
      formatToolActionPhrase({ id: 't3', kind: 'tool', title: 'grep_search', command: '{"query":"LiveTurnProgress"}' }),
    ).toBe('Searching LiveTurnProgress');
    expect(
      formatToolActionPhrase({ id: 't4', kind: 'tool', title: 'run_command', description: 'Run unit tests' }),
    ).toBe('Running run unit tests');
    expect(
      formatToolActionPhrase({ id: 't5', kind: 'tool', title: 'update_focus', command: '{"focus":"Checking build"}' }),
    ).toBe('Checking build');
    expect(
      formatToolActionPhrase({ id: 't6', kind: 'tool', title: 'TodoWrite', command: '{"todos":[]}' }),
    ).toBe('Updating steps');

    const parsedSteps = parsePlanStepsFromTool({
      id: 's1',
      kind: 'tool',
      title: 'update_steps',
      command: JSON.stringify({
        steps: [
          { title: 'Diagnose root cause', status: 'done' },
          { title: 'Implement live shimmer', status: 'in_progress' },
          { title: 'Run verification', status: 'pending' },
        ],
      }),
    });
    expect(parsedSteps).toEqual([
      { step: 'Diagnose root cause', status: 'completed' },
      { step: 'Implement live shimmer', status: 'in_progress' },
      { step: 'Run verification', status: 'pending' },
    ]);

    expect(looksLikeBackgroundTaskOutput('Tool is running as a background task with task id: abc')).toBe(true);
    expect(looksLikeBackgroundTaskOutput('Process running with session id 42')).toBe(true);
    expect(looksLikeBackgroundTaskOutput('Process running with session id 42\nProcess exited with code 0')).toBe(false);

    const items = [
      { id: 'u1', kind: 'user', text: 'Ship it' },
      {
        id: 'bg1',
        kind: 'tool',
        title: 'run_command',
        description: 'Dev server',
        command: 'npm run dev',
        status: 'running' as const,
        background: true,
      },
      {
        id: 'fg1',
        kind: 'tool',
        title: 'edit_file',
        command: '{"path":"src/components/LiveTurnProgress.tsx"}',
        status: 'running' as const,
      },
    ];
    expect(extractRunningBackgroundTasks(items)).toHaveLength(1);
    expect(resolveLiveActivityLabel(items, null)).toBe('Editing LiveTurnProgress.tsx');
    expect(resolveLiveActivityLabel(items, 'Reconnecting…')).toBe('Reconnecting…');
    expect(extractLivePlanSteps(items, parsedSteps, true)).toHaveLength(3);
  });

  it('keeps an earlier turn plan out of a new turn in the same session', () => {
    const events: RemoteEventEnvelope[] = [{
      cursor: 1, runner_id: 'r1',
      payload: { event: { kind: 'turn/plan/updated', binding: { hub_session_id: 'plan-owner' },
        raw: { params: { turnId: 'first', plan: [{ step: 'Review', status: 'in_progress' }] } } } },
    }];
    expect(foldRemoteEvents(events, 'plan-owner', [], 'first').planSteps).toHaveLength(1);
    expect(foldRemoteEvents(events, 'plan-owner', [], 'second').planSteps).toEqual([]);
  });

  it('folds turn/plan/updated and preserves background tasks across turn/completed', () => {
    const hubSessionId = 'hub_test_1';
    const events: RemoteEventEnvelope[] = [
      {
        cursor: 1,
        runner_id: 'r1',
        payload: {
          event: {
            kind: 'turn/plan/updated',
            binding: { hub_session_id: hubSessionId },
            raw: {
              params: {
                plan: [
                  { step: 'Inspect logs', status: 'completed' },
                  { step: 'Patch notification icon', status: 'in_progress' },
                ],
              },
            },
          },
        },
      },
      {
        cursor: 2,
        runner_id: 'r1',
        payload: {
          event: {
            kind: 'item/started',
            binding: { hub_session_id: hubSessionId },
            raw: {
              params: {
                item: {
                  id: 'cmd_bg',
                  type: 'commandExecution',
                  toolName: 'run_command',
                  command: 'npm run dev',
                  description: 'Local server',
                  status: 'running',
                  background: true,
                },
              },
            },
          },
        },
      },
      {
        cursor: 3,
        runner_id: 'r1',
        payload: {
          event: {
            kind: 'item/started',
            binding: { hub_session_id: hubSessionId },
            raw: {
              params: {
                item: {
                  id: 'cmd_fg',
                  type: 'commandExecution',
                  toolName: 'run_command',
                  command: 'npm test',
                  status: 'running',
                },
              },
            },
          },
        },
      },
      {
        cursor: 4,
        runner_id: 'r1',
        payload: {
          event: {
            kind: 'turn/completed',
            binding: { hub_session_id: hubSessionId },
            raw: { params: {} },
          },
        },
      },
    ];

    const folded = foldRemoteEvents(events, hubSessionId);
    expect(folded.planSteps).toEqual([
      { step: 'Inspect logs', status: 'completed' },
      { step: 'Patch notification icon', status: 'in_progress' },
    ]);
    const bg = folded.items.find((i) => i.id === 'cmd_bg');
    const fg = folded.items.find((i) => i.id === 'cmd_fg');
    expect(bg?.status).toBe('running');
    expect(bg?.background).toBe(true);
    expect(bg?.description).toBe('Local server');
    expect(fg?.status).toBe('completed');
  });

  it('preserves remote turn anchors across single-frame idle flickers, converges immediately on real completion, and caps map size', () => {
    resetRemoteTurnStartAnchorsForTest();
    const scope = 'ws-a::hub-1';

    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-1', true, 10_000, 10_000)).toBe(10_000);
    expect(resolveAnchoredRemoteTurnStart(scope, '', false, 10_000, 25_000)).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-1', true, 10_000, 26_000)).toBe(10_000);

    expect(resolveAnchoredRemoteTurnStart(scope, '', false, 10_000, 27_000)).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-2', true, 10_000, 28_000)).toBe(28_000);

    expect(resolveAnchoredRemoteTurnStart(scope, '', false, 28_000, 30_000)).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scope, '', false, 28_000, 33_000)).toBeNull();
    expect(
      resolveAnchoredRemoteTurnStart(scope, 'turn-2', true, 28_000, 30_000 + REMOTE_TURN_IDLE_FLICKER_GRACE_MS + 1),
    ).toBe(30_000 + REMOTE_TURN_IDLE_FLICKER_GRACE_MS + 1);

    expect(resolveAnchoredRemoteTurnStart(scope, '', false, 28_000, 40_000)).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scope, '', true, 28_000, 41_000)).toBe(41_000);

    resetRemoteTurnStartAnchorsForTest();
    for (let i = 0; i < MAX_REMOTE_TURN_ANCHORS + 5; i += 1) {
      resolveAnchoredRemoteTurnStart(`scope-${i}`, `t-${i}`, true, 100_000 + i, 100_000 + i);
    }
    expect(getRemoteTurnAnchorCountForTest()).toBe(MAX_REMOTE_TURN_ANCHORS);
    expect(resolveAnchoredRemoteTurnStart('scope-0', 't-0', true, null, 200_000)).toBe(200_000);
    expect(resolveAnchoredRemoteTurnStart(`scope-${MAX_REMOTE_TURN_ANCHORS + 4}`, `t-${MAX_REMOTE_TURN_ANCHORS + 4}`, true, null, 200_000))
      .toBe(100_000 + MAX_REMOTE_TURN_ANCHORS + 4);
  });
});

describe('Remote binding fencing and functional snapshot commits', () => {
  const runner: RemoteRunnerInfo = {
    id: 'ws-a',
    deviceName: 'Workstation A',
    online: true,
    hostGeneration: 'gen-1',
    workspaces: ['/work/osmat'],
    workspaceLabels: { '/work/osmat': 'osmat' },
    candidates: [],
    hasFullDiscovery: true,
  };

  const makeSession = (overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo => ({
    hubSessionId: 'hub-1',
    runnerId: 'ws-a',
    title: 'Osmat session',
    agent: 'codex',
    workspacePath: '/work/osmat',
    executionState: 'running',
    controlConnected: true,
    hostGeneration: 'gen-1',
    online: true,
    providerSessionId: 'prov-1',
    currentTurnId: 'turn-1',
    bindingStateAtMs: 2_000,
    ...overrides,
  });

  const makeBindingUpdate = (
    bindingOverrides: Record<string, unknown> = {},
  ): SnapshotBindingUpdate => ({
    runnerId: 'ws-a',
    provider: 'codex',
    binding: {
      hub_session_id: 'hub-1',
      provider_session_id: 'prov-1',
      workspace_path: '/work/osmat',
      host_generation: 'gen-1',
      execution_state: 'idle',
      control_connected: true,
      current_turn_id: null,
      ...bindingOverrides,
    } as SnapshotBindingUpdate['binding'],
  });

  it('rejects stale idle binding updates and keeps bindingStateAtMs monotonic across identity changes', () => {
    const running = makeSession();
    const afterStale = applyBindingUpdatesToSessions([running], [makeBindingUpdate()], [runner], 1_000);
    expect(afterStale).toEqual([running]);
    expect(afterStale[0]?.executionState).toBe('running');
    expect(afterStale[0]?.currentTurnId).toBe('turn-1');
    expect(afterStale[0]?.bindingStateAtMs).toBe(2_000);

    // Legitimate newer idle transition converges and advances the fence
    const afterDone = applyBindingUpdatesToSessions(afterStale, [makeBindingUpdate()], [runner], 3_000);
    expect(afterDone[0]?.executionState).toBe('idle');
    expect(afterDone[0]?.currentTurnId).toBeNull();
    expect(afterDone[0]?.bindingStateAtMs).toBe(3_000);

    // New hostGeneration or new providerSessionId bypasses the old fence without rewinding bindingStateAtMs
    const runnerGen2: RemoteRunnerInfo = { ...runner, hostGeneration: 'gen-2' };
    const afterNewGen = applyBindingUpdatesToSessions(
      [running],
      [makeBindingUpdate({ host_generation: 'gen-2' })],
      [runnerGen2],
      1_000,
    );
    expect(afterNewGen[0]?.hostGeneration).toBe('gen-2');
    expect(afterNewGen[0]?.executionState).toBe('idle');
    expect(afterNewGen[0]?.bindingStateAtMs).toBe(2_000);

    const afterNewProvider = applyBindingUpdatesToSessions(
      [running],
      [makeBindingUpdate({ provider_session_id: 'prov-2' })],
      [runner],
      1_000,
    );
    expect(afterNewProvider[0]?.providerSessionId).toBe('prov-2');
    expect(afterNewProvider[0]?.executionState).toBe('idle');
    expect(afterNewProvider[0]?.bindingStateAtMs).toBe(2_000);
  });

  it('advances bindingStateAtMs monotonically on control takeover without turnId and fences older snapshots', () => {
    const beforeNow = Date.now();
    const uncontrolled = makeSession({
      controlConnected: false,
      executionState: 'idle',
      currentTurnId: null,
      bindingStateAtMs: undefined,
    });
    const takenOver = applyAcceptedTurnStartToSessions(
      [uncontrolled],
      'ws-a',
      'hub-1',
      'gen-1',
      beforeNow,
      undefined,
      canApplyTurnStart,
    );
    expect(takenOver[0]?.controlConnected).toBe(true);
    expect(takenOver[0]?.bindingStateAtMs).toBeGreaterThanOrEqual(beforeNow);

    // An in-flight snapshot started before takeover must not flip controlConnected back to false
    const afterStaleSnap = stabilizeSessions(takenOver, [uncontrolled], beforeNow - 500);
    expect(afterStaleSnap).toBe(takenOver);
    expect(afterStaleSnap[0]?.controlConnected).toBe(true);

    // Never rewinds an already-higher bindingStateAtMs when taking over or setting turnId
    const futureFence = beforeNow + 60_000;
    const futureSession = makeSession({
      controlConnected: false,
      executionState: 'idle',
      currentTurnId: null,
      bindingStateAtMs: futureFence,
    });
    const takenOverFuture = applyAcceptedTurnStartToSessions(
      [futureSession],
      'ws-a',
      'hub-1',
      'gen-1',
      futureFence,
      'turn-2',
      canApplyTurnStart,
    );
    expect(takenOverFuture[0]?.bindingStateAtMs).toBe(futureFence);
    expect(takenOverFuture[0]?.currentTurnId).toBe('turn-2');
  });

  it('preserves queued optimistic turn start when a stale snapshot commits via functional updater', () => {
    const baseIdle = makeSession({
      controlConnected: false,
      executionState: 'idle',
      currentTurnId: null,
      bindingStateAtMs: undefined,
    });
    const snapshotStartedAt = Date.now() - 250;
    const queuedUpdaters: Array<(prev: RemoteSessionInfo[]) => RemoteSessionInfo[]> = [];

    // 1. Optimistic turn start queues a functional setSessions updater while snapshot is in flight
    queuedUpdaters.push((prev) =>
      applyAcceptedTurnStartToSessions(prev, 'ws-a', 'hub-1', 'gen-1', Date.now(), 'turn-9', canApplyTurnStart),
    );
    // 2. Stale snapshot completes before React flushes and queues its own functional reconciliation
    const prevRefAtSnap = [baseIdle];
    const preview = stabilizeSessions(prevRefAtSnap, [baseIdle], snapshotStartedAt);
    queuedUpdaters.push((prev) =>
      prev === prevRefAtSnap ? preview : stabilizeSessions(prev, [baseIdle], snapshotStartedAt),
    );

    const finalSessions = queuedUpdaters.reduce((acc, updater) => updater(acc), [baseIdle]);
    expect(finalSessions[0]?.controlConnected).toBe(true);
    expect(finalSessions[0]?.executionState).toBe('running');
    expect(finalSessions[0]?.currentTurnId).toBe('turn-9');
  });
});
