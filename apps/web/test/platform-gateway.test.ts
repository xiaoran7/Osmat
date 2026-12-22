/**
 * Unit & Contract Tests for Osmat Cloud Platform Gateway Mode (`platform-gateway.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  PLATFORM_AUTH_EXPIRED_EVENT,
  PlatformAccountError,
  consumeUrlHashToken,
  fetchPlatformAudit,
  fetchPlatformDevices,
  loginPlatformAccount,
  logoutPlatformAccount,
  platformAccountErrorMessage,
  platformFetch,
  publicAssetUrl,
} from '../src/lib/platformGateway';
import { createGuardedStreamFetch } from '../src/lib/remoteStreamGuard';
import { pickDefaultRemoteTarget } from '../src/state/useRemoteComposerPreferences';
import { formatLocalizedConnectionLabel } from '../src/utils/copyLabels';
import { MESSAGES } from '../src/i18n/messages';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';

describe('Osmat platform-gateway helpers', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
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

  it('pauses cookie-mode createGuardedStreamFetch retries after HTTP 403 until wake or abort', async () => {
    vi.useFakeTimers();
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    const dispatchEvent = vi.fn();
    const listeners = new Map<string, Set<() => void>>();
    vi.stubGlobal('window', {
      dispatchEvent,
      addEventListener: (ev: string, fn: () => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        listeners.get(ev)?.delete(fn);
      },
    });

    const baseFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 403 }));
    const guardedFetch = createGuardedStreamFetch(baseFetch);

    // First request hits HTTP 403 without any bearer/token header (cookie-only gateway mode)
    const first = await guardedFetch('/v3/remote/stream');
    expect(first.status).toBe(403);
    expect(baseFetch).toHaveBeenCalledTimes(1);
    expect(dispatchEvent).not.toHaveBeenCalled();

    // Immediate reconnect must stay blocked during the 4200 ms window
    const abortCtrl = new AbortController();
    const secondPromise = guardedFetch('/v3/remote/stream', { signal: abortCtrl.signal });
    await vi.advanceTimersByTimeAsync(4_200);
    expect(baseFetch).toHaveBeenCalledTimes(1);

    // Aborting rejects immediately and keeps blockedAuthSig active for subsequent retries
    abortCtrl.abort(new DOMException('aborted', 'AbortError'));
    await expect(secondPromise).rejects.toThrow();

    const thirdPromise = guardedFetch('/v3/remote/stream');
    await vi.advanceTimersByTimeAsync(4_200);
    expect(baseFetch).toHaveBeenCalledTimes(1);

    // Advancing past the 45 s bounded backoff window allows a single probe
    await vi.advanceTimersByTimeAsync(42_000);
    const third = await thirdPromise;
    expect(third.status).toBe(403);
    expect(baseFetch).toHaveBeenCalledTimes(2);
  });

  it('dispatches PLATFORM_AUTH_EXPIRED_EVENT on HTTP 401 for authenticated endpoints and propagates timeoutSignal', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    const dispatched: string[] = [];
    vi.stubGlobal('window', {
      dispatchEvent: (ev: Event) => {
        dispatched.push(ev.type);
        return true;
      },
    });

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
      new Response(JSON.stringify({ error: 'unauthenticated' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchPlatformAudit('account')).rejects.toBeInstanceOf(PlatformAccountError);
    await expect(fetchPlatformDevices()).rejects.toBeInstanceOf(PlatformAccountError);

    expect(dispatched).toEqual([PLATFORM_AUTH_EXPIRED_EVENT, PLATFORM_AUTH_EXPIRED_EVENT]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.credentials).toBe('same-origin');
      expect(init?.cache).toBe('no-store');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('skips PLATFORM_AUTH_EXPIRED_EVENT on public and logout endpoints while still setting timeoutSignal', async () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    const dispatched: string[] = [];
    vi.stubGlobal('window', {
      dispatchEvent: (ev: Event) => {
        dispatched.push(ev.type);
        return true;
      },
    });

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
      new Response(JSON.stringify({ error: 'invalid_credentials' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const skippedPaths = [
      '/v1/auth/login',
      '/v1/auth/setup',
      '/v1/auth/status',
      '/v1/auth/me',
      '/v1/auth/logout',
      '/v1/auth/password-resets',
      '/v1/auth/password-resets/confirm',
      '/v1/auth/email-verifications/confirm',
    ];

    for (const path of skippedPaths) {
      const res = await platformFetch(path);
      expect(res.status).toBe(401);
    }
    await expect(loginPlatformAccount({ email: 'demo@example.invalid', password: 'wrong-password' })).rejects.toBeInstanceOf(
      PlatformAccountError,
    );
    await expect(logoutPlatformAccount()).resolves.toBeUndefined();

    expect(dispatched).toEqual([]);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.credentials).toBe('same-origin');
      expect(init?.cache).toBe('no-store');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
  });
});
