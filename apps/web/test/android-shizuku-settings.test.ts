/**
 * Regression tests for Android Shizuku status derivation, synchronized store updates,
 * disarm outcome verification, and authenticated `/v1/events` SSE biometric approval handling.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeShizukuLiveStatus, ProductHostCapabilities } from '@osmat/protocol';

const hookStates: unknown[] = [];
const hookRefs: Array<{ current: unknown }> = [];
const effectCleanups: Array<() => void> = [];
let hookCursor = 0;

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const idx = hookCursor++;
      if (!(idx in hookStates)) {
        hookStates[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        hookStates[idx] = typeof next === 'function'
          ? (next as (prev: T) => T)(hookStates[idx] as T)
          : next;
      };
      return [hookStates[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = hookCursor++;
      if (!(idx in hookRefs)) hookRefs[idx] = { current: initial };
      return hookRefs[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useMemo: <T,>(factory: () => T) => factory(),
    useEffect: (effect: () => void | (() => void)) => {
      const cleanup = effect();
      if (typeof cleanup === 'function') effectCleanups.push(cleanup);
    },
  };
});

vi.mock('../src/i18n/messages', () => ({
  useI18n: () => ({
    locale: 'en' as const,
    t: {
      rowPower: 'Power',
      valRestricted: 'Restricted',
      valSmooth: 'Smooth',
      valPhoneOnly: 'Phone only',
      rowPowerDetail: 'Keep alive',
      valReady: 'Ready',
      valOnDemand: 'On-demand',
      rowResetBg: 'Reset',
      rowResetBgDetail: 'Reset bg',
    },
  }),
}));

const fetchProductAndroidStatusMock = vi.fn<() => Promise<Record<string, unknown> | null>>();
const invokeProductShizukuMock = vi.fn<(action: string, payload?: Record<string, unknown>) => Promise<Record<string, unknown>>>();

vi.mock('../src/state/productApiClient', async () => {
  const actual = await vi.importActual<typeof import('../src/state/productApiClient')>('../src/state/productApiClient');
  return {
    ...actual,
    fetchProductAndroidStatus: (...args: []) => fetchProductAndroidStatusMock(...args),
    invokeProductShizuku: (...args: [string, Record<string, unknown>?]) => invokeProductShizukuMock(...args),
  };
});

import {
  evaluateShizukuDisarmOutcome,
  parseBridgeBiometricApprovalResult,
  parseBridgeEmergencyStopResult,
  resolveShizukuViewState,
  subscribeShizukuApprovalEvents,
} from '../src/state/androidShizukuControl';
import { SettingsSystemPanel } from '../src/components/SettingsPluginsAndSystemPanels';
import { SettingsNavRow, SettingsSwitchRow } from '../src/components/Primitives';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import { useProductStoreAux } from '../src/state/useProductStoreAux';
import { resetAndroidLoopbackTokenCacheForTest } from '../src/state/productAndroidBridge';
import type { OsmatProductStore } from '../src/types/product';

function makeShizuku(overrides: Partial<NativeShizukuLiveStatus> = {}): NativeShizukuLiveStatus {
  return {
    installed: true,
    binderAlive: true,
    permissionGranted: true,
    serviceBound: true,
    uid: 2000,
    version: 13,
    armed: false,
    displayMode: 'main_screen',
    virtualDisplayId: null,
    lastError: null,
    ...overrides,
  };
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) out.push(el);
  if (el.props && 'children' in el.props) {
    findElements(el.props.children as ReactNode, predicate, out);
  }
  return out;
}

function makeControlledSseStream() {
  const encoder = new TextEncoder();
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
    },
  });
  return {
    stream,
    push(chunk: string) {
      ctrl.enqueue(encoder.encode(chunk));
    },
    close() {
      try { ctrl.close(); } catch { /* already closed */ }
    },
  };
}

function makeAndroidStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'android-standalone',
    hostCapabilities: {
      platform: 'android',
      workspaceRoot: '/data/local/tmp',
      shizuku: makeShizuku(),
    },
    androidStatus: {
      power: { cgroupFrozen: false },
      shizuku: makeShizuku(),
    },
    osmatHome: {
      rootDir: '~/.Osmat',
      configFile: '~/.Osmat/config.json',
      memoryDir: '~/.Osmat/memory',
      skillsDir: '~/.Osmat/skills',
      memoryPrivacy: 'file-only',
      initialized: true,
    },
    applyShizukuSnapshot: vi.fn(),
    refreshAndroidStatus: vi.fn(async () => {}),
    invokeShizukuAction: vi.fn(async () => ({ ok: true, shizuku: makeShizuku({ armed: false }) })),
    pushToast: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

