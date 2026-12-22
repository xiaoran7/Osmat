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
import type { PersistentChatSession, WorkspaceDirectoryEntry } from '@osmat/protocol';
import { ComposerRemoteTargetPicker } from '../src/components/ComposerRemoteTargetPicker';
import { ComposerWorkspaceMenu } from '../src/components/ComposerWorkspaceMenu';
import { I18nProvider } from '../src/i18n/messages';
import {
  browseRemoteFsDirs,
  createRemoteFsDir,
  selectRemoteFsWorkspace,
  type RemoteRunnerInfo,
} from '../src/lib/agenthubRemoteClient';
import { composerKey } from '../src/state/composerPreferences';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import { executeSelectWorkspacePath } from '../src/state/useProductStoreAux';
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
    expect(storeAuxSrc).toContain('if (activeSessionIdRef.current === targetSessionId)');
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

  it('does not leak selectedWorkspacePath, terminalCwd, or localStorage when switching sessions mid-request (#9)', async () => {
    const storageMap = new Map<string, string>();
    const fakeLocalStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v); },
      removeItem: (k: string) => { storageMap.delete(k); },
    };
    const originalWindow = (globalThis as { window?: unknown }).window;
    Object.defineProperty(globalThis, 'window', {
      value: { localStorage: fakeLocalStorage },
      configurable: true,
      writable: true,
    });

    try {
      const wsKey = composerKey('workspace');
      let selectedWorkspacePath = '/work/old-a';
      let terminalCwd = '/work/old-a';
      let workspaces: WorkspaceDirectoryEntry[] = [];
      let sessions: PersistentChatSession[] = [
        {
          sessionId: 'session-a',
          title: 'Session A',
          pinned: false,
          archived: false,
          workspacePath: '/work/old-a',
          workspaceLabel: 'old-a',
          agentId: 'osmat',
          strengthProfile: 'auto',
          modelId: 'gpt-5',
          effort: '',
          harnessMode: 'classic',
          executionPlane: 'server-hub',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          entries: [],
          todos: [],
        },
        {
          sessionId: 'session-b',
          title: 'Session B',
          pinned: false,
          archived: false,
          workspacePath: '/work/proj-b',
          workspaceLabel: 'proj-b',
          agentId: 'osmat',
          strengthProfile: 'auto',
          modelId: 'gpt-5',
          effort: '',
          harnessMode: 'classic',
          executionPlane: 'server-hub',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          entries: [],
          todos: [],
        },
      ];

      const selectWorkspaceSeqRef = { current: 0 };
      const activeSessionIdRef = { current: 'session-a' };
      const workspaceExplicitlyClearedRef = { current: false };
      const setSelectedWorkspacePathState = vi.fn((next: string | ((prev: string) => string)) => {
        selectedWorkspacePath = typeof next === 'function' ? next(selectedWorkspacePath) : next;
      });
      const setTerminalCwd = vi.fn((next: string | ((prev: string) => string)) => {
        terminalCwd = typeof next === 'function' ? next(terminalCwd) : next;
      });
      const setWorkspaces = vi.fn((next: WorkspaceDirectoryEntry[] | ((prev: WorkspaceDirectoryEntry[]) => WorkspaceDirectoryEntry[])) => {
        workspaces = typeof next === 'function' ? next(workspaces) : next;
      });
      const setSessions = vi.fn((next: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
        sessions = typeof next === 'function' ? next(sessions) : next;
      });
      const pushToast = vi.fn();

      type SelectWorkspaceResult = {
        ok: boolean;
        created?: boolean;
        workspace?: WorkspaceDirectoryEntry;
        workspaces?: WorkspaceDirectoryEntry[];
        error?: string;
      };
      let resolveSelect!: (value: SelectWorkspaceResult) => void;
      const selectWorkspaceApi = vi.fn(
        () => new Promise<SelectWorkspaceResult>((resolveFn) => { resolveSelect = resolveFn; }),
      );
      const updateSessionApi = vi.fn(async (sessionId: string, patch: Partial<PersistentChatSession>) => {
        const found = sessions.find((s) => s.sessionId === sessionId);
        return found ? { ...found, ...patch } : null;
      });

      const pending = executeSelectWorkspacePath({
        path: '/work/proj-a',
        selectWorkspaceSeqRef,
        activeSessionIdRef,
        workspaceExplicitlyClearedRef,
        setSelectedWorkspacePathState,
        setTerminalCwd,
        setWorkspaces,
        setSessions,
        pushToast,
        selectWorkspaceApi,
        updateSessionApi,
      });

      // User switches to session-b before selectProductWorkspace resolves
      activeSessionIdRef.current = 'session-b';
      selectedWorkspacePath = '/work/proj-b';
      terminalCwd = '/work/proj-b';
      workspaceExplicitlyClearedRef.current = true;
      storageMap.set(wsKey, '/work/proj-b');

      const wsEntryA: WorkspaceDirectoryEntry = {
        id: 'ws-a',
        path: '/work/proj-a',
        label: 'proj-a',
        exists: true,
      };
      resolveSelect({ ok: true, created: false, workspace: wsEntryA, workspaces: [wsEntryA] });

      const result = await pending;
      expect(result).toEqual({ ok: true });

      // Workspaces list and original target session-a ARE updated
      expect(workspaces).toEqual([wsEntryA]);
      expect(sessions.find((s) => s.sessionId === 'session-a')?.workspacePath).toBe('/work/proj-a');
      expect(sessions.find((s) => s.sessionId === 'session-a')?.workspaceLabel).toBe('proj-a');
      expect(sessions.find((s) => s.sessionId === 'session-b')?.workspacePath).toBe('/work/proj-b');
      expect(updateSessionApi).toHaveBeenCalledTimes(1);
      expect(updateSessionApi).toHaveBeenCalledWith('session-a', {
        workspacePath: '/work/proj-a',
        workspaceLabel: 'proj-a',
      });

      // Active session-b workspace state, terminalCwd, explicitlyClearedRef, and localStorage are NOT overwritten
      expect(setSelectedWorkspacePathState).not.toHaveBeenCalled();
      expect(setTerminalCwd).not.toHaveBeenCalled();
      expect(selectedWorkspacePath).toBe('/work/proj-b');
      expect(terminalCwd).toBe('/work/proj-b');
      expect(workspaceExplicitlyClearedRef.current).toBe(true);
      expect(storageMap.get(wsKey)).toBe('/work/proj-b');

      // Positive control: when staying on session-b, active workspace state IS updated
      const wsEntryB2: WorkspaceDirectoryEntry = {
        id: 'ws-b2',
        path: '/work/proj-b2',
        label: 'proj-b2',
        exists: true,
      };
      const sameSessionRes = await executeSelectWorkspacePath({
        path: '/work/proj-b2',
        selectWorkspaceSeqRef,
        activeSessionIdRef,
        workspaceExplicitlyClearedRef,
        setSelectedWorkspacePathState,
        setTerminalCwd,
        setWorkspaces,
        setSessions,
        pushToast,
        selectWorkspaceApi: vi.fn(async () => ({ ok: true, created: false, workspace: wsEntryB2, workspaces: [wsEntryB2, wsEntryA] })),
        updateSessionApi,
      });
      expect(sameSessionRes).toEqual({ ok: true });
      expect(selectedWorkspacePath).toBe('/work/proj-b2');
      expect(terminalCwd).toBe('/work/proj-b2');
      expect(workspaceExplicitlyClearedRef.current).toBe(false);
      expect(storageMap.get(wsKey)).toBe('/work/proj-b2');
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, 'window', {
          value: originalWindow,
          configurable: true,
          writable: true,
        });
      }
    }
  });
});
