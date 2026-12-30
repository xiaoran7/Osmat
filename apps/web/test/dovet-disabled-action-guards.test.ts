/**
 * Regression tests for Dovet store disabled & blocked-mode action guards
 * (`dovet-disabled-action-guards.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects = [];
  try {
    return fn();
  } finally {
    activeHarness = null;
  }
}

function flushEffects(h: HookHarness): void {
  const pending = h.pendingEffects.splice(0);
  for (const eff of pending) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects = [];
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

const clientMocks = vi.hoisted(() => ({
  fetchDovetPluginConfig: vi.fn(),
  updateDovetPluginConfig: vi.fn(),
  probeDovetPlugin: vi.fn(),
  fetchDovetChannels: vi.fn(),
  fetchDovetMessages: vi.fn(),
  sendDovetTextRemote: vi.fn(),
  deliverWorkspaceFileRemote: vi.fn(),
  uploadDovetFileRemote: vi.fn(),
  pullDovetFileToWorkspaceRemote: vi.fn(),
  upsertDovetChannelRemote: vi.fn(),
  removeDovetChannelRemote: vi.fn(),
  revokeDovetMessageRemote: vi.fn(),
  subscribeDovetLiveStream: vi.fn(),
}));

vi.mock('../src/lib/dovetPluginClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/dovetPluginClient')>();
  return {
    ...actual,
    fetchDovetPluginConfig: clientMocks.fetchDovetPluginConfig,
    updateDovetPluginConfig: clientMocks.updateDovetPluginConfig,
    probeDovetPlugin: clientMocks.probeDovetPlugin,
    fetchDovetChannels: clientMocks.fetchDovetChannels,
    fetchDovetMessages: clientMocks.fetchDovetMessages,
    sendDovetTextRemote: clientMocks.sendDovetTextRemote,
    deliverWorkspaceFileRemote: clientMocks.deliverWorkspaceFileRemote,
    uploadDovetFileRemote: clientMocks.uploadDovetFileRemote,
    pullDovetFileToWorkspaceRemote: clientMocks.pullDovetFileToWorkspaceRemote,
    upsertDovetChannelRemote: clientMocks.upsertDovetChannelRemote,
    removeDovetChannelRemote: clientMocks.removeDovetChannelRemote,
    revokeDovetMessageRemote: clientMocks.revokeDovetMessageRemote,
    subscribeDovetLiveStream: clientMocks.subscribeDovetLiveStream,
  };
});

import type { PublicDovetPluginConfig } from '@osmat/protocol';
import { DEFAULT_DOVET_PUBLIC_CONFIG } from '../src/lib/dovetPluginClient';
import {
  canProbeDovet,
  canRunDovetAction,
  createBlockedDovetProbeResult,
  createEmptyFailedUploadBatchResult,
} from '../src/state/dovetPluginLifecycle';
import { useDovetPluginStore, type DovetPluginStore } from '../src/state/useDovetPluginStore';

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

const ENABLED_CONFIG: PublicDovetPluginConfig = {
  ...DEFAULT_DOVET_PUBLIC_CONFIG,
  enabled: true,
  serverUrl: 'https://relay.example.com',
  effectiveServerUrl: 'https://relay.example.com',
  configSource: 'saved',
};

function clearActionClientMocks(): void {
  clientMocks.probeDovetPlugin.mockClear();
  clientMocks.fetchDovetMessages.mockClear();
  clientMocks.sendDovetTextRemote.mockClear();
  clientMocks.deliverWorkspaceFileRemote.mockClear();
  clientMocks.uploadDovetFileRemote.mockClear();
  clientMocks.pullDovetFileToWorkspaceRemote.mockClear();
  clientMocks.upsertDovetChannelRemote.mockClear();
  clientMocks.removeDovetChannelRemote.mockClear();
  clientMocks.revokeDovetMessageRemote.mockClear();
}

function expectZeroActionRequests(): void {
  expect(clientMocks.probeDovetPlugin).not.toHaveBeenCalled();
  expect(clientMocks.fetchDovetMessages).not.toHaveBeenCalled();
  expect(clientMocks.sendDovetTextRemote).not.toHaveBeenCalled();
  expect(clientMocks.deliverWorkspaceFileRemote).not.toHaveBeenCalled();
  expect(clientMocks.uploadDovetFileRemote).not.toHaveBeenCalled();
  expect(clientMocks.pullDovetFileToWorkspaceRemote).not.toHaveBeenCalled();
  expect(clientMocks.upsertDovetChannelRemote).not.toHaveBeenCalled();
  expect(clientMocks.removeDovetChannelRemote).not.toHaveBeenCalled();
  expect(clientMocks.revokeDovetMessageRemote).not.toHaveBeenCalled();
}

async function invokeAllNineActions(
  store: DovetPluginStore,
  probeDraft?: { serverUrl?: string },
) {
  const sampleFile = new File(['hello'], 'note.txt', { type: 'text/plain' });
  const older = await store.loadOlderMessages('osmat');
  const probe = await store.probeConnection(probeDraft);
  const sent = await store.sendText('hello', { room: 'osmat' });
  const delivered = await store.deliverFile('README.md', { room: 'osmat', workspacePath: '/tmp/ws' });
  const uploaded = await store.uploadFiles([sampleFile], { room: 'osmat' });
  const pulled = await store.pullMessageToWorkspace({ messageId: 101, room: 'osmat', workspacePath: '/tmp/ws' });
  const created = await store.createChannel('dev', { title: 'Dev' });
  const deleted = await store.deleteChannel('dev');
  const revoked = await store.revokeMessage(101, 'osmat');
  return { older, probe, sent, delivered, uploaded, pulled, created, deleted, revoked };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('dovetPluginLifecycle action guard helpers', () => {
  it('evaluates canRunDovetAction and canProbeDovet accurately', () => {
    expect(canRunDovetAction(true, 'local-hub')).toBe(true);
    expect(canRunDovetAction(false, 'local-hub')).toBe(false);
    expect(canRunDovetAction(true, 'platform-gateway')).toBe(false);
    expect(canRunDovetAction(true, 'browser-local')).toBe(false);

    expect(canProbeDovet(true, 'local-hub')).toBe(true);
    expect(canProbeDovet(false, 'local-hub')).toBe(false);
    expect(canProbeDovet(false, 'local-hub', { serverUrl: '   ' })).toBe(false);
    expect(canProbeDovet(false, 'local-hub', { serverUrl: 'https://relay.example.com' })).toBe(true);
    expect(canProbeDovet(true, 'platform-gateway', { serverUrl: 'https://relay.example.com' })).toBe(false);
    expect(canProbeDovet(true, 'browser-local', { serverUrl: 'https://relay.example.com' })).toBe(false);

    expect(createBlockedDovetProbeResult('platform-gateway', { serverUrl: ' https://relay.example.com ' })).toMatchObject({
      ok: false,
      serverUrl: 'https://relay.example.com',
      latencyMs: 0,
      error: 'DOVET_MODE_BLOCKED',
    });
    expect(createBlockedDovetProbeResult('local-hub')).toMatchObject({
      ok: false,
      serverUrl: '',
      latencyMs: 0,
      error: 'DOVET_DISABLED',
    });
    expect(createEmptyFailedUploadBatchResult()).toEqual({
      ok: false,
      deliveredCount: 0,
      failedCount: 0,
      totalCount: 0,
      succeeded: [],
      failed: [],
    });
  });
});

describe('useDovetPluginStore action guards', () => {
  it('blocks all nine actions with zero HTTP requests when config.enabled is false in an allowed mode', async () => {
    clientMocks.fetchDovetPluginConfig.mockResolvedValue({ ...DEFAULT_DOVET_PUBLIC_CONFIG, enabled: false });
    clientMocks.subscribeDovetLiveStream.mockReturnValue(() => {});
    const onToast = vi.fn();
    const h = createHookHarness();

    let store = renderWithHarness(h, () =>
      useDovetPluginStore({ connectionMode: 'local-hub', isDovetStageActive: true, onToast }),
    );
    flushEffects(h);
    await flushMicrotasks();
    store = renderWithHarness(h, () =>
      useDovetPluginStore({ connectionMode: 'local-hub', isDovetStageActive: true, onToast }),
    );
    clearActionClientMocks();

    const results = await invokeAllNineActions(store);
    const whitespaceProbe = await store.probeConnection({ serverUrl: '   ' });

    expect(results.older).toBeUndefined();
    expect(results.probe.ok).toBe(false);
    expect(results.probe.error).toBe('DOVET_DISABLED');
    expect(whitespaceProbe.ok).toBe(false);
    expect(whitespaceProbe.error).toBe('DOVET_DISABLED');
    expect(results.sent).toBe(false);
    expect(results.delivered).toBe(false);
    expect(results.uploaded).toEqual(createEmptyFailedUploadBatchResult());
    expect(results.pulled).toBeNull();
    expect(results.created).toBe(false);
    expect(results.deleted).toBe(false);
    expect(results.revoked).toBe(false);
    expectZeroActionRequests();
    expect(onToast).not.toHaveBeenCalled();

    store = renderWithHarness(h, () =>
      useDovetPluginStore({ connectionMode: 'local-hub', isDovetStageActive: true, onToast }),
    );
    expect(store.sending).toBe(false);
    expect(store.sendingText).toBe(false);
    expect(store.uploadingFiles).toBe(false);
    expect(store.loadingOlderRooms?.size ?? 0).toBe(0);

    unmountHarness(h);
  });

  it('still allows probeConnection when disabled if a non-empty draft serverUrl is provided in an allowed mode', async () => {
    clientMocks.fetchDovetPluginConfig.mockResolvedValue({ ...DEFAULT_DOVET_PUBLIC_CONFIG, enabled: false });
    clientMocks.probeDovetPlugin.mockResolvedValue({
      ok: true,
      serverUrl: 'https://draft.example.com',
      latencyMs: 18,
      protocolVersion: 2,
    });
    const h = createHookHarness();
    const onToast = vi.fn();

    let store = renderWithHarness(h, () =>
      useDovetPluginStore({ connectionMode: 'local-hub', isDovetStageActive: false, onToast }),
    );
    flushEffects(h);
    await flushMicrotasks();
    store = renderWithHarness(h, () =>
      useDovetPluginStore({ connectionMode: 'local-hub', isDovetStageActive: false, onToast }),
    );

    const draft = { serverUrl: 'https://draft.example.com', autoDiscoverLocalConfig: false };
    const controller = new AbortController();
    const result = await store.probeConnection(draft, { signal: controller.signal });

    expect(result.ok).toBe(true);
    expect(result.serverUrl).toBe('https://draft.example.com');
    expect(clientMocks.probeDovetPlugin).toHaveBeenCalledTimes(1);
    expect(clientMocks.probeDovetPlugin).toHaveBeenCalledWith(draft, { signal: controller.signal });

    unmountHarness(h);
  });

  it.each(['platform-gateway', 'browser-local'] as const)(
    'blocks all nine actions including draft probeConnection in %s mode with zero HTTP requests',
    async (blockedMode) => {
      const onToast = vi.fn();
      const h = createHookHarness();

      let store = renderWithHarness(h, () =>
        useDovetPluginStore({ connectionMode: blockedMode, isDovetStageActive: true, onToast }),
      );
      flushEffects(h);
      await flushMicrotasks();
      store = renderWithHarness(h, () =>
        useDovetPluginStore({ connectionMode: blockedMode, isDovetStageActive: true, onToast }),
      );

      expect(clientMocks.fetchDovetPluginConfig).not.toHaveBeenCalled();

      const results = await invokeAllNineActions(store, { serverUrl: 'https://draft.example.com' });

      expect(results.older).toBeUndefined();
      expect(results.probe.ok).toBe(false);
      expect(results.probe.error).toBe('DOVET_MODE_BLOCKED');
      expect(results.sent).toBe(false);
      expect(results.delivered).toBe(false);
      expect(results.uploaded).toEqual(createEmptyFailedUploadBatchResult());
      expect(results.pulled).toBeNull();
      expect(results.created).toBe(false);
      expect(results.deleted).toBe(false);
      expect(results.revoked).toBe(false);
      expectZeroActionRequests();
      expect(onToast).not.toHaveBeenCalled();

      unmountHarness(h);
    },
  );

  it('blocks stale action closures after switching from an enabled allowed mode to a blocked mode', async () => {
    clientMocks.fetchDovetPluginConfig.mockResolvedValue(ENABLED_CONFIG);
    clientMocks.fetchDovetChannels.mockResolvedValue({ ok: true, status: 200, data: { ok: true, channels: [] } });
    clientMocks.fetchDovetMessages.mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        ok: true,
        items: [{ id: 42, room: 'osmat', sender: 'peer', kind: 'text', text: 'hi', createdAt: '2026-01-01T00:00:00Z' }],
        hasMore: true,
      },
    });
    clientMocks.subscribeDovetLiveStream.mockReturnValue(() => {});

    const onToast = vi.fn();
    const h = createHookHarness();

    let store = renderWithHarness(h, () =>
      useDovetPluginStore({ connectionMode: 'local-hub', isDovetStageActive: true, onToast }),
    );
    flushEffects(h);
    await flushMicrotasks();
    store = renderWithHarness(h, () =>
      useDovetPluginStore({ connectionMode: 'local-hub', isDovetStageActive: true, onToast }),
    );
    flushEffects(h);
    await flushMicrotasks();
    const staleEnabledStore = renderWithHarness(h, () =>
      useDovetPluginStore({ connectionMode: 'local-hub', isDovetStageActive: true, onToast }),
    );

    // Switch connectionMode to platform-gateway so connectionModeRef.current updates immediately.
    renderWithHarness(h, () =>
      useDovetPluginStore({ connectionMode: 'platform-gateway', isDovetStageActive: true, onToast }),
    );
    clearActionClientMocks();

    const results = await invokeAllNineActions(staleEnabledStore, { serverUrl: 'https://draft.example.com' });

    expect(results.older).toBeUndefined();
    expect(results.probe.ok).toBe(false);
    expect(results.probe.error).toBe('DOVET_MODE_BLOCKED');
    expect(results.sent).toBe(false);
    expect(results.delivered).toBe(false);
    expect(results.uploaded).toEqual(createEmptyFailedUploadBatchResult());
    expect(results.pulled).toBeNull();
    expect(results.created).toBe(false);
    expect(results.deleted).toBe(false);
    expect(results.revoked).toBe(false);
    expectZeroActionRequests();

    unmountHarness(h);
  });

  it('preserves enabled workflow calls in an allowed mode', async () => {
    clientMocks.fetchDovetPluginConfig.mockResolvedValue(ENABLED_CONFIG);
    clientMocks.fetchDovetChannels.mockResolvedValue({ ok: true, status: 200, data: { ok: true, channels: [] } });
    clientMocks.fetchDovetMessages.mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        ok: true,
        items: [{ id: 50, room: 'osmat', sender: 'peer', kind: 'text', text: 'hi', createdAt: '2026-01-01T00:00:00Z' }],
        hasMore: true,
      },
    });
    clientMocks.subscribeDovetLiveStream.mockReturnValue(() => {});
    clientMocks.probeDovetPlugin.mockResolvedValue({ ok: true, serverUrl: ENABLED_CONFIG.serverUrl, latencyMs: 9 });
    clientMocks.sendDovetTextRemote.mockResolvedValue({ ok: true, status: 200, data: { ok: true } });
    clientMocks.deliverWorkspaceFileRemote.mockResolvedValue({ ok: true, status: 200, data: { ok: true } });
    clientMocks.uploadDovetFileRemote.mockResolvedValue({ ok: true, status: 200, data: { ok: true } });
    clientMocks.pullDovetFileToWorkspaceRemote.mockResolvedValue({
      ok: true,
      status: 200,
      data: { ok: true, savedPath: '/tmp/ws/file.txt', relativePath: 'file.txt', bytes: 5 },
    });
    clientMocks.upsertDovetChannelRemote.mockResolvedValue({
      ok: true,
      status: 200,
      data: { ok: true, channel: { room: 'dev', title: 'Dev', kind: 'custom', subtitle: '', accent: 'blue' } },
    });
    clientMocks.removeDovetChannelRemote.mockResolvedValue({
      ok: true,
      status: 200,
      data: { ok: true, room: 'dev', existed: true },
    });
    clientMocks.revokeDovetMessageRemote.mockResolvedValue({ ok: true, status: 200, data: { ok: true } });

    const onToast = vi.fn();
    const h = createHookHarness();

    renderWithHarness(h, () =>
      useDovetPluginStore({ connectionMode: 'local-hub', isDovetStageActive: true, onToast }),
    );
    flushEffects(h);
    await flushMicrotasks();
    renderWithHarness(h, () =>
      useDovetPluginStore({ connectionMode: 'local-hub', isDovetStageActive: true, onToast }),
    );
    flushEffects(h);
    await flushMicrotasks();
    const store = renderWithHarness(h, () =>
      useDovetPluginStore({ connectionMode: 'local-hub', isDovetStageActive: true, onToast }),
    );
    clearActionClientMocks();

    const results = await invokeAllNineActions(store);

    expect(results.probe.ok).toBe(true);
    expect(results.sent).toBe(true);
    expect(results.delivered).toBe(true);
    expect(results.uploaded.ok).toBe(true);
    expect(results.uploaded.deliveredCount).toBe(1);
    expect(results.pulled?.relativePath).toBe('file.txt');
    expect(results.created).toBe(true);
    expect(results.deleted).toBe(true);
    expect(results.revoked).toBe(true);

    expect(clientMocks.fetchDovetMessages).toHaveBeenCalled();
    expect(clientMocks.probeDovetPlugin).toHaveBeenCalledTimes(1);
    expect(clientMocks.sendDovetTextRemote).toHaveBeenCalledTimes(1);
    expect(clientMocks.deliverWorkspaceFileRemote).toHaveBeenCalledTimes(1);
    expect(clientMocks.uploadDovetFileRemote).toHaveBeenCalledTimes(1);
    expect(clientMocks.pullDovetFileToWorkspaceRemote).toHaveBeenCalledTimes(1);
    expect(clientMocks.upsertDovetChannelRemote).toHaveBeenCalledTimes(1);
    expect(clientMocks.removeDovetChannelRemote).toHaveBeenCalledTimes(1);
    expect(clientMocks.revokeDovetMessageRemote).toHaveBeenCalledTimes(1);

    unmountHarness(h);
  });
});
