/**
 * Behavioral regression tests for propagating legacy gateway capability from
 * snapshots into shared-draft endpoint capability and `SettingsChatPanel`.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsChatPanel } from '../src/components/SettingsChatAndNotifPanels';
import { I18nProvider } from '../src/i18n/messages';
import { parseRemoteSessionsSnapshotData } from '../src/lib/agenthubRemoteClient';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import { resetRemoteConnectionCaches } from '../src/state/useAgentHubEndpoint';
import {
  buildDraftStorageKey,
  createSharedDraftSync,
  getDraftEndpointCapability,
  resetDraftEndpointCapabilities,
  setDraftEndpointCapability,
  subscribeDraftEndpointCapability,
  syncDraftEndpointCapabilityFromSnapshot,
  type SharedDraftStatus,
} from '../src/state/useSharedDraft';
import type { OsmatProductStore } from '../src/types/product';

function installMemoryStorage() {
  const bag = new Map<string, string>();
  const mock = {
    getItem: (k: string) => (bag.has(k) ? bag.get(k)! : null),
    setItem: (k: string, v: string) => { bag.set(k, String(v)); },
    removeItem: (k: string) => { bag.delete(k); },
    clear: () => { bag.clear(); },
    key: (i: number) => Array.from(bag.keys())[i] ?? null,
    get length() { return bag.size; },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: mock, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', {
    value: {
      localStorage: mock,
      sessionStorage: mock,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    },
    configurable: true,
    writable: true,
  });
}

function makeFakeStore(): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'web' },
    settings: { startInstruction: '' },
    skills: [],
    pushToast: vi.fn(),
    updateSettings: vi.fn(async () => true),
  } as unknown as OsmatProductStore;
}

function renderSettingsChat(endpoint: string, locale: 'zh' | 'en' = 'zh', syncDrafts = true): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      locale,
      children: createElement(SettingsChatPanel, {
        store: makeFakeStore(),
        prefs: { ...DEFAULT_UI_PREFS, chat: { ...DEFAULT_UI_PREFS.chat, syncDrafts } },
        updateUiPrefs: vi.fn(),
        draftEndpoint: endpoint,
      }),
    }),
  );
}

describe('legacy gateway snapshot -> shared draft capability propagation', () => {
  beforeEach(() => {
    installMemoryStorage();
    resetDraftEndpointCapabilities();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetDraftEndpointCapabilities();
  });

  it('propagates legacy snapshot (archives === null, composer === undefined) to SettingsChatPanel before any remote composer mounts', async () => {
    vi.useFakeTimers();
    const endpoint = 'https://legacy-gw.example.com';
    const listener = vi.fn();
    const unsub = subscribeDraftEndpointCapability(listener);

    expect(getDraftEndpointCapability(endpoint)).toBe('unknown');
    expect(renderSettingsChat(endpoint, 'zh', true)).not.toContain('data-draft-capability="unsupported"');

    const legacySnap = parseRemoteSessionsSnapshotData({
      cursor: 12,
      runners: [{ id: 'pc-1', online: true }],
      sessions: [{ runner_id: 'pc-1', hub_session_id: 'hub-1', title: 'Legacy session' }],
    });
    expect(legacySnap.archives).toBeNull();
    expect(legacySnap.sessions[0]?.composer).toBeUndefined();

    syncDraftEndpointCapabilityFromSnapshot(endpoint, legacySnap);

    expect(getDraftEndpointCapability(endpoint)).toBe('unsupported');
    expect(listener).toHaveBeenCalledTimes(1);

    const zhHtml = renderSettingsChat(endpoint, 'zh', true);
    expect(zhHtml).toContain('role="status"');
    expect(zhHtml).toContain('data-draft-capability="unsupported"');
    expect(zhHtml).toContain('当前网关不支持草稿同步，草稿仅保存在本机');

    const enHtml = renderSettingsChat(endpoint, 'en', true);
    expect(enHtml).toContain('role="status"');
    expect(enHtml).toContain('data-draft-capability="unsupported"');
    expect(enHtml).toContain('Active gateway does not support shared drafts');

    // Repeated legacy snapshots do not double-notify listeners.
    syncDraftEndpointCapabilityFromSnapshot(endpoint, legacySnap);
    expect(listener).toHaveBeenCalledTimes(1);

    // Later mounting a remote composer sends 0 HTTP requests because capability is already unsupported.
    const requestFn = vi.fn(async () => ({ revision: 1, text: '' }));
    let observedStatus: SharedDraftStatus = 'idle';
    const engine = createSharedDraftSync({
      path: '/sessions/pc-1/hub-1/queue',
      storageKey: buildDraftStorageKey('/sessions/pc-1/hub-1/queue', { endpoint, account: 'u1' }),
      endpoint,
      getText: () => 'local unsent text',
      setText: () => {},
      onConflict: () => {},
      onStatus: (status) => { observedStatus = status; },
      requestFn,
    });
    engine.start();
    await vi.advanceTimersByTimeAsync(0);
    engine.stop();

    expect(requestFn).not.toHaveBeenCalled();
    expect(observedStatus).toBe('unsupported');
    unsub();
  });

  it('infers unsupported for legacy gateways with zero sessions, but ignores partial, error, or hybrid snapshots', () => {
    const partialEndpoint = 'https://partial.example.com';
    const partialSnap = parseRemoteSessionsSnapshotData({
      cursor: 0,
      gateway_pending: true,
      runners: [],
      sessions: [],
    });
    expect(partialSnap.gateway?.state).toBe('pending');
    expect(partialSnap.archives).toBeUndefined();
    syncDraftEndpointCapabilityFromSnapshot(partialEndpoint, partialSnap);
    expect(getDraftEndpointCapability(partialEndpoint)).toBe('unknown');

    const unavailableSnap = parseRemoteSessionsSnapshotData({
      cursor: 0,
      gateway_unavailable: true,
      gateway_status: 503,
      runners: [],
      sessions: [],
    });
    expect(unavailableSnap.gateway?.state).toBe('unavailable');
    syncDraftEndpointCapabilityFromSnapshot(partialEndpoint, unavailableSnap);
    expect(getDraftEndpointCapability(partialEndpoint)).toBe('unknown');

    syncDraftEndpointCapabilityFromSnapshot(partialEndpoint, {
      archives: null,
      error: 'HTTP_503',
      sessions: [],
    });
    expect(getDraftEndpointCapability(partialEndpoint)).toBe('unknown');

    const hybridEndpoint = 'https://hybrid.example.com';
    syncDraftEndpointCapabilityFromSnapshot(hybridEndpoint, {
      archives: null,
      sessions: [{ composer: null }],
    });
    expect(getDraftEndpointCapability(hybridEndpoint)).toBe('unknown');

    const emptyLegacyEndpoint = 'https://empty-legacy.example.com';
    syncDraftEndpointCapabilityFromSnapshot(emptyLegacyEndpoint, {
      archives: null,
      sessions: [],
    });
    expect(getDraftEndpointCapability(emptyLegacyEndpoint)).toBe('unsupported');
    expect(renderSettingsChat(emptyLegacyEndpoint, 'zh', false)).toContain('data-draft-capability="unsupported"');
  });

  it('clears stale inferred unsupported when same origin upgrades to v3 (archives !== null), while preserving explicit 404/405/501 unsupported', async () => {
    vi.useFakeTimers();
    const endpoint = 'https://Upgrading.Example.com/';
    const normalizedForm = 'https://upgrading.example.com';
    const listener = vi.fn();
    const unsub = subscribeDraftEndpointCapability(listener);

    // 1) Legacy snapshot infers unsupported.
    syncDraftEndpointCapabilityFromSnapshot(endpoint, { archives: null, sessions: [{ composer: undefined }] });
    expect(getDraftEndpointCapability(normalizedForm)).toBe('unsupported');
    expect(renderSettingsChat(normalizedForm, 'zh', true)).toContain('data-draft-capability="unsupported"');

    // 2) Same-origin gateway upgrades and returns a v3 snapshot with archives !== null.
    const modernSnap = parseRemoteSessionsSnapshotData({
      cursor: 15,
      archives: { scope: 'acct-1', revision: 0, keys: [] },
      runners: [{ id: 'pc-1', online: true }],
      sessions: [{ runner_id: 'pc-1', hub_session_id: 'hub-1', composer: null }],
    });
    syncDraftEndpointCapabilityFromSnapshot(normalizedForm, modernSnap);
    expect(getDraftEndpointCapability(endpoint)).toBe('unknown');
    expect(renderSettingsChat(endpoint, 'zh', true)).not.toContain('data-draft-capability="unsupported"');
    expect(listener).toHaveBeenCalledTimes(2);

    // 3) Explicit HTTP 404/405/501 from draft endpoint marks unsupported and is NOT cleared by modern snapshots.
    const engine = createSharedDraftSync({
      path: '/sessions/pc-1/hub-1/queue',
      storageKey: buildDraftStorageKey('/sessions/pc-1/hub-1/queue', { endpoint: normalizedForm, account: 'acct-1' }),
      endpoint: normalizedForm,
      getText: () => '',
      setText: () => {},
      onConflict: () => {},
      onStatus: () => {},
      requestFn: async () => { throw Object.assign(new Error('HTTP_501'), { status: 501, code: 'not_implemented' }); },
    });
    engine.start();
    await vi.advanceTimersByTimeAsync(0);
    engine.stop();
    expect(getDraftEndpointCapability(normalizedForm)).toBe('unsupported');

    syncDraftEndpointCapabilityFromSnapshot(normalizedForm, modernSnap);
    expect(getDraftEndpointCapability(normalizedForm)).toBe('unsupported');
    expect(renderSettingsChat(normalizedForm, 'zh', true)).toContain('data-draft-capability="unsupported"');

    // 4) Resetting connection caches clears explicit unsupported as well.
    resetRemoteConnectionCaches();
    expect(getDraftEndpointCapability(normalizedForm)).toBe('unknown');
    expect(renderSettingsChat(normalizedForm, 'zh', true)).not.toContain('data-draft-capability="unsupported"');
    unsub();
  });

  it('keeps endpoint capabilities isolated per normalized origin and never overwrites confirmed supported', () => {
    const legacyOrigin = 'https://old-gw.example.com';
    const modernOrigin = 'https://new-gw.example.com';

    syncDraftEndpointCapabilityFromSnapshot(legacyOrigin, { archives: null, sessions: [] });
    expect(getDraftEndpointCapability(legacyOrigin)).toBe('unsupported');
    expect(getDraftEndpointCapability(modernOrigin)).toBe('unknown');
    expect(renderSettingsChat(modernOrigin, 'zh', true)).not.toContain('data-draft-capability="unsupported"');

    setDraftEndpointCapability(modernOrigin, 'supported');
    syncDraftEndpointCapabilityFromSnapshot(modernOrigin, { archives: null, sessions: [] });
    expect(getDraftEndpointCapability(modernOrigin)).toBe('supported');
  });
});
