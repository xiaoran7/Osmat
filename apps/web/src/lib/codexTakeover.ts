import {
  dispatchRemoteCommand, fetchRemoteRunnerHello, fetchRemoteSessionDetail, fetchRemoteSessionsSnapshot,
  formatRemoteErrorCode, makeClientCmdId, type RemoteBinding, type RemoteRunnerInfo, type RemoteSessionInfo,
} from './agenthubRemoteClient';
import { buildTakeControlCommand, enrichSessionsWithRunners, isCodexNativeThreadId, isTerminalExecutionState } from './agenthubSessionTree';
import { isSettledReleaseBinding } from './codexControlView';

export function isIdleState(state?: string) {
  const value = state?.trim().toLowerCase() ?? '';
  return value === 'idle' || isTerminalExecutionState(value);
}

// A native thread has one live owner. Reuse its binding instead of dropping it and racing a second connect.
export function idleCodexBinding(
  session: RemoteSessionInfo, runner: RemoteRunnerInfo | null, sessions: readonly RemoteSessionInfo[],
  pending?: (runnerId: string, hubSessionId: string) => number,
) {
  const id = session.providerSessionId?.trim().toLowerCase();
  if (!id || !isCodexNativeThreadId(id, session.agent) || !runner?.online || runner.id !== session.runnerId ||
      !runner.hostGeneration || runner.codexSessionControl === false || runner.discoveryPending) return;
  const candidates = runner.candidates.filter(item => item.providerSessionId.toLowerCase() === id);
  if (!candidates.length || candidates.some(item => item.provider !== 'codex' || item.desktopActive ||
      item.resumable === false || item.archived ||
      !(isIdleState(item.executionState) || (item.desktopActive === false && !item.executionState?.trim())))) return;

  let owner: RemoteSessionInfo | undefined;
  for (const item of [session, ...sessions]) {
    if (item.runnerId !== runner.id || item.providerSessionId?.toLowerCase() !== id) continue;
    if (!item.online || item.hostGeneration !== runner.hostGeneration || !isIdleState(item.executionState) ||
        item.desktopActive || item.currentTurnId || pending?.(runner.id, item.hubSessionId) ||
        runner.pendingApprovals?.some(a => a.hubSessionId === item.hubSessionId) ||
        runner.pendingQuestions?.some(q => q.hubSessionId === item.hubSessionId)) return;
    if (item.controlConnected) {
      if (owner && owner.hubSessionId !== item.hubSessionId) return;
      owner = item;
    }
  }
  return owner ?? session;
}

function pause(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', cancel, { once: true });
  });
}

export type ControlProgress = 'checking' | 'acquiring' | 'queued' | 'waiting' | 'releasing' | 'settling';

