/**
 * Regression suite for the 10 mobile UX, folder grouping, drawer, header menu,
 * and Claude Code detection fixes.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { measureComposerOverlap } from '../src/utils/chatViewportAnchors';
import { mapAndroidRecordToSession } from '../src/state/productAndroidBridge';
import { setActiveRemoteControl, clearActiveRemoteControl } from '../src/state/activeRemoteControlBridge';
import { SessionActionsMenu } from '../src/components/SessionActionsMenu';
import { ComposerRemoteAgentPopover } from '../src/components/ComposerRemoteTargetPicker';
import { LocalSessionActions } from '../src/components/LocalSessionActions';
import { RemoteSessionRowMenu } from '../src/components/SessionExportMenu';
import type { PersistentChatSession, SessionGroup } from '@osmat/protocol';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

const REPO_ROOT = resolve(__dirname, '../../..');
const readRepo = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), 'utf8');

function fakeDock(
  dockTop: number,
  dockHeight: number,
  cardTop: number,
  cardHeight: number,
  banners: Array<{ height: number }> = [],
): HTMLElement {
  const card = {
    offsetHeight: cardHeight,
    getBoundingClientRect: () => ({ top: cardTop, bottom: cardTop + cardHeight, height: cardHeight }),
  } as unknown as HTMLElement;
  const bannerEls = banners.map((b) => ({
    offsetHeight: b.height,
    getBoundingClientRect: () => ({ top: dockTop, bottom: dockTop + b.height, height: b.height }),
  })) as unknown as HTMLElement[];
  return {
    offsetHeight: dockHeight,
    querySelector: (sel: string) => (sel === '.remote-composer-card' ? card : null),
    querySelectorAll: () => bannerEls,
    getBoundingClientRect: () => ({ top: dockTop, bottom: dockTop + dockHeight, height: dockHeight }),
  } as unknown as HTMLElement;
}

describe('composer overlap mask never leaks transcript below composer card (#2)', () => {
  it('stops strictly above bottom rounded corners and bottom safe-area strip in both full and floating capsules', () => {
    // Full mobile dock: dock y=700..844 (height 144), card y=706..810 (height 104)
    const fullOverlap = measureComposerOverlap(fakeDock(700, 144, 706, 104), 1);
    expect(fullOverlap).toBe(24);
    expect(700 + fullOverlap).toBeLessThanOrEqual(810 - 24);

    // Floating single-row capsule: dock y=266..320 (height 54), card y=270..314 (height 44)
    const floatingOverlap = measureComposerOverlap(fakeDock(266, 54, 270, 44), 1);
    expect(floatingOverlap).toBe(18);
    expect(266 + floatingOverlap).toBeLessThanOrEqual(314 - 22);

    // Zoomed desktop (1.25x): visual rects scaled by 1.25 map back to exact CSS pixel overlap
    const zoomedOverlap = measureComposerOverlap(fakeDock(700 * 1.25, 144 * 1.25, 706 * 1.25, 104 * 1.25), 1.25);
    expect(zoomedOverlap).toBe(24);

    // Stacked intervention/approval banner above composer must NOT pull scroll area 200px behind gaps
    const stackedOverlap = measureComposerOverlap(fakeDock(500, 344, 706, 104, [{ height: 180 }]), 1);
    expect(stackedOverlap).toBe(0);
  });
});

describe('Android standalone groupId clear never resurrects stale overlay (#7)', () => {
  it('clears groupId when Android loopback JSON explicitly emits groupId: null', () => {
    const staleOverlay = { sess_1: { groupId: 'grp_old' } };
    const cleared = mapAndroidRecordToSession({ id: 'sess_1', title: 'S1', groupId: null }, staleOverlay);
    expect(cleared.groupId).toBeUndefined();
    const assigned = mapAndroidRecordToSession({ id: 'sess_1', title: 'S1', groupId: 'grp_new' }, staleOverlay);
    expect(assigned.groupId).toBe('grp_new');
  });
});

describe('typography, transparent menu button, and touch code scroll CSS invariants (#4, #5, #6)', () => {
  it('calibrates mobile markdown body to 14px with breathable 1.8 line-height and disables touch vertical scroll trap on code blocks', () => {
    const markdownCss = readRepo('apps/web/src/styles/markdown.css');
    expect(markdownCss).toMatch(/\.remote-md-content\s*\{[^}]*font-size:\s*0\.90625rem;[^}]*line-height:\s*1\.78;/s);
    expect(markdownCss).toMatch(/\.remote-md-content\s*\{\s*font-size:\s*0\.875rem;\s*line-height:\s*1\.8;\s*\}/);
    expect(markdownCss).toMatch(/\.md-code-card pre\s*\{[^}]*max-height:\s*none;[^}]*overscroll-behavior-x:\s*contain;[^}]*overscroll-behavior-y:\s*auto;/s);
    expect(markdownCss).toMatch(/@media\s*\(min-width:\s*701px\)\s+and\s+\(pointer:\s*fine\)\s*\{\s*\.md-code-card pre\s*\{[^}]*max-height:\s*14lh;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior-y:\s*contain;/s);
    expect(markdownCss).toMatch(/@media\s*\(min-width:\s*701px\)\s+and\s+\(pointer:\s*fine\)\s*\{\s*\.remote-md-table-wrapper\s*\{[^}]*max-block-size:\s*min\(460px,\s*75vh\);[^}]*overscroll-behavior-y:\s*contain;/s);
  });

  it('keeps top-left .mobile-menu-btn transparent without pill background while preserving dark-scrim contrast (#5)', () => {
    const mchose = readRepo('apps/web/src/styles/mchose-glass.css');
    expect(mchose).not.toContain('.mobile-menu-btn');
    expect(mchose).toContain('.ctx-host-section:not(.is-drawer) .ctx-host-card');
    const acrylic = readRepo('apps/web/src/styles/acrylic-and-backdrop.css');
    expect(acrylic).not.toMatch(/\[data-surface="solid"\][^}]*\.mobile-menu-btn/s);
    expect(acrylic).toMatch(/\[data-backdrop-kind="default"\]:not\(\[data-theme="dark"\]\)[^{]*\.mobile-menu-btn[^{]*\{\s*color:\s*#f6faf8;/s);
    const timelineCss = readRepo('apps/web/src/styles/remote-timeline-composer.css');
    expect(timelineCss).toContain(':root[data-osmat-floating] .remote-composer-card:not(.is-floating-compact)');
  });

  it('disables scroll-folding in App.tsx and AgentHubMainStage.tsx (#3)', () => {
    expect(readRepo('apps/web/src/App.tsx')).not.toContain('useMobileComposerFold');
    expect(readRepo('apps/web/src/components/AgentHubMainStage.tsx')).not.toContain('useMobileComposerFold');
  });
});

describe('unified folder menu placement (#7)', () => {
  it('places Move-to-folder menu consistently near the top of both local and remote row menus', () => {
    const localSrc = readRepo('apps/web/src/components/LocalSessionActions.tsx');
    const remoteSrc = readRepo('apps/web/src/components/SessionExportMenu.tsx');
    expect(localSrc.indexOf('SessionMoveToGroupMenu')).toBeLessThan(localSrc.indexOf('t.exportMd'));
    expect(remoteSrc.indexOf('SessionMoveToGroupMenu')).toBeLessThan(remoteSrc.indexOf('t.exportMd'));
    expect(LocalSessionActions).toBeTypeOf('function');
    expect(RemoteSessionRowMenu).toBeTypeOf('function');
    const groups: SessionGroup[] = [{ id: 'g1', name: 'Work', order: 0, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }];
    const session: PersistentChatSession = {
      sessionId: 's1', title: 'Local', pinned: true, archived: false, groupId: 'g1',
      workspaceLabel: 'ws', modelId: 'm1', harnessMode: 'auto', executionPlane: 'phone-direct-api',
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', entries: [], todos: [],
    };
    const html = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {} },
        createElement(LocalSessionActions, {
          session,
          currentGroupId: 'g1',
          groups,
          onRename: () => {},
          onMoveToGroup: () => {},
          store: {
            renameSession: vi.fn(),
            togglePinSession: vi.fn(),
            exportSessionMarkdown: vi.fn(),
            exportSession: vi.fn(),
            archiveSession: vi.fn(),
            deleteSession: vi.fn(),
          },
        }),
      ),
    );
    expect(html).toContain('ah-tree-copy-btn');
  });
});

describe('remote workspace & takeover hidden inside top-right SessionActionsMenu (#9)', () => {
  afterEach(() => {
    clearActiveRemoteControl('pc1::hub1');
  });

  it('keeps resting AgentHubMainStage clean and exposes workspace + takeover action in activeRemoteControlBridge', () => {
    const stageSrc = readRepo('apps/web/src/components/AgentHubMainStage.tsx');
    expect(stageSrc).toContain('(control.pending || Boolean(control.notice)) && <AgentHubControlStrip');
    expect(stageSrc).toContain('setActiveRemoteControl');

    setActiveRemoteControl({
      sessionKey: 'pc1::hub1',
      workspace: 'D:/Projects/demo',
      connected: true,
      offline: false,
      statusNote: '',
      canRelease: false,
      canAcquire: true,
      busy: false,
      pending: false,
      released: false,
      label: null,
      takeoverLabel: '接管空闲会话',
      stopLabel: '停止等待',
      onAcquire: vi.fn(),
      onRelease: vi.fn(),
      onStop: vi.fn(),
    });
    const session: RemoteSessionInfo = {
      runnerId: 'pc1', hubSessionId: 'hub1', providerSessionId: 'p1', agent: 'codex',
      workspacePath: 'D:/Projects/demo', executionState: 'idle', online: true,
      controlConnected: false, desktopActive: false,
    };
    const store = {
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'windows' },
      activeSession: null,
      streamingRun: null,
      openContextSidebar: vi.fn(),
    } as unknown as OsmatProductStore;
    const agentHub = { activeSession: session, runners: [], sessions: [session] } as unknown as AgentHubGlobalStore;

    // Static trigger markup verifies SessionActionsMenu mounts cleanly with bridged control state
    const html = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {} },
        createElement(SessionActionsMenu, {
          hasActiveChat: true, dark: false, isMobile: true,
          onNew: () => {}, onFind: () => {}, onExport: () => {}, onTheme: () => {}, onSidechat: () => {},
          store, agentHub, onManageRemote: () => {},
        }),
      ),
    );
    expect(html).toContain('session-actions');
    const menuSrc = readRepo('apps/web/src/components/SessionActionsMenu.tsx');
    expect(menuSrc).toContain('session-actions-ws-row');
    expect(menuSrc).toContain('remoteControl.takeoverLabel');
    expect(menuSrc).toContain('remoteControl.onAcquire()');
    expect(menuSrc).toContain('remoteControl.onRelease()');
  });
});

describe('Claude Code binary_not_found actionable hint (#10)', () => {
  it('explains how to enable Claude Code CLI when runner reports binary_not_found', () => {
    const pickerSrc = readRepo('apps/web/src/components/ComposerRemoteTargetPicker.tsx');
    expect(pickerSrc).toContain("choice.brandId === 'claude' && choice.reason === 'binary_not_found'");
    expect(pickerSrc).toContain('Claude Desktop');
    expect(ComposerRemoteAgentPopover).toBeTypeOf('function');
    const runner: RemoteRunnerInfo = {
      id: 'pc1', deviceName: 'Workstation', online: true,
      availableAgents: [{ id: 'claude_code', label: 'Claude Code', launchable: false, reason: 'binary_not_found' }],
      workspaces: [], discoveryCandidates: [],
    };
    expect(runner.availableAgents?.[0]?.reason).toBe('binary_not_found');
  });
});
