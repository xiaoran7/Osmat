import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { dispatchRemoteCommand } from '../src/lib/agenthubRemoteClient';
import { deriveAgentHubSessionStatus } from '../src/lib/agenthubSessionTree';
import {
  applyDispatchOutcomeToOptimisticPrompt,
  executeUnknownOutcomeRetry,
} from '../src/lib/remoteCommandRetry';
import { reconcileUnknownCandidateConnect } from '../src/lib/remoteCandidateConnect';
import {
  buildConnectingSessionPlaceholder,
  includePendingLaunches,
  type AgentHubGlobalStore,
} from '../src/state/agentHubDiff';
import { isAcceptedReceiptForTarget, shouldWaitForInitialSnapshot } from '../src/state/agentHubHistory';
import {
  applyBindingUpdatesToSessions,
  applyPromptReceipt,
  mergeOptimisticTranscript,
  pruneReconciledOptimisticPrompts,
  type OptimisticRemotePrompt,
} from '../src/state/agentHubFsm';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import { AgentHubMainStage } from '../src/components/AgentHubMainStage';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';

const baseRunner: RemoteRunnerInfo = {
  id: 'pc-1',
  online: true,
  hostGeneration: 'gen-1',
  deviceName: 'Workstation',
  workspaces: ['ws-demo-0123456789abcdef'],
  workspaceLabels: { 'ws-demo-0123456789abcdef': 'D:/Work' },
  remoteFsSupported: true,
  candidates: [],
};