function isAbortError(error: unknown, signal: AbortSignal) {
  return signal.aborted || (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError');
}

function sameBinding(binding: RemoteBinding, session: RemoteSessionInfo) {
  return binding.host_generation === session.hostGeneration && binding.hub_session_id === session.hubSessionId &&
    binding.provider_session_id?.trim().toLowerCase() === session.providerSessionId?.trim().toLowerCase();
}

async function controlCommand(
  session: RemoteSessionInfo, command: Record<string, unknown>, signal: AbortSignal, progress: (phase: ControlProgress) => void,
): Promise<{ binding: RemoteBinding; confirmedAt: number } | string> {
  const { runnerId, hubSessionId, hostGeneration } = session;
  const cmdId = makeClientCmdId();
  const response = await dispatchRemoteCommand(runnerId, hubSessionId, hostGeneration, command, cmdId, signal);
  signal.throwIfAborted();
  let receipt = response.data?.receipt;
  if (receipt && receipt.client_cmd_id !== cmdId) return 'command_outcome_unknown';
  if (!response.ok) return response.errorCode ?? 'command_outcome_unknown';
  if (response.status === 202) {
    // A queued command may still fail. Only poll its receipt, never resubmit while its result is unknown.
    const queued = response.data;
    if (queued?.status !== 'queued' || queued.client_cmd_id !== cmdId) return 'command_outcome_unknown';
    progress('queued');
    let missingCommandPolls = 0;
    for (;;) {
      await pause(800, signal);
      let detail;
      try {
        detail = await fetchRemoteSessionDetail(runnerId, hubSessionId, signal, true);
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        return 'command_outcome_unknown';
      }
      if (!detail.ok) return 'command_outcome_unknown';
      const liveBinding = detail.data?.binding;
      if (
        liveBinding === null ||
        (liveBinding && (liveBinding.hub_session_id !== hubSessionId || liveBinding.host_generation !== hostGeneration))
      ) {
        return 'command_outcome_unknown';
      }
      const match = detail.data?.commands?.find(({ command }) => command.client_cmd_id === cmdId);
      if (!match) {
        if (!liveBinding || ++missingCommandPolls >= 3) return 'command_outcome_unknown';
        continue;
      }
      missingCommandPolls = 0;
      if (match.command.host_generation !== hostGeneration || match.command.hub_session_id !== hubSessionId) {
        return 'command_outcome_unknown';
      }
      if (match.receipt) {
        receipt = { ...match.receipt, client_cmd_id: cmdId, code: match.receipt.code ?? undefined };
        break;
      }
    }
  }
  if (receipt?.status === 'rejected' || receipt?.status === 'failed') return receipt.code ?? 'command_rejected';
  if (receipt?.status !== 'accepted') return 'command_outcome_unknown';
  const binding = receipt.result?.binding;
  if (!binding || !sameBinding(binding, session)) return 'command_outcome_unknown';
  return { binding, confirmedAt: Date.now() };
}

export type ConfirmedControlSession = RemoteSessionInfo & { confirmedAt: number };

export async function releaseSessionControl(
  session: RemoteSessionInfo,
  signal: AbortSignal,
  progress: (phase: ControlProgress) => void,
  onIntermediateBinding?: (binding: ConfirmedControlSession) => void,
) {
  const unknown = '尚未确认释放结果，请刷新会话查看控制权';
  const result = await controlCommand(session, { action: 'release_control' }, signal, progress);
  if (typeof result === 'string') throw Error(result === 'command_outcome_unknown' ? unknown : formatRemoteErrorCode(result));
  let { binding, confirmedAt } = result;
  // Codex clears control_connected on unsubscribe, before the thread actually closes.
  if (binding.execution_state === 'releasing_control') {
    onIntermediateBinding?.({
      ...session,
      controlConnected: false,
      executionState: 'releasing_control',
      currentTurnId: binding.current_turn_id,
      confirmedAt,
    });
    progress('settling');
  }
  while (binding.execution_state === 'releasing_control') {
    await pause(1_500, signal);
    let detail;
    try {
      detail = await fetchRemoteSessionDetail(session.runnerId, session.hubSessionId, signal);
    } catch (err) {
      if (isAbortError(err, signal)) throw err;
      throw Error(unknown);
    }
    if (!detail.ok || !detail.data?.binding || !sameBinding(detail.data.binding, session)) throw Error(unknown);
    binding = detail.data.binding;
    confirmedAt = Date.now();
  }
  if (!isSettledReleaseBinding({
    controlConnected: binding.control_connected,
    executionState: binding.execution_state,
    currentTurnId: binding.current_turn_id,
  })) {
    throw Error(unknown);
  }
  return { ...session, controlConnected: false, executionState: binding.execution_state, currentTurnId: binding.current_turn_id, confirmedAt };
}

function isSettleablePreview(session: RemoteSessionInfo, runner: RemoteRunnerInfo): boolean {
  const pid = session.providerSessionId?.trim().toLowerCase();
  if (!pid || session.executionState !== 'unknown' || session.controlConnected ||
      session.currentTurnId !== null || session.desktopActive) return false;
  const candidate = runner.candidates.find(c => c.providerSessionId.trim().toLowerCase() === pid);
  return candidate?.desktopActive === false;
}

function enrichTakeoverSessions(
  sessions: readonly RemoteSessionInfo[],
  runner: RemoteRunnerInfo,
): RemoteSessionInfo[] {
  return enrichSessionsWithRunners(sessions, [runner]).map((item, idx) => {
    const raw = sessions[idx]!;
    if (isSettleablePreview(raw, runner)) return { ...item, online: raw.online && item.online };
    return {
      ...item,
      online: raw.online && item.online,
      executionState: raw.executionState,
      controlConnected: raw.controlConnected,
      currentTurnId: raw.currentTurnId,
      desktopActive: raw.desktopActive,
    };
  });
}

export async function readIdleCodex(target: RemoteSessionInfo, signal: AbortSignal, localDirect: boolean, unbound = false) {
  signal.throwIfAborted();
  const snapshotStartedAt = Date.now();
  let snapshot;
  try {
    snapshot = await fetchRemoteSessionsSnapshot(undefined, localDirect ? 'live' : false, signal);
  } catch (err) {
    if (isAbortError(err, signal)) throw err;
    throw Error('无法获取工作站状态，请检查网络或刷新后重试');
  }
  if (snapshot.gateway?.error === 'NETWORK_ERROR' || snapshot.gateway?.error === 'REQUEST_TIMEOUT') {
    throw Error('无法获取工作站状态，请检查网络或刷新后重试');
  }
  let runner = snapshot.runners.find(r => r.id === target.runnerId);
  if (!runner?.online || runner.hostGeneration !== target.hostGeneration) throw Error('工作站状态已变化，请刷新后重试');
  if (localDirect !== !!runner.localDirect) throw Error('工作站连接已变化，请刷新后重试');
  if (!localDirect && !runner.hasFullDiscovery) {
    let hello;
    try {
      hello = await fetchRemoteRunnerHello(runner.id, signal);
    } catch (err) {
      if (isAbortError(err, signal)) throw err;
      throw Error('无法获取工作站状态，请检查网络或刷新后重试');
    }
    if (!hello.ok && (hello.errorCode === 'NETWORK_ERROR' || hello.errorCode === 'REQUEST_TIMEOUT')) {
      throw Error('无法获取工作站状态，请检查网络或刷新后重试');
    }
    runner = hello.runner ?? undefined;
  }
  const matches = snapshot.sessions.filter(item => item.runnerId === target.runnerId &&
    item.providerSessionId?.trim().toLowerCase() === target.providerSessionId?.trim().toLowerCase());
  if (!runner || runner.hostGeneration !== target.hostGeneration) throw Error('无法确认当前会话，已停止接管');
  const enriched = enrichTakeoverSessions(matches, runner);
  let active = enriched.find(item => item.hubSessionId === target.hubSessionId);
  const allowUnboundSnapshot = !snapshot.gateway || (localDirect && snapshot.gateway.state === 'pending');
  if (unbound && !matches.length && allowUnboundSnapshot && runner.hasFullDiscovery && !snapshot.sessions.some(item =>
      item.runnerId === target.runnerId && item.hubSessionId === target.hubSessionId)) {
    const candidate = runner.candidates.find(item => item.providerSessionId.toLowerCase() === target.providerSessionId?.toLowerCase());
    if (candidate?.resumable && candidate.workspacePath && !candidate.parentProviderSessionId) {
      active = { ...target, workspacePath: candidate.workspacePath, executionState: 'idle', currentTurnId: null, controlConnected: false };
    }
  }
  if (!active) throw Error('无法确认当前会话，已停止接管');
  const binding = idleCodexBinding(active, runner, enriched.filter(item => item !== active));
  if (!binding) throw Error('无法确认会话空闲，已停止接管');
  signal.throwIfAborted();
  return { binding, runner, snapshotStartedAt };
}

export async function takeOverIdleCodex(
  target: RemoteSessionInfo, signal: AbortSignal, progress: (phase: ControlProgress) => void, localDirect = false,
) {
  let waiting = false;
  for (;;) {
    const { binding, runner, snapshotStartedAt } = await readIdleCodex(target, signal, localDirect);
    if (binding.controlConnected) return { ...binding, confirmedAt: snapshotStartedAt };
    if (!waiting) progress('acquiring');
    const result = await controlCommand(
      binding, buildTakeControlCommand(binding, runner), signal, phase => { if (!waiting) progress(phase); },
    );
    signal.throwIfAborted();
    if (typeof result !== 'string') {
      if (result.binding.control_connected && isIdleState(result.binding.execution_state) && !result.binding.current_turn_id) {
        return { ...binding, controlConnected: true, executionState: result.binding.execution_state, confirmedAt: result.confirmedAt };
      }
      throw Error('接管回执与空闲状态不符，请刷新会话查看控制权');
    }
    if (result === 'command_outcome_unknown') throw Error('接管结果尚未确认，请刷新会话查看控制权');
    if (result !== 'native_writer_busy') throw Error(formatRemoteErrorCode(result));
    progress('waiting');
    waiting = true;
    await pause(5_000, signal);
  }
}
