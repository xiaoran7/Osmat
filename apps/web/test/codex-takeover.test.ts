import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import { stabilizeSessions } from '../src/state/agentHubDiff';
import { enrichSessionsWithRunners } from '../src/lib/agenthubSessionTree';
import { idleCodexBinding, releaseSessionControl, takeOverIdleCodex } from '../src/lib/codexTakeover';
import { formatRemoteErrorCode, type RemoteRunnerInfo, type RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';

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
    // 1. Snapshot fetch rejection in takeOverIdleCodex
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')));
    await expect(takeOverIdleCodex(session, new AbortController().signal, vi.fn())).rejects.toThrow(/无法获取工作站状态/);

    // 2. Hello fetch rejection in takeOverIdleCodex
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({
        runners: [{ runner_id: 'pc', online: true, hello: { host_generation: 'g' } }],
        sessions: [{ runner_id: 'pc', provider: 'codex', online: true, binding: { ...binding, control_connected: false } }],
      }))
      .mockRejectedValueOnce(new TypeError('network down')));
    await expect(takeOverIdleCodex(session, new AbortController().signal, vi.fn())).rejects.toThrow(/无法获取工作站状态/);

    // 3. Queued 202 poll rejection in controlCommand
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

    // 4. Settling poll rejection in releaseSessionControl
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

    // 5. AbortError must be rethrown immediately
    const abortCtrl = new AbortController();
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(abortErr));
    await expect(takeOverIdleCodex(session, abortCtrl.signal, vi.fn())).rejects.toMatchObject({ name: 'AbortError' });
  });
});
