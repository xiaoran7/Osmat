import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubApprovalCard } from '../src/components/AgentHubApprovalCard';
import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { AgentHubComposerDock } from '../src/components/AgentHubComposerDock';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import { stabilizeSessions } from '../src/state/agentHubDiff';
import { enrichSessionsWithRunners } from '../src/lib/agenthubSessionTree';
import { resolveCodexControlView, syncControlPhaseForSession } from '../src/lib/codexControlView';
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

  it('blocks all remote writes on idle desktop-occupied and releasing Codex sessions while preserving composer draft', () => {
    const idleDesktopSession: RemoteSessionInfo = {
      ...session,
      executionState: 'idle',
      controlConnected: false,
      desktopActive: true,
    };
    const idleDesktopRunner: RemoteRunnerInfo = {
      ...runner,
      candidates: [{ ...candidate, executionState: 'idle', desktopActive: true }],
    };
    const gateZh = resolveCodexControlView({
      session: idleDesktopSession,
      runner: idleDesktopRunner,
      sessions: [idleDesktopSession],
      controlPhase: 'readonly',
      browserOnline: true,
      fromCache: false,
      isEn: false,
      waiting: false,
      isRemoteRunning: false,
      releasing: false,
      hasQueued: false,
      hasPendingOptimisticPrompt: false,
      cmdBusy: false,
      controlPending: false,
      controlNotice: '',
      controlReleased: false,
    });
    expect(gateZh).toMatchObject({
      desktopOccupied: true,
      canDeliverNow: false,
      canEnqueuePrompt: false,
      retryBlocked: true,
      canContinueStep: false,
      interventionsBlocked: true,
    });
    expect(gateZh.writeBlockedReason).toContain('Codex 桌面端');

    const releasingGate = resolveCodexControlView({
      session: { ...session, controlConnected: true, executionState: 'releasing_control' },
      runner,
      sessions: [{ ...session, controlConnected: true, executionState: 'releasing_control' }],
      controlPhase: 'releasing',
      browserOnline: true,
      fromCache: false,
      isEn: false,
      waiting: false,
      isRemoteRunning: false,
      releasing: true,
      hasQueued: false,
      hasPendingOptimisticPrompt: false,
      cmdBusy: false,
      controlPending: true,
      controlNotice: '',
      controlReleased: false,
    });
    expect(releasingGate).toMatchObject({
      desktopOccupied: false,
      canDeliverNow: false,
      canEnqueuePrompt: false,
      retryBlocked: true,
      canContinueStep: false,
      interventionsBlocked: true,
    });
    expect(releasingGate.writeBlockedReason).toContain('释放控制权');

    const composerHtml = renderToStaticMarkup(
      createElement(AgentHubComposer, {
        session: idleDesktopSession,
        runnerLabel: 'demo-pc',
        isMobile: false,
        isEn: false,
        isRemoteRunning: false,
        cmdBusy: false,
        controlPending: false,
        browserOnline: true,
        desktopOccupied: gateZh.desktopOccupied,
        canDeliverNow: gateZh.canDeliverNow,
        canEnqueuePrompt: gateZh.canEnqueuePrompt,
        writeBlockedReason: gateZh.writeBlockedReason,
        promptDraft: '保留未发送的草稿',
        queuedPrompt: '',
        attachments: [],
        setAttachments: () => {},
        onPromptDraftChange: () => {},
        onSubmitPrompt: async () => {},
        onInterrupt: () => {},
        onFlushQueuedNow: () => {},
        onEditQueued: () => {},
        onCancelQueued: () => {},
      }),
    );
    expect(composerHtml).toContain('保留未发送的草稿');
    expect(composerHtml).not.toMatch(/<textarea[^>]*\sdisabled\b/);
    expect(composerHtml).toMatch(/<button[^>]*class="remote-send-btn"[^>]*disabled=""/);
    expect(composerHtml).toContain('Codex 桌面端');

    const dockHtml = renderToStaticMarkup(
      createElement(AgentHubComposerDock, {
        agentHub: {
          queue: { items: [], attachments: [], busy: false, enqueue: vi.fn(), remove: vi.fn(), steer: vi.fn(), setAttachments: vi.fn() },
          activeItems: [],
          startingTurn: false,
          controlPhase: 'readonly',
          pushToast: vi.fn(),
        } as unknown as Parameters<typeof AgentHubComposerDock>[0]['agentHub'],
        session: idleDesktopSession,
        sessionScopeKey: 'ah:pc::hub',
        runnerLabel: 'demo-pc',
        modelOptions: [],
        codexGoal: false,
        canSendGoalNow: false,
        isMobile: false,
        isEn: false,
        isRemoteRunning: false,
        cmdBusy: false,
        controlPending: false,
        browserOnline: true,
        desktopOccupied: gateZh.desktopOccupied,
        canDeliverNow: gateZh.canDeliverNow,
        canEnqueuePrompt: gateZh.canEnqueuePrompt,
        writeBlockedReason: gateZh.writeBlockedReason,
        canSteer: false,
        syncDrafts: false,
        onDispatchPayload: vi.fn(async () => true),
      }),
    );
    expect(dockHtml).toContain('Codex 桌面端');
    expect(dockHtml).toMatch(/<button[^>]*class="remote-send-btn"[^>]*disabled=""/);
  });

  it('disables AgentHubApprovalCard actions while control.pending, releasing, or desktopOccupied is true and re-enables once idle and controlled', () => {
    const approval = {
      approvalId: 'ap_1',
      hubSessionId: 'hub',
      toolName: 'Bash',
      commandPreview: 'npm test',
      canApprove: true,
      canDecline: true,
    };
    const stubHub = {
      cmdBusy: false,
      browserOnline: true,
      resolvingIds: new Set<string>(),
      resolveApproval: vi.fn(async () => 'confirmed' as const),
      sendSessionCommand: vi.fn(async () => true),
      refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory: vi.fn(async () => {}),
    } as unknown as Parameters<typeof AgentHubApprovalCard>[0]['agentHub'];

    const baseInput = {
      session,
      runner,
      sessions: [session],
      controlPhase: 'readonly' as const,
      browserOnline: true,
      fromCache: false,
      isEn: false,
      waiting: true,
      isRemoteRunning: false,
      releasing: false,
      hasQueued: false,
      hasPendingOptimisticPrompt: false,
      cmdBusy: false,
      controlPending: false,
      controlNotice: '',
      controlReleased: false,
    };

    const pendingGate = resolveCodexControlView({ ...baseInput, controlPending: true });
    const releasingGate = resolveCodexControlView({ ...baseInput, releasing: true });
    const occupiedGate = resolveCodexControlView({
      ...baseInput,
      session: { ...session, desktopActive: true },
      runner: { ...runner, candidates: [{ ...candidate, desktopActive: true }] },
    });
    const controlledIdleGate = resolveCodexControlView({
      ...baseInput,
      session: { ...session, controlConnected: true, desktopActive: false },
      waiting: false,
    });

    for (const gate of [pendingGate, releasingGate, occupiedGate]) {
      expect(gate.interventionsBlocked).toBe(true);
      const blockedHtml = renderToStaticMarkup(
        createElement(AgentHubApprovalCard, {
          approval,
          session,
          agentHub: stubHub,
          isEn: false,
          busy: gate.interventionsBlocked,
        }),
      );
      expect(blockedHtml.match(/<button[^>]*disabled=""/g)?.length).toBe(2);
    }

    expect(controlledIdleGate.interventionsBlocked).toBe(false);
    const enabledHtml = renderToStaticMarkup(
      createElement(AgentHubApprovalCard, {
        approval,
        session: { ...session, controlConnected: true },
        agentHub: stubHub,
        isEn: false,
        busy: controlledIdleGate.interventionsBlocked,
      }),
    );
    expect(enabledHtml).not.toMatch(/<button[^>]*disabled=""/);
  });
});
