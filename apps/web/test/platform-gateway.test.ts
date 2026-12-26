/**
 * Unit & Contract Tests for Osmat Cloud Platform Gateway Mode (`platform-gateway.test.ts`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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
  shouldLoadRemoteWebFonts,
} from '../src/lib/platformGateway';
import { BrandLogo } from '../src/components/BrandLogo';
import { getAgentBrandMeta } from '../src/lib/agenthubSessionTree';
import { scheduleIdlePreloads } from '../src/utils/viewPreloader';
import { clearPlatformTenantCaches, isRemoteComposerStorageKey, isTenantScopedDynamicKey } from '../src/lib/platformCacheReset';
import {
  OSMAT_OPEN_REMOTE_SESSION_MESSAGE,
  buildRemoteDeepLinkSearch,
  parseRemoteDeepLinkSearch,
  parseServiceWorkerDeepLinkMessage,
  resolveRemoteDeepLinkTarget,
  syncRemoteDeepLinkToWindow,
} from '../src/lib/remoteDeepLink';
import { submitRemoteWorkspaceLaunch } from '../src/lib/composerSubmitPreflight';
import { canReadLocalRunner } from '../src/state/agentHubSnapshot';
import { changedEndpoint, computeAgentHubAccountIdentity } from '../src/state/useAgentHubEndpoint';
import {
  pickDefaultRemoteTarget,
  reconcileRemoteTarget,
  resolveRemoteLaunchTarget,
} from '../src/state/useRemoteComposerPreferences';
import {
  ComposerRemoteAgentPopover,
  ComposerRemoteTargetPicker,
  type RemoteLaunchTarget,
} from '../src/components/ComposerRemoteTargetPicker';
import { OsmatWelcome } from '../src/components/OsmatWelcome';
import { PlatformInlineErrorBanner } from '../src/components/PlatformAccountPanel';
import { PlatformSystemAuditPanel, evaluateBindingExpiry } from '../src/components/PlatformDevicesAndAuditPanels';
import { flushPendingScrollPersistence, saveScrollPosition } from '../src/utils/experienceContinuity';
import { formatLocalizedConnectionLabel } from '../src/utils/copyLabels';
import { I18nProvider, MESSAGES } from '../src/i18n/messages';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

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

  it('scopes gateway endpoint account identity to user_id and workspace_owner_id while using fingerprint in non-gateway mode', () => {
    const baseSettings = {
      agentHubBaseUrl: 'https://osmat.example.invalid',
      hasAgentHubAuth: true,
      agentHubTokenMasked: 'agen••••9999',
      agentHubAuthFingerprint: '0123456789abcdef',
    };
    const alpha = computeAgentHubAccountIdentity(baseSettings, {
      enabled: true,
      userId: 'user-1',
      workspaceOwnerId: 'ws-alpha',
    });
    const beta = computeAgentHubAccountIdentity(baseSettings, {
      enabled: true,
      userId: 'user-1',
      workspaceOwnerId: 'ws-beta',
    });
    const otherUser = computeAgentHubAccountIdentity(baseSettings, {
      enabled: true,
      userId: 'user-2',
      workspaceOwnerId: 'ws-alpha',
    });
    const nonGatewayA = computeAgentHubAccountIdentity(baseSettings, {
      enabled: false,
      userId: 'user-1',
      workspaceOwnerId: 'ws-alpha',
    });
    const nonGatewayB = computeAgentHubAccountIdentity(baseSettings, {
      enabled: false,
      userId: 'user-2',
      workspaceOwnerId: 'ws-beta',
    });
    const nonGatewayRotated = computeAgentHubAccountIdentity(
      { ...baseSettings, agentHubAuthFingerprint: 'fedcba9876543210' },
      { enabled: false },
    );

    expect(alpha).toBeDefined();
    expect(beta).toBeDefined();
    expect(alpha).not.toBe(beta);
    expect(alpha).not.toBe(otherUser);
    expect(changedEndpoint({ hub: 'h1', account: alpha }, { hub: 'h1', account: beta })).toBe(true);
    expect(changedEndpoint({ hub: 'h1', account: alpha }, { hub: 'h1', account: otherUser })).toBe(true);
    expect(changedEndpoint({ hub: 'h1', account: alpha }, { hub: 'h1', account: alpha })).toBe(false);
    expect(nonGatewayA).toBe(nonGatewayB);
    expect(nonGatewayA).not.toBe(nonGatewayRotated);
  });

  it('clears tenant browser caches (including draft-sync and archived remote sessions) while preserving UI preferences', () => {
    const createMemoryStorage = (): Storage => {
      const store = new Map<string, string>();
      return {
        get length() { return store.size; },
        clear() { store.clear(); },
        getItem(k: string) { return store.has(k) ? store.get(k)! : null; },
        key(i: number) { return Array.from(store.keys())[i] ?? null; },
        removeItem(k: string) { store.delete(k); },
        setItem(k: string, v: string) { store.set(k, String(v)); },
      };
    };

    const localStorage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    vi.stubGlobal('window', { localStorage, sessionStorage });
    try {
      // Seed tenant caches
      localStorage.setItem('osmat.v25.agenthub-snapshot-cache', '{"runners":[{"id":"runner-alpha-1"}]}');
      localStorage.setItem('osmat.v25.stage-state', '{"stage":"local","lastRemoteTarget":{"runnerId":"runner-alpha-1","hubSessionId":"sess-alpha-001"}}');
      localStorage.setItem('osmat.v25.session-drafts', '{"remote:runner-alpha-1:sess-alpha-001":"secret"}');
      localStorage.setItem('osmat.v26.remote-launch-agent', '{"runner-alpha-1":"codex"}');
      localStorage.setItem('osmat.composer.["target"]', '{"runnerId":"runner-alpha-1"}');
      localStorage.setItem('osmat.composer.["pending"]', '{"k":{"effort":"high"}}');
      localStorage.setItem('osmat.composer.["session","runner-alpha-1","sess-alpha-001"]', '{"model":"gpt-5"}');
      localStorage.setItem('osmat.composer.["remote","runner-alpha-1","codex"]', '{"model":"gpt-5"}');
      localStorage.setItem('osmat.composer.["permission","runner-alpha-1","codex","ws-a"]', 'workspace-write');
      localStorage.setItem('osmat.draft-sync:/runners/runner-alpha-1/sessions/sess-alpha-001/queue', '{"revision":3,"dirty":true}');
      localStorage.setItem('osmat.archivedRemoteSessions.v1', '["runner-alpha-1::sess-alpha-001"]');
      localStorage.setItem('osmat.archivedRemoteSessions.v1.scope', '"ws-alpha"');
      localStorage.setItem('osmat.archivedRemoteSessions.v1.ws-alpha', '["runner-alpha-1::sess-alpha-001"]');
      localStorage.setItem('osmat.archivedRemoteSessions.v1.ws-alpha.pending', '{"k":{"archived":true,"seq":1}}');
      saveScrollPosition('remote:runner-alpha-1:sess-alpha-001', 420);
      flushPendingScrollPersistence();

      // Seed non-tenant UI preferences (actual key `osmat.v24.ui-prefs` + shell locale key `osmat.v26.ui-prefs`)
      localStorage.setItem('osmat.v24.ui-prefs', '{"locale":"zh","showReasoning":true}');
      localStorage.setItem('osmat.v26.ui-prefs', '{"locale":"zh"}');
      localStorage.setItem('osmat-theme', 'dark');
      localStorage.setItem('osmat-sidebar-width', '300');
      localStorage.setItem('osmat-right-sidebar-width', '340');
      localStorage.setItem('osmat-sidebar-collapsed', 'false');
      localStorage.setItem('osmat-right-sidebar-open', 'true');
      localStorage.setItem('osmat.composer.["workspace"]', '/local/repo');

      expect(isRemoteComposerStorageKey('osmat.composer.["target"]')).toBe(true);
      expect(isRemoteComposerStorageKey('osmat.composer.["workspace"]')).toBe(false);
      expect(isTenantScopedDynamicKey('osmat.draft-sync:/runners/r1/sessions/s1/queue')).toBe(true);
      expect(isTenantScopedDynamicKey('osmat.archivedRemoteSessions.v1.ws-alpha')).toBe(true);
      expect(isTenantScopedDynamicKey('osmat.v24.ui-prefs')).toBe(false);

      clearPlatformTenantCaches();

      expect(localStorage.getItem('osmat.v25.agenthub-snapshot-cache')).toBeNull();
      expect(localStorage.getItem('osmat.v25.stage-state')).toBeNull();
      expect(localStorage.getItem('osmat.v25.session-drafts')).toBeNull();
      expect(localStorage.getItem('osmat.v26.remote-launch-agent')).toBeNull();
      expect(localStorage.getItem('osmat.composer.["target"]')).toBeNull();
      expect(localStorage.getItem('osmat.composer.["pending"]')).toBeNull();
      expect(localStorage.getItem('osmat.composer.["session","runner-alpha-1","sess-alpha-001"]')).toBeNull();
      expect(localStorage.getItem('osmat.composer.["remote","runner-alpha-1","codex"]')).toBeNull();
      expect(localStorage.getItem('osmat.composer.["permission","runner-alpha-1","codex","ws-a"]')).toBeNull();
      expect(localStorage.getItem('osmat.draft-sync:/runners/runner-alpha-1/sessions/sess-alpha-001/queue')).toBeNull();
      expect(localStorage.getItem('osmat.archivedRemoteSessions.v1')).toBeNull();
      expect(localStorage.getItem('osmat.archivedRemoteSessions.v1.scope')).toBeNull();
      expect(localStorage.getItem('osmat.archivedRemoteSessions.v1.ws-alpha')).toBeNull();
      expect(localStorage.getItem('osmat.archivedRemoteSessions.v1.ws-alpha.pending')).toBeNull();
      expect(sessionStorage.getItem('osmat.v25.scroll-positions')).toBeNull();

      // Flushing after reset must not re-persist cleared scroll positions
      flushPendingScrollPersistence();
      expect(sessionStorage.getItem('osmat.v25.scroll-positions')).toBe('{}');

      // UI preferences and non-remote keys preserved
      expect(localStorage.getItem('osmat.v24.ui-prefs')).toBe('{"locale":"zh","showReasoning":true}');
      expect(localStorage.getItem('osmat.v26.ui-prefs')).toBe('{"locale":"zh"}');
      expect(localStorage.getItem('osmat-theme')).toBe('dark');
      expect(localStorage.getItem('osmat-sidebar-width')).toBe('300');
      expect(localStorage.getItem('osmat-right-sidebar-width')).toBe('340');
      expect(localStorage.getItem('osmat-sidebar-collapsed')).toBe('false');
      expect(localStorage.getItem('osmat-right-sidebar-open')).toBe('true');
      expect(localStorage.getItem('osmat.composer.["workspace"]')).toBe('/local/repo');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('invalidates stale remote launch target only on authoritative snapshots, preserving target on cold/partial snapshots', () => {
    const betaRunner: RemoteRunnerInfo = {
      id: 'runner-beta-1',
      online: true,
      hostGeneration: 'gen-beta',
      deviceName: 'Beta Build Box',
      workspaces: ['ws-beta-dir'],
      workspaceLabels: { 'ws-beta-dir': '/work/beta' },
      remoteFsSupported: true,
      codexTurnSteer: true,
      availableAgents: [{ id: 'codex', label: 'Codex', available: true, launchable: true }],
      candidates: [],
      hasFullDiscovery: true,
    };
    const staleAlphaTarget = {
      runnerId: 'runner-alpha-1',
      runnerName: 'Alpha PC',
      workspacePath: 'ws-alpha-dir',
      displayPath: '/work/alpha',
      label: 'alpha',
      agentType: 'codex',
    };

    // Cold cache or partial/pending snapshot must preserve remembered target
    const preserved = resolveRemoteLaunchTarget(staleAlphaTarget, [betaRunner], false, true, false);
    expect(preserved).toEqual(staleAlphaTarget);

    // Authoritative full snapshot invalidates stale runner and reselects active workspace runner
    const reselected = resolveRemoteLaunchTarget(staleAlphaTarget, [betaRunner], false, true, true);
    expect(reselected).not.toBeNull();
    expect(reselected?.runnerId).toBe('runner-beta-1');
    expect(reselected?.workspacePath).toBe('ws-beta-dir');

    const clearedOffline = resolveRemoteLaunchTarget(
      staleAlphaTarget,
      [{ ...betaRunner, online: false }],
      false,
      true,
      true,
    );
    expect(clearedOffline).toBeNull();

    const clearedOptional = resolveRemoteLaunchTarget(staleAlphaTarget, [betaRunner], false, false, true);
    expect(clearedOptional).toBeNull();
  });

  it('dispatches PLATFORM_AUTH_EXPIRED_EVENT on HTTP 401 for protected endpoints and skips public/logout paths', async () => {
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

    dispatched.length = 0;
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

  it('disables local-runner probe in platform-gateway builds even on localhost', () => {
    vi.stubGlobal('window', {
      location: {
        href: 'http://127.0.0.1:4388/',
        hostname: '127.0.0.1',
        origin: 'http://127.0.0.1:4388',
        protocol: 'http:',
        port: '4388',
        pathname: '/',
      },
    });
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', '');
    expect(canReadLocalRunner()).toBe(true);
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    expect(canReadLocalRunner()).toBe(false);
  });

  it('reconciles revoked/offline targets while preserving valid online and custom-browsed workspaces', () => {
    const makeRunner = (id: string, online: boolean, ws = 'ws-1'): RemoteRunnerInfo => ({
      id,
      online,
      hostGeneration: 'g1',
      deviceName: `PC-${id}`,
      workspaces: [ws],
      workspaceLabels: { [ws]: `D:/Work/${id}` },
      remoteFsSupported: true,
      codexTurnSteer: true,
      availableAgents: [
        { id: 'codex', label: 'Codex', available: true, launchable: true },
        { id: 'claude_code', label: 'Claude Code', available: true, launchable: true },
      ],
      candidates: [],
      hasFullDiscovery: true,
    });

    const validTarget: RemoteLaunchTarget = {
      runnerId: 'r_on',
      runnerName: 'PC-r_on',
      workspacePath: 'ws-1',
      displayPath: 'D:/Work/r_on',
      label: 'r_on',
      agentType: 'codex',
    };
    const customBrowsedTarget: RemoteLaunchTarget = {
      ...validTarget,
      workspacePath: 'ws-custom-browsed-99999999',
      displayPath: 'D:/Custom/MyBrowsedRepo',
      label: 'MyBrowsedRepo',
    };

    expect(reconcileRemoteTarget(validTarget, [makeRunner('r_on', true)], false, true)).toBeNull();
    // Custom browsed folder NOT in runner.workspaces must survive 20s snapshot refreshes
    expect(reconcileRemoteTarget(customBrowsedTarget, [makeRunner('r_on', true)], false, true)).toBeNull();
    // Transient gateway error (allowInvalidateStale=false) preserves persisted target even when runners is empty
    expect(reconcileRemoteTarget(validTarget, [], false, true, false)).toBeNull();
    // Authoritative empty runners clears revoked target
    expect(reconcileRemoteTarget(validTarget, [], false, true, true)).toEqual({ next: null, persist: true });

    const fallback = reconcileRemoteTarget(
      validTarget,
      [makeRunner('r_on', false), makeRunner('r_backup', true, 'ws-2')],
      false,
      true,
      true,
    );
    expect(fallback?.persist).toBe(true);
    expect(fallback?.next?.runnerId).toBe('r_backup');
    expect(fallback?.next?.workspacePath).toBe('ws-2');

    expect(reconcileRemoteTarget(validTarget, [makeRunner('r_on', false)], false, true, true)).toEqual({
      next: null,
      persist: true,
    });
  });

  it('renders pairing CTAs in empty gateway views and emits gateway-specific offline toast copy', () => {
    const toasts: string[] = [];
    const fakeStore = {
      connectionMode: 'platform-gateway',
      hostCapabilities: { platform: 'web' },
      agents: [],
      quotes: [],
      settings: { upstreamBaseUrl: '', upstreamApiKey: '', hasUpstreamApiKey: false },
      setSettingsOpen: vi.fn(),
      pushToast: (msg: string) => toasts.push(msg),
      setComposerText: vi.fn(),
      clearQuotes: vi.fn(),
    } as unknown as OsmatProductStore;
    const emptyAgentHub = {
      configured: true,
      loading: false, lastSyncedAt: 42, fromCache: false, snapshotPartial: false,
      runners: [],
      onlineRunners: [],
      allPendingApprovals: [],
    } as unknown as AgentHubGlobalStore;

    const welcomeHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatWelcome, {
          store: fakeStore,
          agentHub: emptyAgentHub,
          isMobile: false,
          onOpenWorkstationSettings: vi.fn(),
        }),
      ),
    );
    expect(welcomeHtml).toContain('welcome-gateway-banner');
    expect(welcomeHtml).toContain('前往设置绑定电脑设备');

    const pickerHtml = renderToStaticMarkup(
      createElement(ComposerRemoteTargetPicker, {
        store: fakeStore,
        agentHub: emptyAgentHub,
        currentTarget: null,
        isEn: false,
        onSelectTarget: vi.fn(),
        onBrowseRemoteFolder: vi.fn(),
        onOpenGatewaySettings: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(pickerHtml).toContain('btn btn-compact btn-primary');
    expect(pickerHtml).toContain('前往绑定电脑设备');

    const popoverHtml = renderToStaticMarkup(
      createElement(ComposerRemoteAgentPopover, {
        runners: [],
        localAgents: [],
        hideLocalAgents: true,
        currentAgentId: 'codex',
        desktop: false,
        isEn: false,
        isMobile: false,
        anchorRef: { current: null },
        onSelectRemote: vi.fn(),
        onSelectLocal: vi.fn(),
        onOpenWorkstationSettings: vi.fn(),
      }),
    );
    expect(popoverHtml).toContain('btn btn-compact btn-primary');
    expect(popoverHtml).toContain('前往绑定电脑设备');

    const offlineLaunchBase = {
      activeRemoteLaunch: { runnerId: 'r_off', runnerName: 'PC', workspacePath: 'ws-1', label: 'Repo', agentType: 'codex' },
      activeRemoteAgentId: 'codex',
      agentHub: emptyAgentHub,
      desktop: false,
      isPlatformGateway: true,
      store: fakeStore,
      composerText: 'hello',
      composerTextRef: { current: 'hello' },
      draftScopeKey: 'local:welcome',
      attachedImages: [],
      remoteModelId: '',
      effectiveRemoteEffort: '',
      remotePermissionMode: 'auto' as const,
      launchingRemoteRef: { current: false },
      setLaunchingRemote: vi.fn(),
      setOpenMenu: vi.fn(),
    };
    submitRemoteWorkspaceLaunch({ ...offlineLaunchBase, isEn: false });
    submitRemoteWorkspaceLaunch({ ...offlineLaunchBase, isEn: true });
    expect(toasts[0]).toBe('目标工作站当前离线，请切换其他在线工作站或在设置中绑定电脑设备');
    expect(toasts[1]).toBe('Target workstation is offline; pick another online workstation or pair a computer in Settings.');
  });

  it('evaluates binding code expiry, renders inline error banners, and labels the audit refresh button', () => {
    const baseMs = Date.parse('2026-12-22T10:00:00.000Z');
    const expiresAt = '2026-12-22T10:00:01.000Z';
    expect(evaluateBindingExpiry(expiresAt, baseMs)).toEqual({ expired: false, remainingMs: 1000 });
    expect(evaluateBindingExpiry(expiresAt, baseMs + 1000)).toEqual({ expired: true, remainingMs: 0 });
    expect(evaluateBindingExpiry(expiresAt, baseMs + 1500)).toEqual({ expired: true, remainingMs: 0 });
    expect(evaluateBindingExpiry('not-a-valid-date', baseMs)).toEqual({ expired: false, remainingMs: null });
    expect(evaluateBindingExpiry('', baseMs)).toEqual({ expired: false, remainingMs: null });

    const enBanner = renderToStaticMarkup(
      createElement(PlatformInlineErrorBanner, {
        message: 'Gateway is temporarily unreachable. Please try again.',
        isEn: true,
        retrying: false,
        onRetry: () => {},
      }),
    );
    expect(enBanner).toContain('role="alert"');
    expect(enBanner).toContain('osmat-auth-alert is-error');
    expect(enBanner).toContain('>Retry</button>');

    const zhBanner = renderToStaticMarkup(
      createElement(PlatformInlineErrorBanner, {
        message: '后端网关暂时不可达，请稍后重试',
        isEn: false,
        retrying: true,
        onRetry: () => {},
      }),
    );
    expect(zhBanner).toContain('disabled=""');
    expect(zhBanner).toContain('>重试中…</button>');

    const stubStore = { pushToast: vi.fn() } as unknown as OsmatProductStore;
    const enAudit = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(PlatformSystemAuditPanel, { store: stubStore, resetAppearance: async () => {} }),
      ),
    );
    const zhAudit = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(PlatformSystemAuditPanel, { store: stubStore, resetAppearance: async () => {} }),
      ),
    );
    expect(enAudit).toContain('aria-label="Refresh audit log"');
    expect(zhAudit).toContain('aria-label="刷新审计记录"');
  });

  it('consolidates brand icons and disables remote webfonts by default in gateway mode', () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    expect(renderToStaticMarkup(createElement(BrandLogo, { size: 50 }))).toContain('src="/icons/osma-icon-128.png"');
    expect(renderToStaticMarkup(createElement(BrandLogo, { size: 26, variant: 'mark' }))).toContain('src="/icons/osma-icon-128.png"');
    expect(getAgentBrandMeta('osmat').iconSrc).toBe('/icons/osma-icon-128.png');

    vi.stubGlobal('document', {});
    vi.stubGlobal('navigator', { onLine: true });
    const setTimeoutSpy = vi.fn();
    const addEventListenerSpy = vi.fn();
    vi.stubGlobal('window', {
      location: { protocol: 'https:' },
      setTimeout: setTimeoutSpy,
      addEventListener: addEventListenerSpy,
      removeEventListener: vi.fn(),
    });
    expect(shouldLoadRemoteWebFonts()).toBe(false);
    const stop = scheduleIdlePreloads();
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(addEventListenerSpy).toHaveBeenCalledWith('pointerdown', expect.any(Function), { once: true, passive: true });
    stop();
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
      waitUntil: (p: Promise<unknown>) => { pendingPromise = p; },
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
      waitUntil: (p: Promise<unknown>) => { pendingPromise = p; },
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
      waitUntil: (p: Promise<unknown>) => { pendingPromise = p; },
    });
    await pendingPromise;
    expect(sw.openWindow).toHaveBeenCalledWith('/');
  });
});
