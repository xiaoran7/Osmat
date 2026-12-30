/**
 * Focused regression tests for desktop toast `approvalId` forwarding and
 * desktop/mobile header + welcome banner deduplication when native approvals coexist.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import { OsmatWelcome } from '../src/components/OsmatWelcome';
import { I18nProvider } from '../src/i18n/messages';
import { dispatchOsmatNotification } from '../src/state/notificationsBridge';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore, PendingRuntimeApproval } from '../src/types/product';
import { shouldSuppressWelcomeUrgentBanner } from '../src/utils/interventionFocus';
import { normalizeDesktopNotificationTarget } from '../src/utils/tauriNotificationBridge';

describe('Desktop toast approvalId forwarding and normalization', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('normalizes approvalId in DesktopNotificationTarget and drops blank values', () => {
    expect(
      normalizeDesktopNotificationTarget({
        sessionId: ' ah:r1::hub-1 ',
        approvalId: ' ap-88 ',
        runnerId: ' r1 ',
        hubSessionId: ' hub-1 ',
      }),
    ).toEqual({
      sessionId: 'ah:r1::hub-1',
      approvalId: 'ap-88',
      runnerId: 'r1',
      hubSessionId: 'hub-1',
    });

    expect(
      normalizeDesktopNotificationTarget({
        approvalId: '   ',
      }),
    ).toBeUndefined();
  });

  it('forwards meta.approvalId from dispatchOsmatNotification into osmat_notify_desktop', async () => {
    const invoke = vi.fn(async () => true);
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke },
      focus: vi.fn(),
    });
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });

    const prefs = {
      ...DEFAULT_UI_PREFS.notifications,
      enabled: true,
      fcmEnabled: false,
      ntfyEnabled: false,
    };

    const remoteRes = await dispatchOsmatNotification(
      '需要确认 · run_shell',
      'npm run deploy',
      prefs,
      false,
      undefined,
      false,
      {
        type: 'approval',
        sessionId: 'ah:r-win::hub-9',
        approvalId: 'ap-remote-42',
        runnerId: 'r-win',
        hubSessionId: 'hub-9',
      },
    );
    expect(remoteRes.localShown).toBe(true);
    expect(invoke).toHaveBeenCalledWith('osmat_notify_desktop', {
      title: '需要确认 · run_shell',
      body: 'npm run deploy',
      target: {
        sessionId: 'ah:r-win::hub-9',
        approvalId: 'ap-remote-42',
        runnerId: 'r-win',
        hubSessionId: 'hub-9',
      },
    });

    invoke.mockClear();
    const localRes = await dispatchOsmatNotification(
      '等待确认：write_file',
      'Modify config.json',
      prefs,
      false,
      undefined,
      false,
      {
        type: 'approval',
        sessionId: 'local-sess-3',
        approvalId: 'ap-local-7',
      },
    );
    expect(localRes.localShown).toBe(true);
    expect(invoke).toHaveBeenCalledWith('osmat_notify_desktop', {
      title: '等待确认：write_file',
      body: 'Modify config.json',
      target: {
        sessionId: 'local-sess-3',
        approvalId: 'ap-local-7',
      },
    });
  });
});

describe('Desktop header & welcome banner deduplication with background native approval', () => {
  it('suppresses welcome duplicate on desktop when native approval exists, but preserves it on mobile', () => {
    expect(
      shouldSuppressWelcomeUrgentBanner({
        showInAppBanner: true,
        hasRemoteUrgent: true,
        hasPrimaryNativeApproval: true,
        isMobile: false,
      }),
    ).toBe(true);

    expect(
      shouldSuppressWelcomeUrgentBanner({
        showInAppBanner: true,
        hasRemoteUrgent: true,
        hasPrimaryNativeApproval: true,
        isMobile: true,
      }),
    ).toBe(false);
  });

  it('renders exactly one remote urgent banner on desktop (in header, not duplicated in welcome) when a native approval is also pending', () => {
    const nativeApproval: PendingRuntimeApproval = {
      id: 'native-1',
      approvalId: 'native-1',
      runId: 'run-1',
      sessionId: 'local-1',
      toolName: 'run_shell',
      title: 'run_shell 需要你的确认',
      detail: 'git status',
      risk: 'medium',
    };
    const store = {
      drawerOpen: false,
      sidebarCollapsed: false,
      rightSidebarOpen: false,
      rightSidebarTab: 'review',
      findInChatOpen: false,
      checkpoints: [],
      pendingApproval: nativeApproval,
      pendingApprovals: [nativeApproval],
      activeSession: null,
      streamingRun: null,
      connectionMode: 'browser-local',
      settings: { upstreamBaseUrl: '', upstreamApiKey: '', hasUpstreamApiKey: false },
      hostCapabilities: { platform: 'win32', workspaceRoot: '/workspace' },
      setDrawerOpen: vi.fn(),
      toggleSidebarCollapsed: vi.fn(),
      setFindInChatOpen: vi.fn(),
      setRightSidebarOpen: vi.fn(),
      openContextSidebar: vi.fn(),
      openWelcome: vi.fn(),
      selectSession: vi.fn(),
      renameSession: vi.fn(),
      exportSessionMarkdown: vi.fn(),
      setSettingsOpen: vi.fn(),
    } as unknown as OsmatProductStore;

    const agentHub = {
      activeSession: null,
      activeRunner: null,
      runners: [{ id: 'runner-1', deviceName: 'Workstation-A', online: true }],
      onlineRunners: [{ id: 'runner-1', deviceName: 'Workstation-A', online: true }],
      sessions: [],
      allPendingApprovals: [
        {
          approvalId: 'ap-remote-1',
          hubSessionId: 'hub-remote-1',
          runnerId: 'runner-1',
          hostGeneration: 'gen-1',
          turnId: 'turn-1',
          toolName: 'bash',
          description: 'npm run build',
        },
      ],
      allPendingQuestions: [],
    } as unknown as AgentHubGlobalStore;

    const headerHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        locale: 'en',
        setLocale: () => {},
        children: createElement(OsmatRemoteHeader, {
          store,
          agentHub,
          primaryStage: 'local',
          onSwitchStage: vi.fn(),
          onOpenRemoteSession: vi.fn(),
          isMobile: false,
          inTauriHost: true,
          themeMode: 'light',
          showInAppBanner: true,
          onToggleQuickTheme: vi.fn(),
        }),
      }),
    );

    const welcomeHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        locale: 'en',
        setLocale: () => {},
        children: createElement(OsmatWelcome, {
          store,
          agentHub,
          isMobile: false,
          showInAppBanner: true,
          onOpenRemoteSession: vi.fn(),
        }),
      }),
    );

    expect(headerHtml).toContain('remote-mobile-attention-banner is-urgent');
    expect(headerHtml).toContain('Workstation approval: bash');
    expect(welcomeHtml).not.toContain('welcome-urgent-inline');
  });
});
