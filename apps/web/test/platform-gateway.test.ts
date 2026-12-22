/**
 * Unit & Contract Tests for Osmat Cloud Platform Gateway Mode (`platform-gateway.test.ts`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  PlatformAccountError,
  consumeUrlHashToken,
  platformAccountErrorMessage,
  publicAssetUrl,
} from '../src/lib/platformGateway';
import { canReadLocalRunner } from '../src/state/agentHubSnapshot';
import {
  pickDefaultRemoteTarget,
  reconcileRemoteTarget,
} from '../src/state/useRemoteComposerPreferences';
import {
  ComposerRemoteAgentPopover,
  ComposerRemoteTargetPicker,
  type RemoteLaunchTarget,
} from '../src/components/ComposerRemoteTargetPicker';
import { OsmatWelcome } from '../src/components/OsmatWelcome';
import { formatLocalizedConnectionLabel } from '../src/utils/copyLabels';
import { I18nProvider, MESSAGES } from '../src/i18n/messages';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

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
    try {
      vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', '');
      expect(canReadLocalRunner()).toBe(true);

      vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
      expect(canReadLocalRunner()).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it('reconciles revoked and offline persisted targets while preserving valid online selections', () => {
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

    // Valid online selection is preserved without reset
    expect(reconcileRemoteTarget(validTarget, [makeRunner('r_on', true)], false, true)).toBeNull();

    // Missing/revoked runner clears to null when no other online runner exists
    expect(reconcileRemoteTarget(validTarget, [], false, true)).toEqual({ next: null, persist: true });

    // Offline runner under requireRemote falls back to another online workstation
    const fallback = reconcileRemoteTarget(
      validTarget,
      [makeRunner('r_on', false), makeRunner('r_backup', true, 'ws-2')],
      false,
      true,
    );
    expect(fallback?.persist).toBe(true);
    expect(fallback?.next?.runnerId).toBe('r_backup');
    expect(fallback?.next?.workspacePath).toBe('ws-2');

    // Offline runner under requireRemote clears to null when all runners are offline
    expect(reconcileRemoteTarget(validTarget, [makeRunner('r_on', false)], false, true)).toEqual({
      next: null,
      persist: true,
    });
  });

  it('renders pairing CTAs in empty gateway picker/popover and routes empty CTAs to plugins tab', () => {
    const fakeStore = {
      connectionMode: 'platform-gateway',
      hostCapabilities: { platform: 'web' },
      agents: [],
      settings: { upstreamBaseUrl: '', upstreamApiKey: '', hasUpstreamApiKey: false },
      setSettingsOpen: vi.fn(),
    } as unknown as OsmatProductStore;
    const emptyAgentHub = {
      configured: true,
      loading: false,
      runners: [],
      onlineRunners: [],
      allPendingApprovals: [],
    } as unknown as AgentHubGlobalStore;

    const welcomeHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { initialLocale: 'zh' },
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

    const appSrc = readFileSync(resolve(import.meta.dirname, '../src/App.tsx'), 'utf8');
    expect(appSrc).toContain("onOpenWorkstationSettings={() => openSettingsAt('plugins')}");
    expect(appSrc).toContain("store.connectionMode === 'platform-gateway' ? openSettingsAt('plugins') : openSettingsAt('connection', 'agenthub')");
  });

  it('uses remote-only offline toast copy in platform-gateway mode', () => {
    const composerSrc = readFileSync(resolve(import.meta.dirname, '../src/components/OsmatRemoteComposer.tsx'), 'utf8');
    expect(composerSrc).toContain('Target workstation is offline; pick another online workstation or pair a computer in Settings.');
    expect(composerSrc).toContain('目标工作站当前离线，请切换其他在线工作站或在设置中绑定电脑设备');
  });
});