describe('Remote connecting stall & workstation receipt convergence', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('distinguishes not_delivered, indeterminate, executed, and failed semantics in dispatchRemoteCommand', async () => {
    // 1) Offline -> not_delivered (must NOT misclassify as command_outcome_unknown)
    vi.stubGlobal('navigator', { onLine: false });
    const fetchSpy = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    vi.stubGlobal('fetch', fetchSpy);
    const offlineRes = await dispatchRemoteCommand('pc-1', 'hub-1', 'gen-1', { action: 'send_prompt', text: '离线测试' }, 'cmd-off-1');
    expect(offlineRes).toMatchObject({
      ok: false,
      errorCode: 'network_offline',
      outcome: 'not_delivered',
      clientCmdId: 'cmd-off-1',
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2) Online + explicit 503 runner_offline -> not_delivered (preserve runner_offline, do NOT overwrite with command_outcome_unknown)
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('fetch', async () => Response.json({ error: 'runner_offline', message: 'runner_offline' }, { status: 503 }));
    const runnerOfflineRes = await dispatchRemoteCommand('pc-1', 'hub-1', 'gen-1', { action: 'send_prompt', text: '工作站离线' }, 'cmd-off-2');
    expect(runnerOfflineRes).toMatchObject({
      ok: false,
      status: 503,
      errorCode: 'runner_offline',
      outcome: 'not_delivered',
      clientCmdId: 'cmd-off-2',
    });

    // 3) Online + HTTP 408 / 502 / 504 -> indeterminate (command_outcome_unknown) with original clientCmdId
    for (const status of [408, 500, 502, 504]) {
      vi.stubGlobal('fetch', async () => Response.json({ error: `HTTP_${status}` }, { status }));
      const res = await dispatchRemoteCommand('pc-1', 'hub-1', 'gen-1', { action: 'send_prompt', text: '超时' }, `cmd-http-${status}`);
      expect(res).toMatchObject({
        ok: false,
        status,
        errorCode: 'command_outcome_unknown',
        outcome: 'indeterminate',
        clientCmdId: `cmd-http-${status}`,
      });
    }

    // 4) Online + HTTP 200 indeterminate receipt -> ok: false, outcome: indeterminate (never ok: true)
    vi.stubGlobal('fetch', async () => Response.json({
      ok: false,
      error: 'indeterminate',
      indeterminate: true,
      receipt: { client_cmd_id: 'cmd-ind-1', status: 'indeterminate', code: 'host_lost' },
    }));
    const indRes = await dispatchRemoteCommand('pc-1', 'hub-1', 'gen-1', { action: 'send_prompt', text: '未知' }, 'cmd-ind-1');
    expect(indRes).toMatchObject({
      ok: false,
      errorCode: 'indeterminate',
      outcome: 'indeterminate',
      clientCmdId: 'cmd-ind-1',
    });

    // 5) Online + accepted receipt -> executed
    vi.stubGlobal('fetch', async () => Response.json({
      receipt: { client_cmd_id: 'cmd-ok-1', status: 'accepted', result: { turn: { id: 'turn-1' } } },
    }));
    const okRes = await dispatchRemoteCommand('pc-1', 'hub-1', 'gen-1', { action: 'send_prompt', text: '正常' }, 'cmd-ok-1');
    expect(okRes).toMatchObject({
      ok: true,
      outcome: 'executed',
      clientCmdId: 'cmd-ok-1',
    });

    // 6) Online + explicit 400 / 501 / rejected receipt -> failed
    vi.stubGlobal('fetch', async () => Response.json({ error: 'unsupported_host_rpc_action' }, { status: 501 }));
    const notImplRes = await dispatchRemoteCommand('pc-1', 'hub-1', 'gen-1', { action: 'send_prompt', text: '不支持' }, 'cmd-501');
    expect(notImplRes).toMatchObject({
      ok: false,
      status: 501,
      errorCode: 'unsupported_host_rpc_action',
      outcome: 'failed',
      clientCmdId: 'cmd-501',
    });
  });

  it('distinguishes pre-send offline from post-POST mid-flight offline, abort, timeout, and receipt ID mismatch', async () => {
    // Group A: Pre-send offline -> fetch never issued -> not_delivered
    const navState = { onLine: false };
    vi.stubGlobal('navigator', navState);
    const preOfflineFetch = vi.fn(async () => Response.json({ receipt: { status: 'accepted' } }));
    vi.stubGlobal('fetch', preOfflineFetch);
    const preOfflineRes = await dispatchRemoteCommand('pc-1', 'hub-1', 'gen-1', { action: 'send_prompt', text: '发送前离线' }, 'cmd-pre-off');
    expect(preOfflineFetch).not.toHaveBeenCalled();
    expect(preOfflineRes).toMatchObject({
      ok: false,
      status: 0,
      errorCode: 'network_offline',
      outcome: 'not_delivered',
      clientCmdId: 'cmd-pre-off',
    });

    // Group A2: Pre-send already-aborted signal -> fetch never issued -> not_delivered
    navState.onLine = true;
    const preAbortedController = new AbortController();
    preAbortedController.abort();
    const preAbortedFetch = vi.fn(async () => Response.json({ receipt: { status: 'accepted' } }));
    vi.stubGlobal('fetch', preAbortedFetch);
    const preAbortedRes = await dispatchRemoteCommand('pc-1', 'hub-1', 'gen-1', { action: 'send_prompt', text: '发送前已取消' }, 'cmd-pre-abort', preAbortedController.signal);
    expect(preAbortedFetch).not.toHaveBeenCalled();
    expect(preAbortedRes).toMatchObject({
      ok: false,
      status: 0,
      errorCode: 'request_aborted',
      outcome: 'not_delivered',
      clientCmdId: 'cmd-pre-abort',
    });

    // Group B1: Post-POST mid-flight offline -> fetch already issued -> MUST be indeterminate (ok: false, keep clientCmdId)
    navState.onLine = true;
    const midOfflineFetch = vi.fn(async () => {
      navState.onLine = false;
      throw new TypeError('Failed to fetch');
    });
    vi.stubGlobal('fetch', midOfflineFetch);
    const midOfflineRes = await dispatchRemoteCommand('pc-1', 'hub-1', 'gen-1', { action: 'send_prompt', text: '中途断网' }, 'cmd-mid-off');
    expect(midOfflineFetch).toHaveBeenCalledTimes(1);
    expect(midOfflineRes).toMatchObject({
      ok: false,
      status: 0,
      errorCode: 'command_outcome_unknown',
      outcome: 'indeterminate',
      clientCmdId: 'cmd-mid-off',
    });

    // Group B2: Post-POST mid-flight abort -> fetch already issued -> MUST be indeterminate (ok: false, keep clientCmdId)
    navState.onLine = true;
    const controller = new AbortController();
    const midAbortFetch = vi.fn(async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    });
    vi.stubGlobal('fetch', midAbortFetch);
    const midAbortRes = await dispatchRemoteCommand('pc-1', 'hub-1', 'gen-1', { action: 'send_prompt', text: '中途取消' }, 'cmd-mid-abort', controller.signal);
    expect(midAbortFetch).toHaveBeenCalledTimes(1);
    expect(midAbortRes).toMatchObject({
      ok: false,
      status: 0,
      errorCode: 'command_outcome_unknown',
      outcome: 'indeterminate',
      clientCmdId: 'cmd-mid-abort',
    });

    // Group B3: Post-POST timeout -> fetch rejects with TimeoutError -> MUST be indeterminate (ok: false, keep clientCmdId)
    const timeoutFetch = vi.fn(async () => {
      throw new DOMException('The operation timed out', 'TimeoutError');
    });
    vi.stubGlobal('fetch', timeoutFetch);
    const timeoutRes = await dispatchRemoteCommand('pc-1', 'hub-1', 'gen-1', { action: 'send_prompt', text: '请求超时' }, 'cmd-timeout');
    expect(timeoutFetch).toHaveBeenCalledTimes(1);
    expect(timeoutRes).toMatchObject({
      ok: false,
      status: 0,
      errorCode: 'command_outcome_unknown',
      outcome: 'indeterminate',
      clientCmdId: 'cmd-timeout',
    });

    // Group B4: Receipt / payload client_cmd_id mismatch -> MUST be indeterminate (ok: false, never executed, keep original clientCmdId)
    vi.stubGlobal('fetch', async () => Response.json({
      receipt: { client_cmd_id: 'cmd-other-999', status: 'accepted', result: { turn: { id: 'turn-other' } } },
    }));
    const receiptMismatchRes = await dispatchRemoteCommand('pc-1', 'hub-1', 'gen-1', { action: 'send_prompt', text: '回执ID不匹配' }, 'cmd-orig-1');
    expect(receiptMismatchRes).toMatchObject({
      ok: false,
      status: 200,
      data: null,
      errorCode: 'command_outcome_unknown',
      outcome: 'indeterminate',
      clientCmdId: 'cmd-orig-1',
    });

    vi.stubGlobal('fetch', async () => Response.json({ status: 'queued', client_cmd_id: 'cmd-other-202' }, { status: 202 }));
    const queuedMismatchRes = await dispatchRemoteCommand('pc-1', 'hub-1', 'gen-1', { action: 'send_prompt', text: '队列ID不匹配' }, 'cmd-orig-2');
    expect(queuedMismatchRes).toMatchObject({
      ok: false,
      status: 202,
      data: null,
      errorCode: 'command_outcome_unknown',
      outcome: 'indeterminate',
      clientCmdId: 'cmd-orig-2',
    });

    // Verify indeterminate outcomes preserve retryCommand + original clientCmdId for lookup-before-resend reconciliation
    const retryCmd = { hostGeneration: 'gen-1', command: { action: 'send_prompt', text: '中途断网' } };
    const sendingPrompt: OptimisticRemotePrompt = {
      id: 'opt-mid-off',
      runnerId: 'pc-1',
      hubSessionId: 'hub-1',
      text: '中途断网',
      clientCmdId: 'cmd-mid-off',
      createdAt: 1000,
      status: 'sending',
      retryCommand: retryCmd,
    };
    const afterMidOffline = applyDispatchOutcomeToOptimisticPrompt([sendingPrompt], p => p.id === 'opt-mid-off', midOfflineRes, retryCmd);
    expect(afterMidOffline[0]).toMatchObject({
      status: 'failed',
      clientCmdId: 'cmd-mid-off',
      errorCode: 'command_outcome_unknown',
      retryCommand: retryCmd,
    });
  });

  it('converges sidebar connecting state on launch failure, offline, and accepted receipt without staying stuck', () => {
    const baseLaunchPrompt: OptimisticRemotePrompt = {
      id: 'opt-launch-1',
      runnerId: 'pc-1',
      hubSessionId: 'hub-new-1',
      text: '新建会话首条消息',
      clientCmdId: 'cmd-launch-1',
      createdAt: 1000,
      status: 'sending',
      launch: { workspacePath: 'ws-demo-0123456789abcdef', label: 'Work', agentType: 'codex' },
    };

    // While sending & runner online -> connecting
    const sendingRows = includePendingLaunches([], [baseLaunchPrompt], [baseRunner]);
    expect(sendingRows[0]?.executionState).toBe('connecting');
    expect(deriveAgentHubSessionStatus({ executionState: sendingRows[0]!.executionState, online: true }).badgeLabel).toBe('连接中');

    // When failed (e.g. 408 / indeterminate / offline) -> must NOT stay in connecting!
    const failedPrompt: OptimisticRemotePrompt = {
      ...baseLaunchPrompt,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      errorMessage: '未收到工作站回执，请核对会话。重试将沿用原指令。',
    };
    const failedRows = includePendingLaunches([], [failedPrompt], [baseRunner]);
    expect(failedRows[0]?.executionState).not.toBe('connecting');
    expect(deriveAgentHubSessionStatus({ executionState: failedRows[0]!.executionState, online: true }).badgeLabel).not.toBe('连接中');

    // When runner is offline -> placeholder & status helper must NOT display "连接中"
    const offlineRunner = { ...baseRunner, online: false };
    const offlinePlaceholder = buildConnectingSessionPlaceholder({ runnerId: 'pc-1', hubSessionId: 'hub-off' }, [offlineRunner]);
    expect(offlinePlaceholder.executionState).not.toBe('connecting');
    expect(deriveAgentHubSessionStatus({ executionState: 'connecting', online: false }).badgeLabel).toBe('');

    // When late accepted receipt arrives -> prompt converges to sent, row converges to running (no connecting residue)
    const afterLateReceipt = applyPromptReceipt([failedPrompt], 'pc-1', {
      client_cmd_id: 'cmd-launch-1',
      status: 'accepted',
      result: { turn: { id: 'turn-late-1' } },
    });
    expect(afterLateReceipt[0]).toMatchObject({ status: 'sent', turnId: 'turn-late-1', errorCode: undefined });
    const acceptedRows = includePendingLaunches([], afterLateReceipt, [baseRunner]);
    expect(acceptedRows[0]?.executionState).toBe('running');
  });

  it('reconciles unknown candidate connect via client_cmd_id lookup when server actually executed, avoiding duplicate POST or rollback', async () => {
    const fetchDetail = vi.fn(async () => ({
      ok: true as const,
      status: 200,
      data: {
        binding: {
          hub_session_id: 'hub-cand-1',
          provider_session_id: '01950000-0000-7000-8000-000000000001',
          workspace_path: 'ws-demo-0123456789abcdef',
          execution_state: 'idle',
          control_connected: false,
          host_generation: 'gen-1',
        },
        cursor: 5,
        commands: [{
          command: {
            client_cmd_id: 'cmd-cand-1',
            hub_session_id: 'hub-cand-1',
            host_generation: 'gen-1',
            command: { action: 'connect' as const, mode: 'preview' as const, workspace_path: 'ws-demo-0123456789abcdef' },
          },
          receipt: { status: 'accepted', result: { binding: { hub_session_id: 'hub-cand-1', execution_state: 'idle', control_connected: false } } },
        }],
      },
    }));

    const reconciled = await reconcileUnknownCandidateConnect({
      runnerId: 'pc-1',
      hubSessionId: 'hub-cand-1',
      clientCmdId: 'cmd-cand-1',
      fetchDetail,
    });
    expect(reconciled.status).toBe('reconciled');
    expect(reconciled.binding?.hub_session_id).toBe('hub-cand-1');
    expect(fetchDetail).toHaveBeenCalledTimes(1);
  });

  it('blocks blind POST retry while offline and invokes onReconciled when server already executed (single execution, dual sessions isolated)', async () => {
    const retryCmdA = { hostGeneration: 'gen-1', command: { action: 'send_prompt', text: '会话A消息' } };
    const promptA: OptimisticRemotePrompt = {
      id: 'opt-a',
      runnerId: 'pc-1',
      hubSessionId: 'hub-a',
      text: '会话A消息',
      clientCmdId: 'cmd-a-1',
      createdAt: 100,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      retryCommand: retryCmdA,
    };
    const promptB: OptimisticRemotePrompt = {
      id: 'opt-b',
      runnerId: 'pc-1',
      hubSessionId: 'hub-b',
      text: '会话B消息',
      clientCmdId: 'cmd-b-1',
      createdAt: 101,
      status: 'sending',
    };

    // Offline retry must NOT fire POST and must preserve optimistic prompt + retryCommand
    vi.stubGlobal('navigator', { onLine: false });
    const dispatchSpy = vi.fn();
    const toasts: string[] = [];
    let list: OptimisticRemotePrompt[] = [promptA, promptB];
    const offlineOutcome = await executeUnknownOutcomeRetry({
      prompt: promptA,
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => { list = updater(list); },
      refreshActiveHistory: async () => {},
      dispatchCommand: dispatchSpy,
      onToast: (m) => toasts.push(m),
    });
    expect(offlineOutcome).toBe('resent_failed');
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(list[0]).toMatchObject({ id: 'opt-a', status: 'failed', retryCommand: retryCmdA });
    expect(list[1]).toEqual(promptB); // Dual session B untouched
    expect(toasts[0]).toContain('离线');

    // Online retry when server already committed -> reconciles with 0 POSTs and calls onReconciled
    vi.stubGlobal('navigator', { onLine: true });
    const onReconciled = vi.fn();
    const reconciledOutcome = await executeUnknownOutcomeRetry({
      prompt: list[0]!,
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => { list = updater(list); },
      refreshActiveHistory: async () => {},
      dispatchCommand: dispatchSpy,
      onReconciled,
      fetchDetail: async () => ({
        ok: true,
        status: 200,
        data: {
          binding: {
            hub_session_id: 'hub-a',
            workspace_path: 'ws-demo-0123456789abcdef',
            execution_state: 'running',
            control_connected: true,
            current_turn_id: 'turn-a-1',
          },
          cursor: 10,
          commands: [{
            command: { client_cmd_id: 'cmd-a-1', hub_session_id: 'hub-a', host_generation: 'gen-1', command: retryCmdA.command },
            receipt: { status: 'accepted', result: { turn: { id: 'turn-a-1' } } },
          }],
        },
      }),
    });
    expect(reconciledOutcome).toBe('reconciled');
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(onReconciled).toHaveBeenCalledWith('turn-a-1', expect.objectContaining({ hub_session_id: 'hub-a' }));
    expect(list[0]).toMatchObject({ id: 'opt-a', status: 'sent', turnId: 'turn-a-1' });
    expect(list[1]).toEqual(promptB); // Session B remains isolated

    // Canonical echo arrives -> no ghost duplicate
    const canonical = [{ id: 'user:turn-a-1', kind: 'user' as const, turnId: 'turn-a-1', text: '会话A消息' }];
    expect(mergeOptimisticTranscript(canonical, list, 'pc-1', 'hub-a')).toHaveLength(1);
    expect(pruneReconciledOptimisticPrompts(list, canonical, 'pc-1', 'hub-a')).toEqual([promptB]);
  });

  it('converges late SSE binding receipt and renders clear history failure reason with retry action', () => {
    const initial: RemoteSessionInfo[] = [{
      hubSessionId: 'hub-late',
      runnerId: 'pc-1',
      title: '正在连接远端会话…',
      agent: 'codex',
      workspacePath: 'ws-demo-0123456789abcdef',
      executionState: 'connecting',
      controlConnected: false,
      hostGeneration: 'gen-1',
      online: true,
    }];
    const updated = applyBindingUpdatesToSessions(initial, [{
      runnerId: 'pc-1',
      provider: 'codex',
      binding: {
        hub_session_id: 'hub-late',
        provider_session_id: '01950000-0000-7000-8000-000000000002',
        workspace_path: 'ws-demo-0123456789abcdef',
        execution_state: 'idle',
        control_connected: true,
        current_turn_id: null,
      },
    }], [baseRunner], 2000);
    expect(updated[0]?.executionState).toBe('idle');
    expect(updated[0]?.controlConnected).toBe(true);

    // Render AgentHubMainStage with historyFailed + offline reason -> shows clear reason and Retry button, not "正在加载会话…"
    const session = updated[0]!;
    const stubStore = {
      configured: true,
      loading: false,
      error: '',
      streamState: 'disconnected',
      browserOnline: false,
      gatewayPhase: 'offline_cached',
      controlPhase: 'readonly',
      lastSyncedAt: null,
      fromCache: false,
      runners: [baseRunner],
      onlineRunners: [baseRunner],
      sessions: [session],
      activeTarget: { runnerId: 'pc-1', hubSessionId: 'hub-late' },
      activeSession: session,
      activeRunner: baseRunner,
      activeItems: [],
      activePlanSteps: [],
      activePendingApprovals: [],
      activePendingQuestions: [],
      loadingHistory: false,
      historyFailed: true,
      historyError: '当前处于离线状态，恢复网络后重试',
      hasPendingOptimisticPrompt: false,
      queue: { items: [], busy: false, attachments: [], setAttachments: () => {}, enqueue: async () => false, remove: async () => false, steer: async () => false, migrateAttachments: () => {} },
      launchingKey: null,
      cmdBusy: false,
      resolvingIds: new Set<string>(),
      allPendingApprovals: [],
      allPendingQuestions: [],
      pendingCountForSession: () => 0,
      refreshSnapshot: async () => {},
      refreshActiveHistory: async () => {},
      selectRemoteSession: () => {},
      clearRemoteTarget: () => {},
      launchWorkspaceSession: async () => null,
      changeSessionControl: async () => undefined,
      resumeCandidate: async () => null,
      sendSessionCommand: async () => false,
      sendOptimisticPrompt: async () => false,
      retryOptimisticPrompt: async () => false,
      dismissOptimisticPrompt: () => {},
      resolveApproval: async () => false,
      answerQuestion: async () => false,
      delegateOsmatToRunner: async () => false,
    } as unknown as AgentHubGlobalStore;

    const html = renderToStaticMarkup(createElement(AgentHubMainStage, {
      agentHub: stubStore,
      session,
      isMobile: true,
    }));
    expect(html).not.toContain('正在加载会话');
    expect(html).toContain('离线');
    expect(html).toContain('重新加载');

    // Online custom historyError (e.g. 502) surfaces concrete reason
    const onlineFailedHtml = renderToStaticMarkup(createElement(AgentHubMainStage, {
      agentHub: { ...stubStore, browserOnline: true, historyError: '会话历史加载失败（HTTP 502）' } as unknown as AgentHubGlobalStore,
      session,
      isMobile: true,
    }));
    expect(onlineFailedHtml).toContain('HTTP 502');
    expect(onlineFailedHtml).toContain('重新加载');
  });

  it('bounds initial snapshot waiting, matches late accepted receipts per session, and renders clear indeterminate retry action', () => {
    // Settled idle unbound empty session should NOT spin on "正在加载会话…"
    expect(shouldWaitForInitialSnapshot({
      hasHistory: false,
      hasPendingCmd: false,
      bound: false,
      sessionExecutionState: 'idle',
      bindingExecutionState: 'idle',
      isRunning: false,
    })).toBe(false);

    // Connecting / pending command / bound session SHOULD wait (bounded) for initial snapshot
    expect(shouldWaitForInitialSnapshot({
      hasHistory: false,
      hasPendingCmd: false,
      bound: false,
      sessionExecutionState: 'connecting',
      bindingExecutionState: 'connecting',
      isRunning: false,
    })).toBe(true);
    expect(shouldWaitForInitialSnapshot({
      hasHistory: false,
      hasPendingCmd: false,
      bound: true,
      sessionExecutionState: 'idle',
      bindingExecutionState: 'idle',
      isRunning: false,
    })).toBe(true);
    expect(shouldWaitForInitialSnapshot({
      hasHistory: true,
      hasPendingCmd: true,
      bound: true,
      sessionExecutionState: 'connecting',
      bindingExecutionState: 'connecting',
      isRunning: true,
    })).toBe(false);

    // Late SSE receipt matching enforces runner + session isolation
    expect(isAcceptedReceiptForTarget(
      { runnerId: 'pc-1', hubSessionId: 'hub-a' },
      'pc-1',
      { status: 'accepted', result: { binding: { hub_session_id: 'hub-a' } } },
    )).toBe(true);
    expect(isAcceptedReceiptForTarget(
      { runnerId: 'pc-1', hubSessionId: 'hub-a' },
      'pc-1',
      { status: 'accepted', result: { binding: { hub_session_id: 'hub-b' } } },
    )).toBe(false);
    expect(isAcceptedReceiptForTarget(
      { runnerId: 'pc-1', hubSessionId: 'hub-a' },
      'pc-1',
      { status: 'rejected', result: { binding: { hub_session_id: 'hub-a' } } },
    )).toBe(false);

    // Indeterminate optimistic prompt card preserves specific reason and labels action "核对并重试"
    const cardHtml = renderToStaticMarkup(createElement(AgentHubMessageCard, {
      item: { id: 'opt-1', kind: 'user', text: '测试消息' },
      agent: 'codex',
      runnerLabel: 'Workstation',
      optimisticStatus: 'failed',
      optimisticId: 'opt-1',
      optimisticError: '未收到工作站回执，请核对会话。重试将沿用原指令。',
      indeterminate: true,
      onRetryOptimistic: () => {},
    }));
    expect(cardHtml).toContain('未收到工作站回执，请核对会话。重试将沿用原指令。');
    expect(cardHtml).toContain('核对并重试');
  });
});
