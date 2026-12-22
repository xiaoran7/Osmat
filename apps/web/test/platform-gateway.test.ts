/**
 * Unit & Contract Tests for Osmat Cloud Platform Gateway Mode (`platform-gateway.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  PlatformAccountError,
  consumeUrlHashToken,
  platformAccountErrorMessage,
  publicAssetUrl,
} from '../src/lib/platformGateway';
import { clearPlatformTenantCaches, isRemoteComposerStorageKey } from '../src/lib/platformCacheReset';
import { changedEndpoint, computeAgentHubAccountIdentity } from '../src/state/useAgentHubEndpoint';
import { pickDefaultRemoteTarget, resolveRemoteLaunchTarget } from '../src/state/useRemoteComposerPreferences';
import { flushPendingScrollPersistence, saveScrollPosition } from '../src/utils/experienceContinuity';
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

  it('scopes gateway endpoint account identity to user_id and workspace_owner_id', () => {
    const baseSettings = {
      agentHubBaseUrl: 'https://osmat.example.invalid',
      hasAgentHubAuth: true,
      agentHubTokenMasked: '',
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

    expect(alpha).toBeDefined();
    expect(beta).toBeDefined();
    expect(alpha).not.toBe(beta);
    expect(alpha).not.toBe(otherUser);
    expect(changedEndpoint({ hub: 'h1', account: alpha }, { hub: 'h1', account: beta })).toBe(true);
    expect(changedEndpoint({ hub: 'h1', account: alpha }, { hub: 'h1', account: otherUser })).toBe(true);
    expect(changedEndpoint({ hub: 'h1', account: alpha }, { hub: 'h1', account: alpha })).toBe(false);
    expect(nonGatewayA).toBe(nonGatewayB);
  });

  it('clears tenant browser caches while preserving UI preferences and sidebar layout', () => {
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
      saveScrollPosition('remote:runner-alpha-1:sess-alpha-001', 420);
      flushPendingScrollPersistence();

      // Seed non-tenant UI preferences
      localStorage.setItem('osmat.v26.ui-prefs', '{"locale":"zh"}');
      localStorage.setItem('osmat-theme', 'dark');
      localStorage.setItem('osmat-sidebar-width', '300');
      localStorage.setItem('osmat-right-sidebar-width', '340');
      localStorage.setItem('osmat-sidebar-collapsed', 'false');
      localStorage.setItem('osmat-right-sidebar-open', 'true');
      localStorage.setItem('osmat.composer.["workspace"]', '/local/repo');

      expect(isRemoteComposerStorageKey('osmat.composer.["target"]')).toBe(true);
      expect(isRemoteComposerStorageKey('osmat.composer.["workspace"]')).toBe(false);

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
      expect(sessionStorage.getItem('osmat.v25.scroll-positions')).toBeNull();

      // Flushing after reset must not re-persist cleared scroll positions
      flushPendingScrollPersistence();
      expect(sessionStorage.getItem('osmat.v25.scroll-positions')).toBe('{}');

      // UI preferences and non-remote keys preserved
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

  it('invalidates stale remote launch target when runnerId is absent from active workspace runners', () => {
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

    const reselected = resolveRemoteLaunchTarget(staleAlphaTarget, [betaRunner], false, true);
    expect(reselected).not.toBeNull();
    expect(reselected?.runnerId).toBe('runner-beta-1');
    expect(reselected?.workspacePath).toBe('ws-beta-dir');

    const clearedOffline = resolveRemoteLaunchTarget(
      staleAlphaTarget,
      [{ ...betaRunner, online: false }],
      false,
      true,
    );
    expect(clearedOffline).toBeNull();

    const clearedOptional = resolveRemoteLaunchTarget(staleAlphaTarget, [betaRunner], false, false);
    expect(clearedOptional).toBeNull();
  });
});