const originalWindow = (globalThis as { window?: unknown }).window;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  hookStates.length = 0;
  hookRefs.length = 0;
  effectCleanups.length = 0;
  hookCursor = 0;
  fetchProductAndroidStatusMock.mockReset();
  invokeProductShizukuMock.mockReset();
  resetAndroidLoopbackTokenCacheForTest();
});

afterEach(() => {
  while (effectCleanups.length > 0) {
    effectCleanups.pop()?.();
  }
  (globalThis as { window?: unknown }).window = originalWindow;
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('resolveShizukuViewState & disarm helpers', () => {
  it('requires both binderAlive and permissionGranted for ready and avoids OR across unsynced snapshots', () => {
    const aliveNoPerm = resolveShizukuViewState(
      makeShizuku({ binderAlive: true, permissionGranted: false, armed: false }),
      makeShizuku({ binderAlive: true, permissionGranted: true, armed: true }),
    );
    expect(aliveNoPerm.ready).toBe(false);
    expect(aliveNoPerm.armed).toBe(false);

    const readyArmed = resolveShizukuViewState(
      makeShizuku({ binderAlive: true, permissionGranted: true, armed: true }),
      null,
    );
    expect(readyArmed.ready).toBe(true);
    expect(readyArmed.armed).toBe(true);

    const fallbackFromAndroidStatus = resolveShizukuViewState(
      undefined,
      makeShizuku({ binderAlive: true, permissionGranted: true, armed: true }),
    );
    expect(fallbackFromAndroidStatus.ready).toBe(true);
    expect(fallbackFromAndroidStatus.armed).toBe(true);
  });

  it('parses emergencyStopShizuku JSON snapshot and validates disarm outcome strictly', () => {
    const raw = JSON.stringify({
      ok: true,
      disarmed: true,
      shizuku: makeShizuku({ armed: false }),
    });
    const parsed = parseBridgeEmergencyStopResult(raw);
    expect(parsed?.ok).toBe(true);
    expect(parsed?.shizuku?.armed).toBe(false);

    expect(evaluateShizukuDisarmOutcome({ ok: true, shizuku: makeShizuku({ armed: false }) }, parsed)).toEqual({
      ok: true,
    });
    expect(evaluateShizukuDisarmOutcome({ ok: true, shizuku: makeShizuku({ armed: true }) }, parsed).ok).toBe(false);
    expect(evaluateShizukuDisarmOutcome({ ok: false, error: 'binder_dead' }, parsed)).toEqual({
      ok: false,
      error: 'binder_dead',
    });
  });

  it('parses requestBiometricApproval JSON and returns structured error on malformed or empty input', () => {
    expect(parseBridgeBiometricApprovalResult(JSON.stringify({ ok: true, nonce: ' n_123 ' }))).toEqual({
      ok: true,
      nonce: 'n_123',
    });
    expect(parseBridgeBiometricApprovalResult(JSON.stringify({ ok: false, error: 'untrusted_origin' }))).toEqual({
      ok: false,
      error: 'untrusted_origin',
    });
    expect(parseBridgeBiometricApprovalResult(JSON.stringify({
      ok: false,
      error: 'challenge_failed',
      message: 'StrongBox unavailable',
    }))).toEqual({
      ok: false,
      error: 'challenge_failed',
      message: 'StrongBox unavailable',
    });
    expect(parseBridgeBiometricApprovalResult('')).toEqual({ ok: false, error: 'invalid_bridge_response' });
    expect(parseBridgeBiometricApprovalResult('   ')).toEqual({ ok: false, error: 'invalid_bridge_response' });
    expect(parseBridgeBiometricApprovalResult('{bad-json')).toEqual({ ok: false, error: 'invalid_bridge_response' });
    expect(parseBridgeBiometricApprovalResult('[]')).toEqual({ ok: false, error: 'invalid_bridge_response' });
    expect(parseBridgeBiometricApprovalResult(undefined)).toEqual({ ok: false, error: 'invalid_bridge_response' });
  });
});

describe('useProductStoreAux Shizuku sync and monotonic sequence guard', () => {
  it('updates hostCapabilities.shizuku and androidStatus.shizuku together and drops stale refreshAndroidStatus responses', async () => {
    let hostCaps: ProductHostCapabilities = {
      platform: 'android',
      workspaceRoot: '',
      shizuku: makeShizuku({ armed: true }),
    };
    const setHostCapabilities = vi.fn((updater: ProductHostCapabilities | ((prev: ProductHostCapabilities) => ProductHostCapabilities)) => {
      hostCaps = typeof updater === 'function' ? updater(hostCaps) : updater;
    });

    const renderAux = () => {
      hookCursor = 0;
      return useProductStoreAux({
        connectionMode: 'android-standalone',
        selectedWorkspacePath: '',
        setSelectedWorkspacePathState: vi.fn(),
        setSessions: vi.fn(),
        activeSessionIdRef: { current: '' },
        setHostCapabilities,
        addQuote: vi.fn(),
        pushToast: vi.fn(),
      });
    };

    let resolveStaleRefresh!: (value: Record<string, unknown> | null) => void;
    let resolveFreshRefresh!: (value: Record<string, unknown> | null) => void;
    fetchProductAndroidStatusMock
      .mockImplementationOnce(() => new Promise((r) => { resolveStaleRefresh = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveFreshRefresh = r; }));

    invokeProductShizukuMock.mockResolvedValueOnce({
      ok: true,
      shizuku: makeShizuku({ armed: false }),
    });

    let aux = renderAux();
    // Start an earlier refresh that will resolve late with stale armed=true
    const stalePromise = aux.refreshAndroidStatus();

    // Disarm finishes before the stale refresh resolves
    await aux.invokeShizukuAction('disarm');
    aux = renderAux();

    expect(hostCaps.shizuku?.armed).toBe(false);
    expect((aux.androidStatus?.shizuku as NativeShizukuLiveStatus | undefined)?.armed).toBe(false);

    // Late stale refresh resolves with armed=true — must be ignored!
    resolveStaleRefresh({ shizuku: makeShizuku({ armed: true }) });
    await stalePromise;
    aux = renderAux();

    expect(hostCaps.shizuku?.armed).toBe(false);
    expect((aux.androidStatus?.shizuku as NativeShizukuLiveStatus | undefined)?.armed).toBe(false);

    // Fresh refresh triggered by invokeShizukuAction resolves with armed=false
    resolveFreshRefresh({ shizuku: makeShizuku({ armed: false }), power: { cgroupFrozen: false } });
    await flushMicrotasks();
    aux = renderAux();
    expect(hostCaps.shizuku?.armed).toBe(false);
    expect((aux.androidStatus?.shizuku as NativeShizukuLiveStatus | undefined)?.armed).toBe(false);
  });
});

describe('subscribeShizukuApprovalEvents', () => {
  it('authenticates via withAndroidLoopbackAuth, filters by nonce+action, and aborts cleanly on match or timeout', async () => {
    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', port: '4391', search: '', pathname: '/', hash: '' },
      OsmatAndroidBridge: { getLoopbackToken: () => 'tok-shizuku-test' },
    };

    const sse = makeControlledSseStream();
    let capturedSignal: AbortSignal | undefined;
    let capturedHeaders: Headers | undefined;
    globalThis.fetch = vi.fn(async (_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      capturedHeaders = new Headers(init?.headers);
      return new Response(sse.stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as typeof fetch;

    const onSigned = vi.fn();
    const onFailed = vi.fn();
    const onTimeoutOrEnded = vi.fn();

    const cleanup = subscribeShizukuApprovalEvents({
      nonce: 'arm_target',
      action: 'shizuku_arm',
      timeoutMs: 10_000,
      onSigned,
      onFailed,
      onTimeoutOrEnded,
    });

    await flushMicrotasks();
    expect(capturedHeaders?.get('X-Osmat-Token')).toBe('tok-shizuku-test');
    expect(capturedHeaders?.get('Accept')).toBe('text/event-stream');

    // Non-matching frames must be ignored
    sse.push(': connected after=0\n\n');
    sse.push('id: 1\nevent: approval.hardware_signed\ndata: {"ok":true,"action":"shizuku_arm","nonce":"other_nonce","armed":true}\n\n');
    sse.push('id: 2\nevent: approval.hardware_signed\ndata: {"ok":true,"action":"other_action","nonce":"arm_target","armed":true}\n\n');
    await flushMicrotasks();
    expect(onSigned).not.toHaveBeenCalled();
    expect(capturedSignal?.aborted).toBe(false);

    // Matching frame split across chunks
    const signedPayload = JSON.stringify({
      ok: true,
      action: 'shizuku_arm',
      nonce: 'arm_target',
      armed: true,
      shizuku: makeShizuku({ armed: true }),
    });
    sse.push(`id: 3\nevent: approval.hardware_signed\ndata: ${signedPayload.slice(0, 24)}`);
    await flushMicrotasks();
    expect(onSigned).not.toHaveBeenCalled();

    sse.push(`${signedPayload.slice(24)}\n\n`);
    await flushMicrotasks();

    expect(onSigned).toHaveBeenCalledTimes(1);
    expect(onSigned.mock.calls[0]?.[0]).toMatchObject({
      ok: true,
      action: 'shizuku_arm',
      nonce: 'arm_target',
      armed: true,
      shizuku: { armed: true },
    });
    expect(capturedSignal?.aborted).toBe(true);
    expect(onFailed).not.toHaveBeenCalled();
    expect(onTimeoutOrEnded).not.toHaveBeenCalled();
    cleanup();
  });

  it('aborts and invokes fallback callback when approval times out', async () => {
    vi.useFakeTimers();
    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', port: '4391', search: '', pathname: '/', hash: '' },
      OsmatAndroidBridge: { getLoopbackToken: () => 'tok-timeout' },
    };

    let capturedSignal: AbortSignal | undefined;
    globalThis.fetch = vi.fn((_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    }) as typeof fetch;

    const onTimeoutOrEnded = vi.fn();
    subscribeShizukuApprovalEvents({
      nonce: 'arm_slow',
      action: 'shizuku_arm',
      timeoutMs: 250,
      onSigned: vi.fn(),
      onFailed: vi.fn(),
      onTimeoutOrEnded,
    });

    await vi.advanceTimersByTimeAsync(260);
    expect(capturedSignal?.aborted).toBe(true);
    expect(onTimeoutOrEnded).toHaveBeenCalledTimes(1);
  });
});

describe('SettingsSystemPanel Android Shizuku UI flows', () => {
  const renderPanel = (store: OsmatProductStore) => {
    hookCursor = 0;
    return SettingsSystemPanel({
      store,
      inTauriHost: false,
      isMobile: true,
      prefs: DEFAULT_UI_PREFS,
      updateUiPrefs: () => {},
      resetAppearance: async () => {},
    });
  };

  it('shows On-demand when binderAlive=true and permissionGranted=false, and Ready only when both are true', () => {
    const storeNotGranted = makeAndroidStore({
      hostCapabilities: {
        platform: 'android',
        workspaceRoot: '',
        shizuku: makeShizuku({ binderAlive: true, permissionGranted: false, armed: false }),
      },
      androidStatus: {
        shizuku: makeShizuku({ binderAlive: true, permissionGranted: true, armed: true }),
      },
    });
    const tree1 = renderPanel(storeNotGranted);
    const grantRow1 = findElements(tree1, (el) => el.type === SettingsNavRow && el.props.title === 'Grant Shizuku Screen Access')[0]!;
    const armSwitch1 = findElements(tree1, (el) => el.type === SettingsSwitchRow && el.props.title === 'Enable Shizuku for Agent')[0]!;
    expect(grantRow1.props.value).toBe('On-demand');
    expect(grantRow1.props.badgeTone).toBe('muted');
    expect(armSwitch1.props.checked).toBe(false);

    const storeReady = makeAndroidStore({
      hostCapabilities: {
        platform: 'android',
        workspaceRoot: '',
        shizuku: makeShizuku({ binderAlive: true, permissionGranted: true, armed: true }),
      },
    });
    const tree2 = renderPanel(storeReady);
    const grantRow2 = findElements(tree2, (el) => el.type === SettingsNavRow && el.props.title === 'Grant Shizuku Screen Access')[0]!;
    const armSwitch2 = findElements(tree2, (el) => el.type === SettingsSwitchRow && el.props.title === 'Enable Shizuku for Agent')[0]!;
    expect(grantRow2.props.value).toBe('Ready');
    expect(grantRow2.props.badgeTone).toBe('ok');
    expect(armSwitch2.props.checked).toBe(true);
  });

  it('parses emergencyStopShizuku snapshot on disarm and shows locked toast only on verified disarm', async () => {
    const bridgeSnap = makeShizuku({ armed: false });
    (globalThis as { window?: unknown }).window = {
      OsmatAndroidBridge: {
        emergencyStopShizuku: vi.fn(() => JSON.stringify({ ok: true, disarmed: true, shizuku: bridgeSnap })),
      },
    };

    const store = makeAndroidStore({
      hostCapabilities: { platform: 'android', workspaceRoot: '', shizuku: makeShizuku({ armed: true }) },
      invokeShizukuAction: vi.fn()
        .mockResolvedValueOnce({ ok: true, shizuku: makeShizuku({ armed: false }) })
        .mockResolvedValueOnce({ ok: false, error: 'disarm_denied', shizuku: makeShizuku({ armed: true }) }),
    });

    const tree = renderPanel(store);
    const armSwitch = findElements(tree, (el) => el.type === SettingsSwitchRow && el.props.title === 'Enable Shizuku for Agent')[0]!;

    // Case 1: Successful disarm
    (armSwitch.props.onChange as (next: boolean) => void)(false);
    await flushMicrotasks();

    expect(store.applyShizukuSnapshot).toHaveBeenCalledWith(bridgeSnap);
    expect(store.pushToast).toHaveBeenLastCalledWith('Shizuku screen control locked');

    // Case 2: Failed disarm must show error toast instead of locked toast
    (armSwitch.props.onChange as (next: boolean) => void)(false);
    await flushMicrotasks();

    expect(store.pushToast).toHaveBeenLastCalledWith('disarm_denied');
  });

  it('handles approval.hardware_signed, approval.hardware_failed, and unmount cleanup over /v1/events SSE', async () => {
    const signedSse = makeControlledSseStream();
    const signedDeniedSse = makeControlledSseStream();
    const failedSse = makeControlledSseStream();
    const unmountSse = makeControlledSseStream();
    const streams = [signedSse, signedDeniedSse, failedSse, unmountSse];
    const signals: AbortSignal[] = [];

    globalThis.fetch = vi.fn(async (_input, init) => {
      if (init?.signal) signals.push(init.signal);
      const nextStream = streams.shift()!;
      return new Response(nextStream.stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as typeof fetch;

    const nonces = ['nonce_ok', 'nonce_signed_denied', 'nonce_fail', 'nonce_unmount'];
    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', port: '4391', search: '', pathname: '/', hash: '' },
      OsmatAndroidBridge: {
        getLoopbackToken: () => 'tok-panel',
        requestBiometricApproval: vi.fn(() => JSON.stringify({
          ok: true,
          status: 'prompt_dispatched',
          nonce: nonces.shift(),
        })),
      },
    };

    const store = makeAndroidStore({
      hostCapabilities: { platform: 'android', workspaceRoot: '', shizuku: makeShizuku({ armed: false }) },
    });

    const tree = renderPanel(store);
    const armSwitch = findElements(tree, (el) => el.type === SettingsSwitchRow && el.props.title === 'Enable Shizuku for Agent')[0]!;

    // 1) approval.hardware_signed (armed=true)
    (armSwitch.props.onChange as (next: boolean) => void)(true);
    await flushMicrotasks();
    const armedSnap = makeShizuku({ armed: true });
    signedSse.push(`id: 10\nevent: approval.hardware_signed\ndata: ${JSON.stringify({
      ok: true,
      action: 'shizuku_arm',
      nonce: 'nonce_ok',
      armed: true,
      shizuku: armedSnap,
    })}\n\n`);
    await flushMicrotasks();

    expect(store.applyShizukuSnapshot).toHaveBeenCalledWith(armedSnap);
    expect(store.refreshAndroidStatus).toHaveBeenCalled();
    expect(store.pushToast).toHaveBeenLastCalledWith('Shizuku screen control enabled');
    expect(signals[0]?.aborted).toBe(true);

    // 2) approval.hardware_signed (ok=false, armed=false)
    (armSwitch.props.onChange as (next: boolean) => void)(true);
    await flushMicrotasks();
    const deniedSnap = makeShizuku({ armed: false, permissionGranted: false });
    signedDeniedSse.push(`id: 11\nevent: approval.hardware_signed\ndata: ${JSON.stringify({
      ok: false,
      action: 'shizuku_arm',
      nonce: 'nonce_signed_denied',
      armed: false,
      error: 'shizuku_permission_required',
      shizuku: deniedSnap,
    })}\n\n`);
    await flushMicrotasks();

    expect(store.applyShizukuSnapshot).toHaveBeenCalledWith(deniedSnap);
    expect(store.pushToast).toHaveBeenLastCalledWith('shizuku_permission_required');
    expect(signals[1]?.aborted).toBe(true);

    // 3) approval.hardware_failed
    (armSwitch.props.onChange as (next: boolean) => void)(true);
    await flushMicrotasks();
    failedSse.push(`id: 12\nevent: approval.hardware_failed\ndata: ${JSON.stringify({
      ok: false,
      action: 'shizuku_arm',
      nonce: 'nonce_fail',
      error: 'user_cancelled',
    })}\n\n`);
    await flushMicrotasks();

    expect(store.pushToast).toHaveBeenLastCalledWith('Biometric approval failed: user_cancelled');
    expect(signals[2]?.aborted).toBe(true);

    // 4) Unmount cleans up open SSE stream
    (armSwitch.props.onChange as (next: boolean) => void)(true);
    await flushMicrotasks();
    expect(signals[3]?.aborted).toBe(false);
    while (effectCleanups.length > 0) effectCleanups.pop()?.();
    expect(signals[3]?.aborted).toBe(true);
  });

  it('fails fast without unsigned arm fallback on bridge ok:false, malformed JSON, throw, or missing bridge', () => {
    const scenarios = [
      {
        name: 'untrusted_origin',
        windowVal: {
          OsmatAndroidBridge: {
            requestBiometricApproval: vi.fn(() => JSON.stringify({ ok: false, error: 'untrusted_origin' })),
          },
        },
        expectedToast: 'Biometric approval failed: untrusted_origin',
      },
      {
        name: 'challenge_error',
        windowVal: {
          OsmatAndroidBridge: {
            requestBiometricApproval: vi.fn(() => JSON.stringify({ ok: false, error: 'invalid_challenge' })),
          },
        },
        expectedToast: 'Biometric approval failed: invalid_challenge',
      },
      {
        name: 'malformed_json',
        windowVal: {
          OsmatAndroidBridge: {
            requestBiometricApproval: vi.fn(() => '{not-json'),
          },
        },
        expectedToast: 'Biometric approval failed: invalid_bridge_response',
      },
      {
        name: 'bridge_throw',
        windowVal: {
          OsmatAndroidBridge: {
            requestBiometricApproval: vi.fn(() => {
              throw new Error('keystore_locked');
            }),
          },
        },
        expectedToast: 'Biometric approval failed: keystore_locked',
      },
      {
        name: 'missing_bridge',
        windowVal: {},
        expectedToast: 'Biometric approval is required in the Android app to unlock Shizuku',
      },
    ];

    for (const sc of scenarios) {
      hookStates.length = 0;
      hookRefs.length = 0;
      hookCursor = 0;
      (globalThis as { window?: unknown }).window = sc.windowVal;
      const store = makeAndroidStore({
        hostCapabilities: { platform: 'android', workspaceRoot: '', shizuku: makeShizuku({ armed: false }) },
      });

      const tree = renderPanel(store);
      const armSwitch = findElements(tree, (el) => el.type === SettingsSwitchRow && el.props.title === 'Enable Shizuku for Agent')[0]!;
      (armSwitch.props.onChange as (next: boolean) => void)(true);

      expect(store.invokeShizukuAction, sc.name).not.toHaveBeenCalledWith('arm');
      expect(store.invokeShizukuAction, sc.name).not.toHaveBeenCalled();
      expect(store.pushToast, sc.name).toHaveBeenCalledWith(sc.expectedToast);
      expect(store.refreshAndroidStatus, sc.name).toHaveBeenCalledTimes(1);
    }
  });
});
