import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import { buildConnectingSessionPlaceholder, stabilizeSessions } from '../src/state/agentHubDiff';
import { clearCachedRemoteSessionEvents, getCachedRemoteSessionEvents, migrateCachedRemoteSessionEvents, setCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import { enrichSessionsWithRunners } from '../src/lib/agenthubSessionTree';
import {
  applyConfirmedControlToSessions,
  resolveCodexControlView,
  resolveControlPhaseAfterCancel,
  resolveSessionControlTransition,
  sameProviderSessionId,
  syncControlPhaseForSession,
  workstationRestartNotice,
} from '../src/lib/codexControlView';
import { AgentHubControlStrip } from '../src/components/AgentHubControlStrip';
import { idleCodexBinding, releaseSessionControl, takeOverIdleCodex } from '../src/lib/codexTakeover';
import { formatRemoteErrorCode, type RemoteRunnerInfo, type RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { useAgentHubActions } from '../src/state/useAgentHubActions';
import { createTimerBag } from '../src/state/ephemeralStores';
import { migrateStagedAttachmentsMap, remoteQueuePath } from '../src/state/useRemotePromptQueue';
import {
  createIdempotencyGuard,
  migrateSessionDraft,
  readSessionDraft,
  writeSessionDraft,
} from '../src/utils/experienceContinuity';

const id = '01234567-1234-4321-9123-123456789abc';
const session: RemoteSessionInfo = {
  runnerId: 'pc', hubSessionId: 'hub', hostGeneration: 'g', title: 'Review', agent: 'codex',
  workspacePath: 'ws-test-0123456789abcdef', providerSessionId: id, online: true,
  executionState: 'idle', controlConnected: false, currentTurnId: null,
};
const candidate = {
  provider: 'codex', providerSessionId: id, executionState: 'idle', desktopActive: false,
  workspacePath: session.workspacePath, title: session.title,
};
const runner: RemoteRunnerInfo = {
  id: 'pc', online: true, hostGeneration: 'g', candidates: [candidate],
  workspaces: [session.workspacePath], workspaceLabels: {}, remoteFsSupported: true,
};
const binding = {
  hub_session_id: 'hub', provider_session_id: id, workspace_path: session.workspacePath, host_generation: 'g',
  execution_state: 'idle', control_connected: true, current_turn_id: null,
};
const snapshot = (execution = 'unknown', active = false) => Response.json({
  runners: [{ runner_id: 'pc', online: true, hello: {
    host_generation: 'g', discovery: { candidates: [{
      provider_session_id: id, provider: 'codex', desktop_active: active, execution_state: 'idle',
    }] },
  } }],
  sessions: [{ runner_id: 'pc', provider: 'codex', online: true,
    binding: { ...binding, execution_state: execution, control_connected: false } }],
});

describe('Codex handoff', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    clearCachedRemoteSessionEvents();
  });

  it.each(['running', 'awaiting_permission', 'awaiting_input', 'unknown', 'releasing_control'])(
    'blocks %s even with an idle candidate and no turn id', state => {
      const busy = { ...session, executionState: state };
      expect(idleCodexBinding(busy, runner, [busy])).toBeUndefined();
      expect(idleCodexBinding(session, runner, [{ ...busy, hubSessionId: 'second' }])).toBeUndefined();
    },
  );

  it('keeps a release in progress until closed and restores the action on an explicitly idle preview', () => {
    const releasing = { ...session, executionState: 'releasing_control' };
    const released = { ...session, executionState: 'unknown', bindingStateAtMs: 200 };
    const active = { ...runner, candidates: [{ ...candidate, desktopActive: true }] };
    expect(enrichSessionsWithRunners([releasing], [runner])[0]?.executionState).toBe('releasing_control');
    expect(enrichSessionsWithRunners([released], [runner])[0]?.executionState).toBe('idle');
    expect(enrichSessionsWithRunners([released], [active])[0]?.executionState).toBe('unknown');
  });

  it('does not undo a handoff when an earlier session read arrives late', () => {
    const acquired = stabilizeSessions([session], [{ ...session, controlConnected: true }], 200);
    expect(stabilizeSessions(acquired, [session], 100)).toBe(acquired);
    const releasing = { ...session, executionState: 'releasing_control' };
    const closed = { runnerId: runner.id, binding: { ...binding, control_connected: false, execution_state: 'unknown' } };
    const released = applyBindingUpdatesToSessions([releasing], [closed], [runner], 300);
    expect(stabilizeSessions(released, [releasing], 250)).toBe(released);
    expect(stabilizeSessions(released, acquired, 400)[0]?.controlConnected).toBe(true);
  });

  it('blocks stale snapshots, pending requests and contradictory desktop activity', () => {
    expect(idleCodexBinding(session, runner, [session], () => 1)).toBeUndefined();
    expect(idleCodexBinding(session, { ...runner, hostGeneration: 'next' }, [])).toBeUndefined();
    expect(idleCodexBinding(session, { ...runner, candidates: [{ ...candidate, desktopActive: true }] }, [])).toBeUndefined();
    expect(idleCodexBinding(session, { ...runner, candidates: [{ ...candidate, resumable: false }] }, [])).toBeUndefined();
    expect(idleCodexBinding(session, runner, [{ ...session, currentTurnId: 't' }])).toBeUndefined();
    expect(idleCodexBinding(session, runner, [{ ...session, controlConnected: true, hubSessionId: 'owner' }])?.hubSessionId)
      .toBe('owner');
  });

  it('rechecks live state after a busy writer and stops if approval is now needed', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValueOnce(snapshot())
      .mockResolvedValueOnce(Response.json({ error: 'native_writer_busy' }, { status: 400 }))
      .mockResolvedValueOnce(snapshot('awaiting_permission'));
    vi.stubGlobal('fetch', fetch);
    const waiting = vi.fn();
    const check = expect(takeOverIdleCodex(session, new AbortController().signal, waiting)).rejects.toThrow('空闲');
    await vi.advanceTimersByTimeAsync(5_000);
    await check;
    expect(waiting.mock.calls.flat()).toEqual(['acquiring', 'waiting']);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('cancels the retry when the user leaves the session', async () => {
    const stop = new AbortController();
    const fetch = vi.fn().mockResolvedValueOnce(snapshot())
      .mockResolvedValueOnce(Response.json({ error: 'native_writer_busy' }, { status: 400 }));
    vi.stubGlobal('fetch', fetch);
    await expect(takeOverIdleCodex(session, stop.signal, phase => { if (phase === 'waiting') stop.abort(); })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('checks uncached local discovery and rejects an active desktop without sending a command', async () => {
    const data = await snapshot('unknown', true).json();
    data.runners[0].local_direct = true;
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(data));
    vi.stubGlobal('fetch', fetch);
    await expect(takeOverIdleCodex(session, new AbortController().signal, vi.fn(), true)).rejects.toThrow('空闲');
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[0]).toContain('/sessions?osmat_local=live');
  });

  it('blocks a running sibling and reuses its existing idle control without detach or reconnect', async () => {
    const data = await snapshot().json();
    data.runners[0].local_direct = true;
    const owner = { ...binding, hub_session_id: 'owner', execution_state: 'running' };
    data.sessions.unshift({ ...data.sessions[0], binding: owner });
    const fetch = vi.fn(async () => Response.json(data));
    vi.stubGlobal('fetch', fetch);
    const attempt = () => takeOverIdleCodex(session, new AbortController().signal, vi.fn(), true);
    await expect(attempt()).rejects.toThrow('空闲');
    owner.execution_state = 'idle';
    await expect(attempt()).resolves.toMatchObject({ hubSessionId: 'owner', controlConnected: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/sessions?osmat_local=live'), expect.anything());
  });

  it.each(['accepted', 'rejected', 'stale', 'indeterminate'])('waits for a matching queued receipt (%s) without a second write', async status => {
    vi.useFakeTimers();
    const writes: Array<Record<string, unknown>> = [];
    let reads = 0;
    vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
      if (url.endsWith('/sessions')) return snapshot();
      if (options.method === 'POST') {
        const command = JSON.parse(String(options.body));
        writes.push(command);
        return Response.json({ status: 'queued', client_cmd_id: command.client_cmd_id }, { status: 202 });
      }
      reads++;
      const result = { binding: { ...binding, host_generation: status === 'stale' ? 'g2' : 'g' } };
      const receipt = { status: status === 'stale' ? 'accepted' : status, result,
        code: status === 'indeterminate' ? 'native_writer_busy' : null };
      return Response.json({ commands: [{ command: writes[0], receipt: reads === 1 ? null : receipt }] });
    });
    const pending = takeOverIdleCodex(session, new AbortController().signal, vi.fn());
    const check = status === 'accepted' ? expect(pending).resolves.toMatchObject({ hubSessionId: 'hub', controlConnected: true }) : expect(pending).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1_600);
    await check;
    expect(reads).toBe(2);
    expect(writes).toMatchObject([{ command: { action: 'connect', mode: 'take_control', provider_session_id: id } }]);
  });

  it('rechecks the desktop lock before retrying and never sends the failed prompt', async () => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const progress = vi.fn();
    vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
      if (url.endsWith('/sessions')) return snapshot();
      const { client_cmd_id, command } = JSON.parse(String(options.body));
      writes.push(command.action);
      if (writes.length === 1) return Response.json({ error: 'native_writer_busy' }, { status: 409 });
      return Response.json({ receipt: { client_cmd_id, status: 'accepted', result: { binding } } });
    });
    const pending = takeOverIdleCodex(session, new AbortController().signal, progress);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toMatchObject({ controlConnected: true });
    expect(progress.mock.calls.flat()).toEqual(['acquiring', 'waiting']);
    expect(writes).toEqual(['connect', 'connect']);
  });

  it.each(['released', 'rejected', 'stale', 'still-controlled'])('checks queued release through thread closure (%s)', async outcome => {
    vi.useFakeTimers();
    const progress = vi.fn();
    let command: { client_cmd_id: string; command: { action: string } };
    const writes: string[] = [];
    let reads = 0;
    vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
      if (options.method === 'POST') {
        command = JSON.parse(String(options.body));
        writes.push(command.command.action);
        return Response.json({ status: 'queued', client_cmd_id: command.client_cmd_id }, { status: 202 });
      }
      reads++;
      const releasing = { ...binding, control_connected: false, execution_state: 'releasing_control' };
      if (reads === 1) {
        const receipt = outcome === 'rejected' ? { status: 'rejected', code: 'session_busy_or_unknown' }
          : { status: 'accepted', result: { binding: releasing } };
        return Response.json({ commands: [{ command, receipt }] });
      }
      return Response.json({ binding: { ...releasing, host_generation: outcome === 'stale' ? 'next' : 'g',
        control_connected: outcome === 'still-controlled', execution_state: reads === 2 ? 'releasing_control' : 'unknown' } });
    });
    const pending = releaseSessionControl({ ...session, controlConnected: true }, new AbortController().signal, progress);
    const check = outcome === 'released' ? expect(pending).resolves.toMatchObject({ controlConnected: false, executionState: 'unknown' })
      : expect(pending).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(800);
    expect(progress.mock.calls.flat()).toEqual(outcome === 'rejected' ? ['queued'] : ['queued', 'settling']);
    await vi.advanceTimersByTimeAsync(3_000);
    await check;
    expect(writes).toEqual(['release_control']);
  });

  it('preserves incoming desktopActive after prior binding updates while fencing late snapshots', () => {
    const prev = [{ ...session, executionState: 'unknown', bindingStateAtMs: 200, desktopActive: false }];
    const activeIncoming = [{ ...session, executionState: 'unknown', desktopActive: true }];
    const staleIncoming = [{ ...session, executionState: 'idle', controlConnected: true, desktopActive: false }];
    expect(stabilizeSessions(prev, staleIncoming, 150)).toBe(prev);
    const updated = stabilizeSessions(prev, activeIncoming, 250);
    expect(updated[0]?.desktopActive).toBe(true);
    expect(updated[0]?.bindingStateAtMs).toBe(200);
  });

  it.each(['idle', 'completed', 'done', ''])(
    'settles post-release unknown preview to idle for desktop-inactive candidate state %j',
    (candState) => {
      const released = { ...session, executionState: 'unknown', bindingStateAtMs: 200, desktopActive: false };
      const candRunner = { ...runner, candidates: [{ ...candidate, executionState: candState, desktopActive: false }] };
      const enriched = enrichSessionsWithRunners([released], [candRunner])[0]!;
      expect(enriched.executionState).toBe('idle');
      expect(idleCodexBinding(enriched, candRunner, [enriched])?.hubSessionId).toBe('hub');
    },
  );

  it('preserves releasing phase during releasing_control and resets cleanly on session switch', () => {
    const key = `${session.runnerId}::${session.hubSessionId}`;
    const releasingSession = { ...session, controlConnected: false, executionState: 'releasing_control' };
    expect(syncControlPhaseForSession('releasing', key, releasingSession)).toBe('releasing');
    expect(syncControlPhaseForSession('releasing', key, { ...session, controlConnected: false, executionState: 'unknown' })).toBe('readonly');
    expect(syncControlPhaseForSession('acquiring', key, { ...session, controlConnected: false, executionState: 'idle' })).toBe('acquiring');
    expect(syncControlPhaseForSession('releasing', key, { ...session, hubSessionId: 'hub-2', controlConnected: true, executionState: 'idle' })).toBe('controlled');
    expect(syncControlPhaseForSession('releasing', key, { ...session, hubSessionId: 'hub-2', controlConnected: false, executionState: 'idle' })).toBe('readonly');
  });

  it('derives desktop-occupied status pill and post-release takeover in resolveCodexControlView', () => {
    const occupiedSession = { ...session, executionState: 'running', desktopActive: true, controlConnected: false };
    const occupiedRunner = { ...runner, candidates: [{ ...candidate, executionState: 'running', desktopActive: true }] };
    const occupiedView = resolveCodexControlView({
      session: occupiedSession, runner: occupiedRunner, sessions: [occupiedSession],
      controlPhase: 'readonly', browserOnline: true, fromCache: false, isEn: true,
      waiting: false, isRemoteRunning: true, releasing: false, hasQueued: false,
      hasPendingOptimisticPrompt: false, cmdBusy: false, controlPending: false,
      controlNotice: '', controlReleased: false,
    });
    expect(occupiedView).toEqual({
      desktopOccupied: true,
      canDeliverNow: false,
      canEnqueuePrompt: false,
      retryBlocked: true,
      canContinueStep: false,
      interventionsBlocked: true,
      writeBlockedReason: 'Active in Codex Desktop. Close or release it on desktop before sending.',
      slimStatusNote: 'Active in Codex Desktop',
      canRelease: false,
      canTakeoverIdleCodex: false,
      showContext: true,
    });

    const releasedIdle = enrichSessionsWithRunners(
      [{ ...session, executionState: 'unknown', bindingStateAtMs: 200, desktopActive: false }],
      [{ ...runner, candidates: [{ ...candidate, executionState: 'completed', desktopActive: false }] }],
    )[0]!;
    const takeoverView = resolveCodexControlView({
      session: releasedIdle, runner: { ...runner, candidates: [{ ...candidate, executionState: 'completed', desktopActive: false }] },
      sessions: [releasedIdle], controlPhase: 'readonly', browserOnline: true, fromCache: false, isEn: false,
      waiting: false, isRemoteRunning: false, releasing: false, hasQueued: false,
      hasPendingOptimisticPrompt: false, cmdBusy: false, controlPending: false,
      controlNotice: '', controlReleased: true,
    });
    expect(takeoverView).toEqual({
      desktopOccupied: false,
      canDeliverNow: true,
      canEnqueuePrompt: true,
      retryBlocked: false,
      canContinueStep: true,
      interventionsBlocked: false,
      writeBlockedReason: '',
      slimStatusNote: '',
      canRelease: false,
      canTakeoverIdleCodex: true,
      showContext: true,
    });
  });

  it('maps host_generation_mismatch to the same localized restart message as stale_host_generation', () => {
    expect(formatRemoteErrorCode('host_generation_mismatch')).toBe(formatRemoteErrorCode('stale_host_generation'));
    expect(formatRemoteErrorCode('host_generation_mismatch')).toContain('重启');
  });

  it('matches providerSessionId case-insensitively across preview candidates and receipts', async () => {
    const upperId = id.toUpperCase();
    const upperSession: RemoteSessionInfo = { ...session, providerSessionId: upperId };
    vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
      if (url.endsWith('/sessions')) {
        return Response.json({
          runners: [{ runner_id: 'pc', online: true, hello: {
            host_generation: 'g', discovery: { candidates: [{
              provider_session_id: id, provider: 'codex', desktop_active: false, execution_state: 'idle',
            }] },
          } }],
          sessions: [{ runner_id: 'pc', provider: 'codex', online: true,
            binding: { ...binding, provider_session_id: upperId, execution_state: 'unknown', control_connected: false } }],
        });
      }
      const { client_cmd_id } = JSON.parse(String(options.body));
      return Response.json({ receipt: { client_cmd_id, status: 'accepted', result: { binding: { ...binding, provider_session_id: id } } } });
    });
    await expect(takeOverIdleCodex(upperSession, new AbortController().signal, vi.fn())).resolves.toMatchObject({
      hubSessionId: 'hub', controlConnected: true,
    });
  });

  it('keeps waiting phase active during HTTP 202 retries after native_writer_busy', async () => {
    vi.useFakeTimers();
    const progress = vi.fn();
    let attempts = 0;
    let lastCommand: Record<string, unknown> | null = null;
    vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
      if (url.endsWith('/sessions')) return snapshot();
      if (options.method === 'POST') {
        attempts += 1;
        lastCommand = JSON.parse(String(options.body));
        if (attempts === 1) return Response.json({ error: 'native_writer_busy' }, { status: 409 });
        return Response.json({ status: 'queued', client_cmd_id: lastCommand?.client_cmd_id }, { status: 202 });
      }
      return Response.json({
        commands: [{ command: lastCommand, receipt: { status: 'accepted', result: { binding } } }],
      });
    });
    const pending = takeOverIdleCodex(session, new AbortController().signal, progress);
    await vi.advanceTimersByTimeAsync(5_800);
    await expect(pending).resolves.toMatchObject({ controlConnected: true });
    expect(progress.mock.calls.flat()).toEqual(['acquiring', 'waiting']);
  });

  it('converts non-abort polling rejections to localized Chinese errors while rethrowing AbortError', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')));
    await expect(takeOverIdleCodex(session, new AbortController().signal, vi.fn())).rejects.toThrow(/无法获取工作站状态/);

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({
        runners: [{ runner_id: 'pc', online: true, hello: { host_generation: 'g' } }],
        sessions: [{ runner_id: 'pc', provider: 'codex', online: true, binding: { ...binding, control_connected: false } }],
      }))
      .mockRejectedValueOnce(new TypeError('network down')));
    await expect(takeOverIdleCodex(session, new AbortController().signal, vi.fn())).rejects.toThrow(/无法获取工作站状态/);

    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
      if (url.endsWith('/sessions')) return snapshot();
      if (options.method === 'POST') {
        const { client_cmd_id } = JSON.parse(String(options.body));
        return Response.json({ status: 'queued', client_cmd_id }, { status: 202 });
      }
      throw new TypeError('socket closed');
    }));
    const queuedPoll = expect(takeOverIdleCodex(session, new AbortController().signal, vi.fn())).rejects.toThrow(/接管结果尚未确认/);
    await vi.advanceTimersByTimeAsync(800);
    await queuedPoll;

    vi.stubGlobal('fetch', vi.fn(async (_url: string, options: RequestInit) => {
      if (options.method === 'POST') {
        const { client_cmd_id } = JSON.parse(String(options.body));
        return Response.json({
          receipt: { client_cmd_id, status: 'accepted', result: { binding: { ...binding, control_connected: false, execution_state: 'releasing_control' } } },
        });
      }
      throw new TypeError('connection reset');
    }));
    const releasePoll = expect(releaseSessionControl({ ...session, controlConnected: true }, new AbortController().signal, vi.fn()))
      .rejects.toThrow(/尚未确认释放结果/);
    await vi.advanceTimersByTimeAsync(1_500);
    await releasePoll;

    const abortCtrl = new AbortController();
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(abortErr));
    await expect(takeOverIdleCodex(session, abortCtrl.signal, vi.fn())).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('blocks non-holder/releasing interrupt & releasing send, while preserving connecting-sent fast interrupt', async () => {
    const fetch = vi.fn(async () => Response.json({ receipt: { status: 'accepted', result: {} } }));
    vi.stubGlobal('fetch', fetch);
    const captureActions = (activeSession: RemoteSessionInfo, optimisticPrompts: Parameters<typeof useAgentHubActions>[0]['optimisticPrompts'] = []) => {
      let api!: ReturnType<typeof useAgentHubActions>;
      const Probe = () => {
        api = useAgentHubActions({
          runners: [runner],
          sessionsRef: { current: [activeSession] },
          navigationEpochRef: { current: 1 },
          activeSession,
          activeRunner: runner,
          canonicalItems: [],
          optimisticPrompts,
          setOptimisticPrompts: vi.fn(),
          setSessions: vi.fn(),
          setActiveTarget: vi.fn(),
          setControlPhase: vi.fn(),
          setGlobalApprovals: vi.fn(),
          setGlobalQuestions: vi.fn(),
          refreshSnapshot: vi.fn(async () => {}),
          refreshActiveHistory: vi.fn(async () => {}),
          idempotencyRef: { current: createIdempotencyGuard() },
          timersRef: { current: createTimerBag() },
          onToastRef: { current: vi.fn() },
        });
        return null;
      };
      renderToStaticMarkup(createElement(Probe));
      return api;
    };

    const nonHolder = captureActions({ ...session, controlConnected: false, desktopActive: true, executionState: 'unknown' });
    await expect(nonHolder.sendSessionCommand({ action: 'interrupt' }, '中断当前轮次')).resolves.toBe(false);

    const releasing = captureActions({ ...session, controlConnected: true, executionState: 'releasing_control' });
    await expect(releasing.sendSessionCommand({ action: 'interrupt' }, '中断当前轮次')).resolves.toBe(false);
    await expect(releasing.sendOptimisticPrompt('Continue from last step', { acquireControl: true })).resolves.toBe(false);
    expect(fetch).not.toHaveBeenCalled();

    const startingSent = captureActions(
      { ...session, controlConnected: false, executionState: 'connecting' },
      [{ id: 'opt_1', runnerId: 'pc', hubSessionId: 'hub', text: 'hi', createdAt: 1, status: 'sent' }],
    );
    await expect(startingSent.sendSessionCommand({ action: 'interrupt' }, '中断当前轮次')).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('migrates drafts and staged attachments once on sibling takeover without clobbering existing target drafts', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      location: { hostname: 'localhost', protocol: 'http:', origin: 'http://localhost', port: '', pathname: '/', href: 'http://localhost/' },
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, val: string) => { store.set(key, val); },
      },
    });
    const fromKey = 'ah:pc::hub';
    const toKey = 'ah:pc::owner';
    writeSessionDraft(fromKey, 'unsent sibling prompt');
    expect(migrateSessionDraft(fromKey, toKey)).toBe(true);
    expect(readSessionDraft(fromKey)).toBe('');
    expect(readSessionDraft(toKey)).toBe('unsent sibling prompt');

    writeSessionDraft(fromKey, 'older draft');
    writeSessionDraft(toKey, 'existing owner draft');
    expect(migrateSessionDraft(fromKey, toKey)).toBe(false);
    expect(readSessionDraft(toKey)).toBe('existing owner draft');
    expect(readSessionDraft(fromKey)).toBe('older draft');

    const ep = 'https://gw.example';
    const fromTarget = { runnerId: 'pc', hubSessionId: 'hub' };
    const toTarget = { runnerId: 'pc', hubSessionId: 'owner' };
    const fileA = { name: 'a.txt', media_type: 'text/plain', encoding: 'utf8' as const, data: 'hello' };
    const fromAttachKey = JSON.stringify([ep, remoteQueuePath(fromTarget)]);
    const toAttachKey = JSON.stringify([ep, remoteQueuePath(toTarget)]);
    const migrated = migrateStagedAttachmentsMap({ [fromAttachKey]: [fileA] }, ep, fromTarget, toTarget);
    expect(migrated[fromAttachKey]).toBeUndefined();
    expect(migrated[toAttachKey]).toEqual([fileA]);

    store.clear();
    const migrateAttachments = vi.fn();
    const data = await snapshot().json();
    data.runners[0].local_direct = true;
    data.sessions.unshift({ ...data.sessions[0], binding: { ...binding, hub_session_id: 'owner', execution_state: 'idle' } });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(data)));
    let api!: ReturnType<typeof useAgentHubActions>;
    const Probe = () => {
      api = useAgentHubActions({
        runners: [{ ...runner, localDirect: true }],
        sessionsRef: { current: [session] },
        navigationEpochRef: { current: 1 },
        activeSession: session,
        activeRunner: { ...runner, localDirect: true },
        canonicalItems: [],
        optimisticPrompts: [],
        setOptimisticPrompts: vi.fn(),
        setSessions: vi.fn(),
        setActiveTarget: vi.fn(),
        setControlPhase: vi.fn(),
        setGlobalApprovals: vi.fn(),
        setGlobalQuestions: vi.fn(),
        refreshSnapshot: vi.fn(async () => {}),
        refreshActiveHistory: vi.fn(async () => {}),
        idempotencyRef: { current: createIdempotencyGuard() },
        timersRef: { current: createTimerBag() },
        onToastRef: { current: vi.fn() },
        migrateAttachments,
      });
      return null;
    };
    renderToStaticMarkup(createElement(Probe));
    await expect(
      api.changeSessionControl('acquire', new AbortController().signal, vi.fn(), () => writeSessionDraft(fromKey, 'carry across takeover')),
    ).resolves.toBe('owner');
    expect(readSessionDraft(toKey)).toBe('carry across takeover');
    expect(readSessionDraft(fromKey)).toBe('');
    expect(migrateAttachments).toHaveBeenCalledTimes(1);
    expect(migrateAttachments).toHaveBeenCalledWith(fromTarget, toTarget);
  });

  it('preserves releasing phase when cancelling a release wait during releasing_control, while resetting cancelled acquire to readonly', async () => {
    const releasingSession: RemoteSessionInfo = { ...session, controlConnected: false, executionState: 'releasing_control' };
    const idleSession: RemoteSessionInfo = { ...session, controlConnected: false, executionState: 'idle' };
    const controlledSession: RemoteSessionInfo = { ...session, controlConnected: true, executionState: 'idle' };

    expect(resolveControlPhaseAfterCancel([releasingSession], 'pc', 'hub')).toBe('releasing');
    expect(resolveControlPhaseAfterCancel([idleSession], 'pc', 'hub')).toBe('readonly');
    expect(resolveControlPhaseAfterCancel([controlledSession], 'pc', 'hub')).toBe('controlled');
    expect(resolveControlPhaseAfterCancel([], 'pc', 'hub')).toBe('readonly');

    const runCancelled = async (mode: 'acquire' | 'release', active: RemoteSessionInfo, latestInRef: RemoteSessionInfo) => {
      const stop = new AbortController();
      const setControlPhase = vi.fn();
      vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
        if (options?.method === 'POST') {
          const { client_cmd_id } = JSON.parse(String(options.body));
          if (mode === 'release') {
            return Response.json({
              receipt: { client_cmd_id, status: 'accepted', result: { binding: { ...binding, control_connected: false, execution_state: 'releasing_control' } } },
            });
          }
          return Response.json({ error: 'native_writer_busy' }, { status: 409 });
        }
        return snapshot();
      });
      let api!: ReturnType<typeof useAgentHubActions>;
      const Probe = () => {
        api = useAgentHubActions({
          runners: [runner],
          sessionsRef: { current: [latestInRef] },
          navigationEpochRef: { current: 1 },
          activeSession: active,
          activeRunner: runner,
          canonicalItems: [],
          optimisticPrompts: [],
          setOptimisticPrompts: vi.fn(),
          setSessions: vi.fn(),
          setActiveTarget: vi.fn(),
          setControlPhase,
          setGlobalApprovals: vi.fn(),
          setGlobalQuestions: vi.fn(),
          refreshSnapshot: vi.fn(async () => {}),
          refreshActiveHistory: vi.fn(async () => {}),
          idempotencyRef: { current: createIdempotencyGuard() },
          timersRef: { current: createTimerBag() },
          onToastRef: { current: vi.fn() },
        });
        return null;
      };
      renderToStaticMarkup(createElement(Probe));
      await expect(
        api.changeSessionControl(mode, stop.signal, (phase) => {
          if (phase === 'settling' || phase === 'waiting') stop.abort();
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      return setControlPhase.mock.calls.map(([arg]) => arg);
    };

    const releaseCalls = await runCancelled('release', controlledSession, releasingSession);
    expect(releaseCalls.at(-1)).toBe('releasing');

    const acquireCalls = await runCancelled('acquire', idleSession, idleSession);
    expect(acquireCalls.at(-1)).toBe('readonly');
  });

  it('distinguishes generation-change restart notices from session-switch cleanup and preserves notice across same-render controlConnected changes', () => {
    const base = {
      runnerId: 'pc',
      hubSessionId: 'hub',
      providerSessionId: id,
      visible: true,
      generation: 'g1',
      controlConnected: true,
      currentTurnId: null,
      desktopActive: false,
    };

    expect(resolveSessionControlTransition(null, base, false)).toEqual({
      abortActive: false, clearProgress: false, notice: 'keep', clearReleased: false,
    });

    // Generation bump during active wait sets restart notice even when controlConnected flips on the same render.
    expect(resolveSessionControlTransition(
      base,
      { ...base, generation: 'g2', controlConnected: false },
      true,
    )).toEqual({
      abortActive: true, clearProgress: true, notice: 'restart', clearReleased: false,
    });

    // Generation bump while idle does not emit a spurious restart alert.
    expect(resolveSessionControlTransition(
      base,
      { ...base, generation: 'g2' },
      false,
    )).toEqual({
      abortActive: false, clearProgress: false, notice: 'keep', clearReleased: false,
    });

    // Session identity changes (runnerId, hubSessionId, providerSessionId, visible) abort & clear cleanly without leaking restart notices.
    for (const next of [
      { ...base, runnerId: 'pc-2', generation: 'g2' },
      { ...base, hubSessionId: 'hub-2', generation: 'g2' },
      { ...base, providerSessionId: '99999999-1234-4321-9123-123456789abc', generation: 'g2' },
      { ...base, visible: false, generation: 'g2' },
    ]) {
      expect(resolveSessionControlTransition(base, next, true)).toEqual({
        abortActive: true, clearProgress: true, notice: 'clear', clearReleased: true,
      });
    }

    // Case-only providerSessionId normalization on the same session is not treated as a session switch.
    expect(resolveSessionControlTransition(base, { ...base, providerSessionId: id.toUpperCase() }, true)).toEqual({
      abortActive: false, clearProgress: false, notice: 'keep', clearReleased: false,
    });

    const zhAlert = workstationRestartNotice(false);
    const enAlert = workstationRestartNotice(true);
    expect(zhAlert).toContain('工作站已重启');
    expect(enAlert).toContain('Workstation restarted');

    const htmlZh = renderToStaticMarkup(createElement(AgentHubControlStrip, {
      control: {
        start: async () => {},
        stop: () => {},
        pending: false,
        notice: zhAlert,
        label: null,
        writerStatus: '',
        released: false,
        stopLabel: '停止等待',
        takeoverLabel: '接管空闲会话',
      },
      canRelease: false,
      canAcquire: true,
      busy: false,
      statusNote: '',
      workspace: session.workspacePath,
      isEn: false,
      connected: false,
      offline: false,
    }));
    expect(htmlZh).toContain('role="alert"');
    expect(htmlZh).toContain('ah-control-error');
    expect(htmlZh).toContain(zhAlert);
  });

  it('applies optimistic control updates immediately when providerSessionId UUID casing differs', async () => {
    expect(sameProviderSessionId(id.toUpperCase(), ` ${id} `)).toBe(true);
    expect(sameProviderSessionId(undefined, '')).toBe(true);
    expect(sameProviderSessionId(id, 'other')).toBe(false);

    const upperSession: RemoteSessionInfo = { ...session, providerSessionId: id.toUpperCase(), desktopActive: true };
    const confirmed = {
      hubSessionId: 'hub',
      hostGeneration: 'g',
      providerSessionId: id.toLowerCase(),
      controlConnected: true,
      executionState: 'idle',
      currentTurnId: null,
    };
    const updated = applyConfirmedControlToSessions([upperSession], 'pc', confirmed, 12345);
    expect(updated[0]).toMatchObject({
      controlConnected: true,
      executionState: 'idle',
      currentTurnId: null,
      bindingStateAtMs: 12345,
      desktopActive: false,
    });

    const unchanged = [upperSession];
    expect(applyConfirmedControlToSessions(unchanged, 'pc', { ...confirmed, hostGeneration: 'g2' }, 12345)).toBe(unchanged);

    vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
      if (url.endsWith('/sessions')) return snapshot();
      const { client_cmd_id } = JSON.parse(String(options?.body));
      return Response.json({ receipt: { client_cmd_id, status: 'accepted', result: { binding: { ...binding, provider_session_id: id.toLowerCase() } } } });
    });

    let liveSessions: RemoteSessionInfo[] = [upperSession];
    const setSessions = vi.fn((updater: RemoteSessionInfo[] | ((prev: RemoteSessionInfo[]) => RemoteSessionInfo[])) => {
      liveSessions = typeof updater === 'function' ? updater(liveSessions) : updater;
    });
    let api!: ReturnType<typeof useAgentHubActions>;
    const Probe = () => {
      api = useAgentHubActions({
        runners: [runner],
        sessionsRef: { current: liveSessions },
        navigationEpochRef: { current: 1 },
        activeSession: upperSession,
        activeRunner: runner,
        canonicalItems: [],
        optimisticPrompts: [],
        setOptimisticPrompts: vi.fn(),
        setSessions,
        setActiveTarget: vi.fn(),
        setControlPhase: vi.fn(),
        setGlobalApprovals: vi.fn(),
        setGlobalQuestions: vi.fn(),
        refreshSnapshot: vi.fn(async () => {}),
        refreshActiveHistory: vi.fn(async () => {}),
        idempotencyRef: { current: createIdempotencyGuard() },
        timersRef: { current: createTimerBag() },
        onToastRef: { current: vi.fn() },
      });
      return null;
    };
    renderToStaticMarkup(createElement(Probe));
    await expect(api.changeSessionControl('acquire', new AbortController().signal, vi.fn())).resolves.toBe('hub');
    expect(liveSessions[0]).toMatchObject({
      controlConnected: true,
      executionState: 'idle',
      currentTurnId: null,
      desktopActive: false,
    });
    expect(typeof liveSessions[0]?.bindingStateAtMs).toBe('number');
  });

  it('enriches unknown preview siblings in takeOverIdleCodex while blocking busy, active, or stale siblings', async () => {
    const writes: string[] = [];
    const makeSnap = async (patch: Record<string, unknown>, desktopActive = false) => {
      const data = await snapshot('unknown', desktopActive).json();
      data.runners[0].local_direct = true;
      data.sessions.push({ ...data.sessions[0], binding: { ...binding, hub_session_id: 'hub-2', control_connected: false, ...patch } });
      return Response.json(data);
    };
    vi.stubGlobal('fetch', async (_url: string, options?: RequestInit) => {
      if (options?.method !== 'POST') return makeSnap({ execution_state: 'unknown' });
      const { client_cmd_id } = JSON.parse(String(options.body));
      writes.push(client_cmd_id);
      return Response.json({ receipt: { client_cmd_id, status: 'accepted', result: { binding } } });
    });
    const unknownSession = { ...session, executionState: 'unknown' };
    await expect(takeOverIdleCodex(unknownSession, new AbortController().signal, vi.fn(), true))
      .resolves.toMatchObject({ hubSessionId: 'hub', controlConnected: true, executionState: 'idle' });
    expect(writes).toHaveLength(1);
    for (const [bad, desktopActive] of [
      [{ execution_state: 'running' }, false], [{ execution_state: 'awaiting_permission' }, false], [{ execution_state: 'awaiting_input' }, false],
      [{ execution_state: 'releasing_control' }, false], [{ execution_state: 'idle', host_generation: 'g-old' }, false], [{ execution_state: 'unknown' }, true],
    ] as const) {
      vi.stubGlobal('fetch', vi.fn(() => makeSnap(bad, desktopActive)));
      await expect(takeOverIdleCodex(unknownSession, new AbortController().signal, vi.fn(), true)).rejects.toThrow('空闲');
    }
  });

  it('upserts confirmed sibling ownerId and migrates cached transcript events without placeholder flash', async () => {
    const ev = { seq: 1, runner_id: 'pc', hub_session_id: 'hub', ts: '2026-12-23T00:00:00Z', payload: { event: { type: 'user_message', text: 'hi' } } };
    setCachedRemoteSessionEvents('pc', 'hub', [ev], 1);
    const data = await snapshot().json();
    data.runners[0].local_direct = true;
    data.runners[0].hello.discovery.candidates[0].title = 'Review';
    data.sessions.unshift({ ...data.sessions[0], binding: { ...binding, hub_session_id: 'owner', execution_state: 'idle', control_connected: true } });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(data)));
    let liveSessions: RemoteSessionInfo[] = [session];
    const sessionsRef = { current: liveSessions };
    const localRunner = { ...runner, localDirect: true };
    const noop = vi.fn();
    let api!: ReturnType<typeof useAgentHubActions>;
    renderToStaticMarkup(createElement(() => {
      api = useAgentHubActions({
        runners: [localRunner], sessionsRef, navigationEpochRef: { current: 1 }, activeSession: session, activeRunner: localRunner,
        canonicalItems: [], optimisticPrompts: [], setOptimisticPrompts: noop, setActiveTarget: noop, setControlPhase: noop,
        setSessions: vi.fn((u) => { liveSessions = typeof u === 'function' ? u(liveSessions) : u; }),
        setGlobalApprovals: noop, setGlobalQuestions: noop, refreshSnapshot: async () => {}, refreshActiveHistory: async () => {},
        idempotencyRef: { current: createIdempotencyGuard() }, timersRef: { current: createTimerBag() }, onToastRef: { current: noop },
      });
      return null;
    }));
    await expect(api.changeSessionControl('acquire', new AbortController().signal, noop)).resolves.toBe('owner');
    const resolved = enrichSessionsWithRunners(liveSessions, [localRunner]).find(s => s.hubSessionId === 'owner')
      ?? buildConnectingSessionPlaceholder({ runnerId: 'pc', hubSessionId: 'owner' }, [localRunner]);
    expect(resolved).toMatchObject({ hubSessionId: 'owner', title: 'Review', controlConnected: true, providerSessionId: id, desktopActive: false });
    expect(sessionsRef.current.some(s => s.hubSessionId === 'owner' && s.controlConnected)).toBe(true);
    expect(getCachedRemoteSessionEvents('pc', 'owner')).toMatchObject({ events: [ev], fetchedAt: 0, cursorMeta: { lastPolledGlobalCursor: -1 } });
    expect(migrateCachedRemoteSessionEvents('pc', 'hub', 'owner')).toBe(false);
  });
});
