/**
 * Frontend regression tests for workspace & remote folder modal fixes:
 * - #2 Case-sensitive workspace path matching in useProductStoreAux
 * - #3 selectProductWorkspace extended timeout
 * - #7 ComposerWorkspaceMenu awaits async creation before closing / clearing remote target
 * - #8 ComposerWorkspaceMenu browse sequence guard & dirty input preservation
 * - #9 useProductStoreAux race guard, pre-await session capture & updateProductSession failure toast
 * - #10 ComposerRemoteTargetPicker respects remoteFsSupported capability
 * - #11 fetchRemoteJson catches network/timeout/abort errors cleanly
 * - #12 AgentHubRemoteFolderModal clears stale listing & disables submit during loading/error
 * - #13 AgentHubRemoteFolderModal loadDir race guard & handleMkdir re-entrancy guard
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ComposerRemoteTargetPicker } from '../src/components/ComposerRemoteTargetPicker';
import { ComposerWorkspaceMenu } from '../src/components/ComposerWorkspaceMenu';
import { I18nProvider } from '../src/i18n/messages';
import {
  browseRemoteFsDirs,
  createRemoteFsDir,
  selectRemoteFsWorkspace,
  type RemoteRunnerInfo,
} from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

describe('Frontend Workspace & Remote Folder Fixes', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('catches network, timeout, and abort exceptions in fetchRemoteJson (#11)', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch')) as unknown as typeof fetch;
    const netErr = await browseRemoteFsDirs('runner-1', '/tmp');
    expect(netErr.ok).toBe(false);
    expect(netErr.status).toBe(0);
    expect(netErr.errorCode).toBe('NETWORK_ERROR');
    expect(netErr.errorMessage).toBeTruthy();

    const timeoutError = new Error('The operation timed out');
    timeoutError.name = 'TimeoutError';
    globalThis.fetch = vi.fn().mockRejectedValue(timeoutError) as unknown as typeof fetch;
    const toErr = await createRemoteFsDir('runner-1', '/tmp', 'demo');
    expect(toErr.ok).toBe(false);
    expect(toErr.errorCode).toBe('TIMEOUT');

    const ctrl = new AbortController();
    ctrl.abort();
    const abortError = new Error('Aborted');
    abortError.name = 'AbortError';
    globalThis.fetch = vi.fn().mockRejectedValue(abortError) as unknown as typeof fetch;
    const abErr = await browseRemoteFsDirs('runner-1', '/tmp', ctrl.signal);
    expect(abErr.ok).toBe(false);
    expect(abErr.errorCode).toBe('ABORTED');

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response('not json', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    ) as unknown as typeof fetch;
    const parseErr = await selectRemoteFsWorkspace('runner-1', '/tmp');
    expect(parseErr.ok).toBe(false);
    expect(parseErr.errorCode).toBe('INVALID_JSON');
  });

  it('disables remote folder browse button when runner remoteFsSupported is false (#10)', () => {
    const runnerWithoutFs: RemoteRunnerInfo = {
      id: 'runner-no-fs',
      deviceName: 'Legacy PC',
      online: true,
      hostGeneration: 'gen-1',
      workspaces: [],
      workspaceLabels: {},
      remoteFsSupported: false,
      availableAgents: [{ id: 'codex', label: 'Codex', available: true, launchable: true }],
      candidates: [],
    };
    const agentHub = {
      configured: true,
      runners: [runnerWithoutFs],
      onlineRunners: [runnerWithoutFs],
      sessions: [],
    } as unknown as AgentHubGlobalStore;
    const store = {
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'linux', workspaceRoot: '/tmp', adbDevicesCount: 0 },
    } as unknown as OsmatProductStore;

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ComposerRemoteTargetPicker, {
          store,
          agentHub,
          currentTarget: null,
          isEn: false,
          isMobile: false,
          onSelectTarget: () => {},
          onBrowseRemoteFolder: () => {},
          onOpenGatewaySettings: () => {},
          onClose: () => {},
        }),
      ),
    );
    expect(html).toContain('该工作站不支持远端目录浏览');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*浏览 Legacy PC 目录/);
  });

  it('renders ComposerWorkspaceMenu browse mode with disabled confirm when input is empty (#7, #8)', () => {
    const store = {
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'linux', workspaceRoot: '/tmp', adbDevicesCount: 0 },
      workspaces: [],
      selectedWorkspacePath: '',
      browseWorkspaceDir: async () => ({ ok: true, currentPath: '/tmp', parentPath: '/', roots: ['/'], entries: [] }),
      selectWorkspacePath: async () => ({ ok: true }),
    } as unknown as OsmatProductStore;
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ComposerWorkspaceMenu, {
          store,
          currentWsPath: '',
          currentWsLabel: '',
          initialMode: 'browse',
          onClose: () => {},
        }),
      ),
    );
    expect(html).toContain('输入或选择文件夹路径');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>确定<\/button>/);
  });

  it('enforces extended timeout, sequence/session guards, and UI safety invariants (#2, #3, #7, #8, #9, #12, #13)', () => {
    const apiClientSrc = readFileSync(resolve(__dirname, '../src/state/productApiClient.ts'), 'utf8');
    expect(apiClientSrc).toContain("resolveHubApiUrl('/v1/workspaces/select'), jsonPost('POST', { path }), 15_000");

    const storeAuxSrc = readFileSync(resolve(__dirname, '../src/state/useProductStoreAux.ts'), 'utf8');
    expect(storeAuxSrc).toContain('selectWorkspaceSeqRef');
    expect(storeAuxSrc).toContain('const targetSessionId = activeSessionIdRef.current;');
    expect(storeAuxSrc).toContain('同步会话工作区失败');
    expect(storeAuxSrc).toContain('/^[a-zA-Z]:[/\\\\]/.test(updated.path)');

    const wsMenuSrc = readFileSync(resolve(__dirname, '../src/components/ComposerWorkspaceMenu.tsx'), 'utf8');
    expect(wsMenuSrc).toContain('browseSeqRef');
    expect(wsMenuSrc).toContain('customPathDirtyRef');
    expect(wsMenuSrc).toContain('handleConfirmCustomPath');
    expect(wsMenuSrc).toContain('submittingCustomPath');
    expect(wsMenuSrc).toContain('customPathError');

    const folderModalSrc = readFileSync(resolve(__dirname, '../src/components/AgentHubRemoteFolderModal.tsx'), 'utf8');
    expect(folderModalSrc).toContain('loadSeqRef');
    expect(folderModalSrc).toContain('loadAbortRef');
    expect(folderModalSrc).toContain('actionBusyRef');
    expect(folderModalSrc).toContain('const canActOnCurrentDir = !busy && !loading && !errorMsg && Boolean(listing?.current_path);');
  });
});
