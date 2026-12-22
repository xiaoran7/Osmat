/**
 * Unit & Contract Tests for Osmat Cloud Platform Gateway Mode (`platform-gateway.test.ts`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  PlatformAccountError,
  consumeUrlHashToken,
  platformAccountErrorMessage,
  publicAssetUrl,
} from '../src/lib/platformGateway';
import {
  OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
  buildRemoteDeepLinkSearch,
  parseRemoteDeepLinkSearch,
  parseServiceWorkerDeepLinkMessage,
  resolveRemoteDeepLinkTarget,
  syncRemoteDeepLinkToWindow,
} from '../src/lib/remoteDeepLink';
import { pickDefaultRemoteTarget } from '../src/state/useRemoteComposerPreferences';
import { formatLocalizedConnectionLabel } from '../src/utils/copyLabels';
import { MESSAGES } from '../src/i18n/messages';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';

describe('Osmat platform-gateway helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves publicAssetUrl to relative ./ in default builds', () => {
    expect(publicAssetUrl('icons/osma-icon-192.png')).toBe('./icons/osma-icon-192.png');
    expect(publicAssetUrl('./wallpapers/osma-desktop.webp')).toBe('./wallpapers/osma-desktop.webp');
    expect(publicAssetUrl('/icons/models/codex-color.svg')).toBe('./icons/models/codex-color.svg');
  });

  it('extracts #token from URL hash and scrubs history cleanly', () => {
    const replaceState = vi.fn();
    const fakeWindow = {
      location: { pathname: '/verify-email', search: '', hash: '#token=abcDEF1234567890_xyz' },
      history: { replaceState },
    };
    vi.stubGlobal('window', fakeWindow);
    try {
      const token = consumeUrlHashToken();
      expect(token).toBe('abcDEF1234567890_xyz');
      expect(replaceState).toHaveBeenCalledWith(null, '', '/verify-email');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('maps gateway account errors to clear zh/en messages', () => {
    expect(platformAccountErrorMessage(new PlatformAccountError(401, 'invalid_credentials'), false)).toContain('邮箱或密码不正确');
    expect(platformAccountErrorMessage(new PlatformAccountError(401, 'invalid_credentials'), true)).toContain('Incorrect email or password');
    expect(platformAccountErrorMessage(new PlatformAccountError(429, 'login_rate_limited'), false)).toContain('尝试次数过多');
    expect(platformAccountErrorMessage(new PlatformAccountError(400, 'invalid_password_reset'), true)).toContain('expired');
    const timeoutErr = new DOMException('timed out', 'TimeoutError');
    expect(platformAccountErrorMessage(timeoutErr, false)).toContain('超时');
  });

  it('auto-selects first online workstation with workspace and launchable agent', () => {
    const offlineRunner: RemoteRunnerInfo = {
      id: 'r_off',
      online: false,
      hostGeneration: 'g1',
      deviceName: 'Offline PC',
      workspaces: ['ws-1'],
      workspaceLabels: { 'ws-1': 'D:/Work/RepoA' },
      remoteFsSupported: true,
      codexTurnSteer: false,
      availableAgents: [{ id: 'codex', label: 'Codex', available: true, launchable: true }],
      candidates: [],
      hasFullDiscovery: true,
    };
    const onlineRunner: RemoteRunnerInfo = {
      id: 'r_on',
      online: true,
      hostGeneration: 'g2',
      deviceName: 'Studio PC',
      workspaces: ['ws-2'],
      workspaceLabels: { 'ws-2': 'D:/Work/Osmat' },
      remoteFsSupported: true,
      codexTurnSteer: true,
      availableAgents: [
        { id: 'claude_code', label: 'Claude Code', available: true, launchable: true },
        { id: 'codex', label: 'Codex', available: true, launchable: true },
      ],
      candidates: [],
      hasFullDiscovery: true,
    };

    const picked = pickDefaultRemoteTarget([offlineRunner, onlineRunner], false);
    expect(picked).not.toBeNull();
    expect(picked?.runnerId).toBe('r_on');
    expect(picked?.workspacePath).toBe('ws-2');
    expect(picked?.label).toBe('Osmat');
    expect(['claude_code', 'codex']).toContain(picked?.agentType);
  });

  it('formats platform-gateway connection label in zh and en', () => {
    expect(
      formatLocalizedConnectionLabel(
        { connectionMode: 'platform-gateway', connectionLabel: '云端网关已连接' },
        'zh',
        MESSAGES.zh,
      ),
    ).toBe('云端网关已连接');
    expect(
      formatLocalizedConnectionLabel(
        { connectionMode: 'platform-gateway', connectionLabel: '云端网关已连接' },
        'en',
        MESSAGES.en,
      ),
    ).toBe('Cloud gateway connected');
  });
});

describe('Web Push postMessage & query deep-link routing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function loadServiceWorker(origin = 'https://gateway.osmat.example') {
    const swPath = resolve(process.cwd(), 'apps/web/public/sw.js');
    const source = readFileSync(swPath, 'utf8');
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const showNotification = vi.fn(async () => undefined);
    const matchAll = vi.fn(async () => [] as Array<Record<string, unknown>>);
    const openWindow = vi.fn(async () => null);
    const selfObj = {
      location: { origin },
      skipWaiting: vi.fn(),
      clients: { claim: vi.fn(), matchAll, openWindow },
      registration: { showNotification },
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
    };
    vm.runInNewContext(source, { self: selfObj, URL, URLSearchParams });
    return { listeners, showNotification, matchAll, openWindow };
  }

  it('parses ?runner=&session= and session-only queries and resolves targets from hydrated sessions', () => {
    expect(parseRemoteDeepLinkSearch('?runner=runner-alpha-1&session=sess-alpha-001&theme=dark')).toEqual({
      runnerId: 'runner-alpha-1',
      sessionId: 'sess-alpha-001',
    });
    expect(parseRemoteDeepLinkSearch('?session=sess-alpha-001')).toEqual({
      runnerId: '',
      sessionId: 'sess-alpha-001',
    });
    expect(parseRemoteDeepLinkSearch('?runner=runner-alpha-1')).toBeNull();

    const hydrated = [
      { runnerId: 'runner-alpha-1', hubSessionId: 'sess-alpha-001' },
      { runnerId: 'runner-beta-2', hubSessionId: 'sess-beta-002' },
    ];
    expect(resolveRemoteDeepLinkTarget({ runnerId: 'runner-alpha-1', sessionId: 'sess-alpha-001' }, hydrated)).toEqual({
      runnerId: 'runner-alpha-1',
      hubSessionId: 'sess-alpha-001',
    });
    expect(resolveRemoteDeepLinkTarget({ runnerId: '', sessionId: 'sess-beta-002' }, hydrated)).toEqual({
      runnerId: 'runner-beta-2',
      hubSessionId: 'sess-beta-002',
    });
    // Stale / cross-workspace target resolves to null
    expect(resolveRemoteDeepLinkTarget({ runnerId: 'runner-missing', sessionId: 'sess-missing' }, hydrated)).toBeNull();
  });

  it('syncs active target to URL via replaceState while preserving unrelated params and clears on welcome', () => {
    expect(
      buildRemoteDeepLinkSearch('?theme=dark', { runnerId: 'runner-alpha-1', hubSessionId: 'sess-alpha-001' }),
    ).toBe('?theme=dark&runner=runner-alpha-1&session=sess-alpha-001');
    expect(buildRemoteDeepLinkSearch('?theme=dark&runner=runner-alpha-1&session=sess-alpha-001', null)).toBe('?theme=dark');
    expect(buildRemoteDeepLinkSearch('?runner=runner-alpha-1&session=sess-alpha-001', null)).toBe('');

    const replaceState = vi.fn();
    const fakeWin = {
      location: { pathname: '/', search: '?theme=light', hash: '' },
      history: { state: { k: 1 }, replaceState },
    } as unknown as Pick<Window, 'location' | 'history'>;

    syncRemoteDeepLinkToWindow({ runnerId: 'runner-alpha-1', hubSessionId: 'sess-alpha-001' }, fakeWin);
    expect(replaceState).toHaveBeenCalledWith({ k: 1 }, '', '/?theme=light&runner=runner-alpha-1&session=sess-alpha-001');

    fakeWin.location.search = '?theme=light&runner=runner-alpha-1&session=sess-alpha-001';
    syncRemoteDeepLinkToWindow(null, fakeWin);
    expect(replaceState).toHaveBeenLastCalledWith({ k: 1 }, '', '/?theme=light');
  });

  it('parses same-origin service worker messages and rejects cross-origin urls', () => {
    const origin = 'https://gateway.osmat.example';
    expect(
      parseServiceWorkerDeepLinkMessage(
        {
          type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
          url: '/?runner=runner-alpha-1&session=sess-alpha-001',
          runnerId: 'runner-alpha-1',
          sessionId: 'sess-alpha-001',
        },
        origin,
      ),
    ).toEqual({ runnerId: 'runner-alpha-1', sessionId: 'sess-alpha-001' });

    expect(
      parseServiceWorkerDeepLinkMessage(
        { type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE, url: 'https://evil.example/?runner=r1&session=s1' },
        origin,
      ),
    ).toBeNull();
  });

  it('sw.js registers no fetch handler, synthesizes deep-link metadata, posts to warm tabs, and blocks cross-origin redirects', async () => {
    const sw = loadServiceWorker('https://gateway.osmat.example');
    expect(sw.listeners.has('fetch')).toBe(false);

    // 1. Push with runner_id + session_id and missing url synthesizes /?runner=...&session=...
    const pushHandler = sw.listeners.get('push')?.[0];
    expect(pushHandler).toBeDefined();
    let pendingPromise: Promise<unknown> | undefined;
    pushHandler!({
      data: {
        json: () => ({
          title: 'Approval required',
          body: 'Approve tool call',
          runner_id: 'runner-alpha-1',
          session_id: 'sess-alpha-001',
          url: '/',
        }),
      },
      waitUntil: (p: Promise<unknown>) => {
        pendingPromise = p;
      },
    });
    await pendingPromise;
    expect(sw.showNotification).toHaveBeenCalledWith(
      'Approval required',
      expect.objectContaining({
        data: {
          url: '/?runner=runner-alpha-1&session=sess-alpha-001',
          runnerId: 'runner-alpha-1',
          sessionId: 'sess-alpha-001',
        },
      }),
    );

    // 2. Warm click posts structured message to same-origin window client and focuses it
    const clickHandler = sw.listeners.get('notificationclick')?.[0];
    expect(clickHandler).toBeDefined();
    const postMessage = vi.fn();
    const focus = vi.fn(async () => undefined);
    sw.matchAll.mockResolvedValueOnce([
      { url: 'https://other.example/', postMessage: vi.fn(), focus: vi.fn() },
      { url: 'https://gateway.osmat.example/?theme=dark', visibilityState: 'visible', postMessage, focus },
    ]);
    const close = vi.fn();
    clickHandler!({
      notification: {
        close,
        data: {
          url: '/?runner=runner-alpha-1&session=sess-alpha-001',
          runnerId: 'runner-alpha-1',
          sessionId: 'sess-alpha-001',
        },
      },
      waitUntil: (p: Promise<unknown>) => {
        pendingPromise = p;
      },
    });
    await pendingPromise;
    expect(close).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({
      type: OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
      url: '/?runner=runner-alpha-1&session=sess-alpha-001',
      runnerId: 'runner-alpha-1',
      sessionId: 'sess-alpha-001',
    });
    expect(focus).toHaveBeenCalledTimes(1);
    expect(sw.openWindow).not.toHaveBeenCalled();

    // 3. Cold click with cross-origin url falls back to '/'
    sw.matchAll.mockResolvedValueOnce([]);
    clickHandler!({
      notification: {
        close: vi.fn(),
        data: { url: 'https://evil.example/redirect' },
      },
      waitUntil: (p: Promise<unknown>) => {
        pendingPromise = p;
      },
    });
    await pendingPromise;
    expect(sw.openWindow).toHaveBeenCalledWith('/');
  });
});
