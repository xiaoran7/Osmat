/**
 * Regression tests for:
 * 1) UI Preferences schema migrations (v3/v4/v5->v6, paletteVer, glass blur, opt-in crossDevice default)
 * 2) Notification permission & dispatch state machine (Tauri Windows desktop, Android bridge, mute guard)
 * 3) Local integration discovery fingerprint & AgentHub live turn progress (`liveTurnProgress.ts` + `foldRemoteEvents`)
 * Author: Tanner
 */
import type { LocalIntegrationCandidate } from '@osmat/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeUnconnectedFingerprint } from '../src/components/LocalIntegrationPromptDialog';
import { foldRemoteEvents, type RemoteEventEnvelope } from '../src/lib/agenthubRemoteClient';
import {
  extractLivePlanSteps,
  extractRunningBackgroundTasks,
  formatElapsedCompact,
  formatToolActionPhrase,
  looksLikeBackgroundTaskOutput,
  parsePlanStepsFromTool,
  resolveLiveActivityLabel,
} from '../src/lib/liveTurnProgress';
import {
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

  it('migrates legacy blank, stale-blob, preset, failed-v4, and low-alpha v5 installs to Osma acrylic v6', () => {
    const cases = [
      {
        name: 'v3 solid+none',
        raw: { surfaceStyle: 'solid', background: { mode: 'none', glassSchemaVer: 3, hasStoredBlob: false, mediaExternalUrl: '' } },
      },
      {
        name: 'v3 solid+none with stale hasStoredBlob',
        raw: { surfaceStyle: 'solid', background: { mode: 'none', glassSchemaVer: 3, hasStoredBlob: true, mediaExternalUrl: '' } },
      },
      {
        name: 'v3 solid+preset',
        raw: { surfaceStyle: 'solid', background: { mode: 'preset', preset: 'aurora', glassSchemaVer: 3 } },
      },
      {
        name: 'v4 failed migration stuck on solid+none',
        raw: { surfaceStyle: 'solid', background: { mode: 'none', glassSchemaVer: 4, hasStoredBlob: true } },
      },
    ];

    for (const tc of cases) {
      withMockLocalStorage({ 'osmat.v24.ui-prefs': JSON.stringify(tc.raw) }, () => {
        const prefs = readStoredUiPrefs();
        expect(prefs.background.mode, tc.name).toBe('default');
        expect(prefs.surfaceStyle, tc.name).toBe('acrylic');
        expect(prefs.background.glassSchemaVer, tc.name).toBe(CURRENT_GLASS_SCHEMA_VER);
        expect(prefs.background.hasStoredBlob, tc.name).toBe(false);
      });
    }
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

  it('handles Tauri desktop & Android notification permission FSMs, mute gating, and local integration fingerprints', async () => {
    const dispatched: CustomEvent[] = [];
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke: vi.fn(async () => undefined) },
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
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.type).toBe('osmat-desktop-alert');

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
});
