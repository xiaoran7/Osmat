import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';
import { submitRemoteWorkspaceLaunch } from '../src/lib/composerSubmitPreflight';
import { createTimerBag } from '../src/state/ephemeralStores';
import { useAgentHubActions, type UseAgentHubActionsParams } from '../src/state/useAgentHubActions';
import type { ComposerImageAttachment, QuotedSnippet } from '../src/types/product';
import { createIdempotencyGuard, readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';

function makeImage(id: string, name: string, sizeBytes: number, dataBase64: string): ComposerImageAttachment {
  return { id, name, mediaType: 'image/png', dataBase64, sizeBytes };
}

function makeQuote(): QuotedSnippet {
  return { id: 'q1', label: 'note', text: 'quoted snippet' };
}

function makeRunner(overrides?: Partial<RemoteRunnerInfo>): RemoteRunnerInfo {
  return {
    id: 'runner-1',
    online: true,
    hostGeneration: 'gen-1',
    deviceName: 'Workstation',
    availableAgents: [{ id: 'codex', label: 'Codex', kind: 'native', available: true, launchable: true }],
    workspaces: ['ws-demo-1'],
    workspaceLabels: { 'ws-demo-1': '/repo/demo' },
    remoteFsSupported: true,
    candidates: [],
    ...overrides,
  };
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installMemoryBrowserEnv(): void {
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
    removeItem: (k: string) => { storage.delete(k); },
    clear: () => { storage.clear(); },
  };
  vi.stubGlobal('window', {
    location: { origin: 'http://127.0.0.1:4390', hostname: '127.0.0.1', port: '4390', protocol: 'http:', pathname: '/', search: '', href: 'http://127.0.0.1:4390/' },
    localStorage,
  });
  vi.stubGlobal('localStorage', localStorage);
}

function setupRemoteWelcomeLaunch(runner: RemoteRunnerInfo) {
  installMemoryBrowserEnv();
  const navigationEpochRef = { current: 0 };
  const connectionEpochRef = { current: 1 };
  const onToast = vi.fn();
  const onOpenRemoteSession = vi.fn();
  const selectRemoteSession = vi.fn();
  const clearQuotes = vi.fn();
  const removeImageAttachment = vi.fn();
  const setComposerText = vi.fn();
  const params: UseAgentHubActionsParams = {
    runners: [runner], sessionsRef: { current: [] }, navigationEpochRef, connectionEpochRef, activeSession: null, activeRunner: null,
    canonicalItems: [], optimisticPrompts: [], setOptimisticPrompts: vi.fn(), setSessions: vi.fn(),
    setActiveTarget: vi.fn(), setControlPhase: vi.fn(), setGlobalApprovals: vi.fn(), setGlobalQuestions: vi.fn(),
    refreshSnapshot: vi.fn(async () => {}), refreshActiveHistory: vi.fn(async () => {}),
    idempotencyRef: { current: createIdempotencyGuard() }, timersRef: { current: createTimerBag() },
    onToastRef: { current: onToast },
  };
  let launchWorkspaceSession!: ReturnType<typeof useAgentHubActions>['launchWorkspaceSession'];
  renderToStaticMarkup(createElement(function Harness() {
    launchWorkspaceSession = useAgentHubActions(params).launchWorkspaceSession;
    return null;
  }));
  const composerTextRef = { current: 'launch remote task' };
  const draftScopeKeyRef = { current: 'local:welcome' };
  writeSessionDraft('local:welcome', 'launch remote task');
  const attachedImages = [makeImage('img1', 'a.png', 128, 'AQID'), makeImage('img2', 'b.png', 256, 'BAUG')];
  const submit = () => submitRemoteWorkspaceLaunch({
    activeRemoteLaunch: { runnerId: runner.id, workspacePath: 'ws-demo-1', label: 'Project' },
    activeRemoteAgentId: 'codex',
    agentHub: { configured: true, runners: [runner], launchWorkspaceSession, selectRemoteSession } as never,
    desktop: false, isEn: false,
    store: { quotes: [makeQuote()], pushToast: onToast, setComposerText, clearQuotes, removeImageAttachment },
    composerText: 'launch remote task', composerTextRef, draftScopeKey: 'local:welcome', draftScopeKeyRef,
    attachedImages, remoteModelId: '', effectiveRemoteEffort: '', remotePermissionMode: 'auto',
    launchingRemoteRef: { current: false }, setLaunchingRemote: vi.fn(), setOpenMenu: vi.fn(), onOpenRemoteSession,
  });
  return {
    submit, navigationEpochRef, connectionEpochRef, draftScopeKeyRef, onOpenRemoteSession, selectRemoteSession,
    composerTextRef, clearQuotes, removeImageAttachment, setComposerText, onToast,
  };
}

describe('Remote Welcome launch cleanup & stale connection draft protection', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('clears Welcome draft, quotes, and images once when connectInitialPrompt is false and user switches to local session mid-connect', async () => {
    const dispatchedActions: string[] = [];
    let resolveConnect!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { command?: { action?: string } };
      const action = body.command?.action ?? '';
      dispatchedActions.push(action);
      if (action === 'connect') return new Promise<Response>((resolve) => { resolveConnect = resolve; });
      return Promise.resolve(makeJsonResponse({ receipt: { status: 'accepted' } }));
    }));

    const h = setupRemoteWelcomeLaunch(makeRunner({ connectInitialPrompt: false }));
    h.submit();
    await vi.waitFor(() => expect(dispatchedActions).toEqual(['connect']));

    h.navigationEpochRef.current += 1;
    h.draftScopeKeyRef.current = 'local:sess-2';
    h.composerTextRef.current = 'draft in local session 2';
    writeSessionDraft('local:sess-2', 'draft in local session 2');
    resolveConnect(makeJsonResponse({ receipt: { status: 'accepted' } }));
    await vi.waitFor(() => expect(dispatchedActions).toEqual(['connect', 'send_prompt']));

    expect(h.onOpenRemoteSession).not.toHaveBeenCalled();
    expect(h.selectRemoteSession).not.toHaveBeenCalled();
    expect(readSessionDraft('local:welcome')).toBe('');
    expect(h.composerTextRef.current).toBe('draft in local session 2');
    expect(readSessionDraft('local:sess-2')).toBe('draft in local session 2');
    expect(h.setComposerText).not.toHaveBeenCalled();
    expect(h.clearQuotes).toHaveBeenCalledTimes(1);
    expect(h.clearQuotes).toHaveBeenCalledWith('');
    expect(h.removeImageAttachment.mock.calls).toEqual([['img1'], ['img2']]);
  });

  it('prevents stale connection callback from clearing new session draft when connection epoch advances mid-connect', async () => {
    let resolveConnect!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveConnect = resolve; })));

    const h = setupRemoteWelcomeLaunch(makeRunner({ connectInitialPrompt: true }));
    h.submit();
    await vi.waitFor(() => expect(resolveConnect).toBeTypeOf('function'));

    h.connectionEpochRef.current += 1;
    h.draftScopeKeyRef.current = 'local:welcome';
    h.composerTextRef.current = 'launch remote task';
    writeSessionDraft('local:welcome', 'launch remote task');
    resolveConnect(makeJsonResponse({ receipt: { status: 'accepted' } }));
    await Promise.resolve();
    await Promise.resolve();

    expect(h.composerTextRef.current).toBe('launch remote task');
    expect(readSessionDraft('local:welcome')).toBe('launch remote task');
    expect(h.setComposerText).not.toHaveBeenCalled();
    expect(h.clearQuotes).not.toHaveBeenCalled();
    expect(h.removeImageAttachment).not.toHaveBeenCalled();
  });

  it('keeps Welcome draft, quotes, and images intact when connect fails before send_prompt dispatches', async () => {
    const dispatchedActions: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { command?: { action?: string } };
      dispatchedActions.push(body.command?.action ?? '');
      return makeJsonResponse({ error: 'runner_offline', message: '工作站离线' }, 400);
    }));

    const h = setupRemoteWelcomeLaunch(makeRunner({ connectInitialPrompt: false }));
    h.submit();
    await vi.waitFor(() => expect(h.onToast).toHaveBeenCalled());

    expect(dispatchedActions).toEqual(['connect']);
    expect(h.onOpenRemoteSession).not.toHaveBeenCalled();
    expect(h.composerTextRef.current).toBe('launch remote task');
    expect(readSessionDraft('local:welcome')).toBe('launch remote task');
    expect(h.setComposerText).not.toHaveBeenCalled();
    expect(h.clearQuotes).not.toHaveBeenCalled();
    expect(h.removeImageAttachment).not.toHaveBeenCalled();
  });

  it('clears Welcome draft, quotes, and images once without double removal when connectInitialPrompt is true (openedEarly)', async () => {
    let resolveConnect!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveConnect = resolve; })));

    const h = setupRemoteWelcomeLaunch(makeRunner({ connectInitialPrompt: true }));
    h.submit();
    await vi.waitFor(() => expect(h.onOpenRemoteSession).toHaveBeenCalledTimes(1));

    expect(h.clearQuotes).not.toHaveBeenCalled();
    expect(h.removeImageAttachment).not.toHaveBeenCalled();

    resolveConnect(makeJsonResponse({ receipt: { status: 'accepted' } }));
    await vi.waitFor(() => expect(h.clearQuotes).toHaveBeenCalledTimes(1));

    expect(h.onOpenRemoteSession).toHaveBeenCalledTimes(1);
    expect(h.composerTextRef.current).toBe('');
    expect(readSessionDraft('local:welcome')).toBe('');
    expect(h.setComposerText).toHaveBeenCalledTimes(1);
    expect(h.clearQuotes).toHaveBeenCalledTimes(1);
    expect(h.removeImageAttachment).toHaveBeenCalledTimes(2);
  });
});
