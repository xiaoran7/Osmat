/**
 * Osmat — AgentHub Remote v3 Command, Launch, Optimistic Prompt & Intervention Write Actions (`useAgentHubActions.ts`).
 * Extracted from `useAgentHubStore.ts` for clean separation of read/SSE synchronization and write-side command fencing.
 * - Uses a ref counter (`cmdBusyCountRef`) so concurrent commands never clear `cmdBusy` prematurely.
 * - Never resurrects already-resolved approvals on HTTP command error.
 * Author: Tanner
 */
import { useCallback, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import {
  dispatchRemoteCommand,
  makeClientCmdId,
  type RemoteDiscoveryCandidate,
  type RemotePendingApproval,
  type RemotePendingQuestion,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
  type RemoteTranscriptItem,
} from '../lib/agenthubRemoteClient';
import { releaseSessionControl, takeOverIdleCodex, type ControlProgress } from '../lib/codexTakeover';
import { resolveCandidateConnectPlan, resolveWireWorkspaceId } from '../lib/agenthubSessionTree';
import { findRemoteModel, resolveRemoteAgentModelOptions, resolveRemoteEffort } from '../lib/agenthubWorkspaceFormat';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { rememberSentImages } from './remotePromptImages';
import type { createIdempotencyGuard } from '../utils/experienceContinuity';
import type { createTimerBag } from './ephemeralStores';
import {
  remoteUserKey,
  transitionControlFsm,
  type AgentHubControlPhase,
  type GlobalRemoteApproval,
  type GlobalRemoteQuestion,
  type OptimisticRemotePrompt,
} from './agentHubFsm';
import { DEFAULT_PERMISSION, remotePermissionSettings, type ComposerPermission } from '../lib/composerPermissions';
import { rememberedFolderLaunch, rememberRemoteSession } from './useRemoteComposerPreferences';

function retainUnreconciled(prompts: OptimisticRemotePrompt[]) {
  return prompts.filter((prompt, index) => index >= prompts.length - 15 || prompt.status !== 'sent' || !prompt.turnId);
}

export function isPreReceiptOptimisticPrompt(prompt: Pick<OptimisticRemotePrompt, 'status' | 'turnId'>): boolean {
  return prompt.status === 'sending' || (prompt.status === 'sent' && !prompt.turnId);
}

export interface ActiveRemoteTarget {
  runnerId: string;
  hubSessionId: string;
}

export interface LaunchWorkspaceOptions {
  agentType?: string;
  initialPrompt?: string;
  onOpen?: (runnerId: string, hubSessionId: string) => void;
  attachments?: SendRemotePromptOptions['attachments'];
  model?: string;
  effort?: string;
  permissionMode?: ComposerPermission;
}

export interface SendRemotePromptOptions {
  acquireControl?: boolean;
  expectedTurnId?: string;
  permissionMode?: ComposerPermission;
  model?: string;
  effort?: string;
  attachments?: Array<{
    name: string;
    media_type: string;
    encoding: 'base64' | 'utf8';
    data: string;
  }>;
}

export interface UseAgentHubActionsParams {
  runners: RemoteRunnerInfo[];
  sessionsRef: MutableRefObject<RemoteSessionInfo[]>;
  navigationEpochRef: MutableRefObject<number>;
  activeSession: RemoteSessionInfo | null;
  activeRunner: RemoteRunnerInfo | null;
  canonicalItems: readonly RemoteTranscriptItem[];
  optimisticPrompts: OptimisticRemotePrompt[];
  setOptimisticPrompts: Dispatch<SetStateAction<OptimisticRemotePrompt[]>>;
  setSessions: Dispatch<SetStateAction<RemoteSessionInfo[]>>;
  setActiveTarget: Dispatch<SetStateAction<ActiveRemoteTarget | null>>;
  setControlPhase: Dispatch<SetStateAction<AgentHubControlPhase>>;
  setGlobalApprovals: Dispatch<SetStateAction<Record<string, GlobalRemoteApproval>>>;
  setGlobalQuestions: Dispatch<SetStateAction<Record<string, GlobalRemoteQuestion>>>;
  refreshSnapshot: (opts?: { silent?: boolean; forceHello?: boolean }) => Promise<void>;
  refreshActiveHistory: (forceFull?: boolean, opts?: { background?: boolean }) => Promise<void>;
  idempotencyRef: MutableRefObject<ReturnType<typeof createIdempotencyGuard>>;
  timersRef: MutableRefObject<ReturnType<typeof createTimerBag>>;
  onToastRef: MutableRefObject<(message: string) => void>;
}

export function useAgentHubActions(params: UseAgentHubActionsParams) {
  const {
    runners,
    sessionsRef,
    navigationEpochRef,
    activeSession,
    activeRunner,
    canonicalItems,
    optimisticPrompts,
    setOptimisticPrompts,
    setSessions,
    setActiveTarget,
    setControlPhase,
    setGlobalApprovals,
    setGlobalQuestions,
    refreshSnapshot,
    refreshActiveHistory,
    idempotencyRef,
    timersRef,
    onToastRef,
  } = params;

  const [launchingKey, setLaunchingKey] = useState<string | null>(null);
  const [cmdBusy, setCmdBusy] = useState<boolean>(false);
  const [interruptBusy, setInterruptBusy] = useState<boolean>(false);
  const [resolvingIds, setResolvingIds] = useState<Set<string>>(() => new Set());
  const cmdBusyCountRef = useRef<number>(0);
  const interruptBusyRef = useRef<boolean>(false);
  const interruptEpochRef = useRef<Map<string, number>>(new Map());
  const interruptedCmdIdsRef = useRef<Set<string>>(new Set());

  const rememberInterruptedCmd = useCallback((clientCmdId: string) => {
    const set = interruptedCmdIdsRef.current;
    if (set.size >= 64) { const oldest = set.values().next().value; if (oldest) set.delete(oldest); }
    set.add(clientCmdId);
  }, []);
  const isPromptInterrupted = useCallback((sessionKey: string, clientCmdId: string, sendEpoch: number) => (
    interruptedCmdIdsRef.current.has(clientCmdId) || (interruptEpochRef.current.get(sessionKey) ?? 0) > sendEpoch
  ), []);

  const beginCmdBusy = useCallback(() => {
    cmdBusyCountRef.current += 1;
    if (cmdBusyCountRef.current === 1) setCmdBusy(true);
  }, []);

  const endCmdBusy = useCallback(() => {
    cmdBusyCountRef.current = Math.max(0, cmdBusyCountRef.current - 1);
    if (cmdBusyCountRef.current === 0) setCmdBusy(false);
  }, []);

  const launchWorkspaceSession = useCallback(
    async (
      runner: RemoteRunnerInfo,
      workspacePath: string,
      label: string,
      opts: LaunchWorkspaceOptions | undefined = rememberedFolderLaunch(runner, workspacePath),
    ) => {
      if (!runner.hostGeneration) {
        onToastRef.current('该 Runner 尚未就绪（缺少 host_generation）');
        return null;
      }
      const guardKey = `launch:${runner.id}:${workspacePath}:${opts?.agentType ?? ''}`;
      if (!idempotencyRef.current.tryAcquire(guardKey)) return null;
      const navEpoch = ++navigationEpochRef.current;
      const newHubId = `hub_${makeClientCmdId().replace(/-/g, '').slice(0, 12)}`;
      const launchCmdId = makeClientCmdId();
      const cleanPrompt = opts?.initialPrompt?.trim() ?? '';
      const attachments = opts?.attachments?.length ? opts.attachments : undefined;
      const cleanModel = opts?.model?.trim() ?? '';
      const cleanEffort = resolveRemoteEffort(runner, opts?.agentType, cleanModel, opts?.effort);
      const cleanPerm = opts?.permissionMode ?? DEFAULT_PERMISSION;
      const permissions = remotePermissionSettings(cleanPerm);
      const supportsAtomicInitialPrompt = runner.connectInitialPrompt !== false;
      const explicitAgent = opts?.agentType && opts.agentType !== 'auto' ? opts.agentType : undefined;
      const firstPrompt =
        cleanPrompt || attachments
          ? {
              text: cleanPrompt,
              ...(attachments ? { attachments } : {}),
              ...(cleanModel ? { model: cleanModel } : {}),
              ...(cleanEffort ? { effort: cleanEffort } : {}),
              permission_mode: permissions.permission_mode,
            }
          : undefined;
      const resolvedWs = resolveWireWorkspaceId(workspacePath, runner);
      setLaunchingKey(runner.id);
      let succeeded = false;
      try {
        const command = {
          action: 'connect',
          mode: 'create',
          workspace_path: resolvedWs,
          ...permissions,
          ...(cleanModel ? { model: cleanModel } : {}),
          ...(explicitAgent ? { agent_type: explicitAgent } : {}),
          ...(supportsAtomicInitialPrompt && firstPrompt ? { initial_prompt: firstPrompt } : {}),
        };
        const hostGeneration = runner.hostGeneration;
        const firstId = supportsAtomicInitialPrompt ? launchCmdId : makeClientCmdId();
        const open = () => {
          if (navEpoch !== navigationEpochRef.current) return;
          const custom = Boolean(cleanModel && explicitAgent &&
            !findRemoteModel(resolveRemoteAgentModelOptions(runner, explicitAgent), cleanModel));
          rememberRemoteSession(runner.id, newHubId, { model: cleanModel, custom, effort: cleanEffort, permissionMode: cleanPerm });
          if (opts?.onOpen) opts.onOpen(runner.id, newHubId);
          else setActiveTarget({ runnerId: runner.id, hubSessionId: newHubId });
        };
        const showPrompt = () => {
          rememberSentImages(runner.id, newHubId, firstId, attachments);
          setOptimisticPrompts(prev => [...retainUnreconciled(prev), {
            id: `opt_${firstId}`, runnerId: runner.id, hubSessionId: newHubId,
            text: cleanPrompt, rawText: cleanPrompt, clientCmdId: firstId, createdAt: Date.now(),
            status: 'sending', acquireControl: true,
            model: cleanModel, effort: cleanEffort, permissionMode: cleanPerm, attachments,
            ...(supportsAtomicInitialPrompt ? { launch: { workspacePath, label, agentType: explicitAgent } } : {}),
          }]);
        };
        const openedEarly = Boolean(firstPrompt && supportsAtomicInitialPrompt && opts?.onOpen);
        if (openedEarly) {
          showPrompt();
          open();
        }
        const openedEpoch = navigationEpochRef.current;
        const launchSessionKey = `${runner.id}::${newHubId}`;
        const launchInterruptEpoch = interruptEpochRef.current.get(launchSessionKey) ?? 0;
        const created = await dispatchRemoteCommand(runner.id, newHubId, hostGeneration, command, launchCmdId);
        succeeded = created.ok || created.errorCode === 'command_outcome_unknown';
        if (!openedEarly && !succeeded) {
          triggerTactileFeedback('reject');
          onToastRef.current(created.errorMessage ?? '远端新建会话失败');
          return null;
        }
        if (!openedEarly) {
          if (firstPrompt) showPrompt();
          open();
        }
        if (firstPrompt) {
          if (isPromptInterrupted(launchSessionKey, firstId, launchInterruptEpoch)) return newHubId;
          const separate = !supportsAtomicInitialPrompt && created.ok;
          const promptCommand = separate ? { action: 'send_prompt', acquire_control: true, ...firstPrompt } : command;
          const result = separate
            ? await dispatchRemoteCommand(runner.id, newHubId, hostGeneration, promptCommand, firstId) : created;
          if (isPromptInterrupted(launchSessionKey, firstId, launchInterruptEpoch)) return newHubId;
          setOptimisticPrompts(prev => prev.map(item => {
            if (item.clientCmdId !== firstId || item.status !== 'sending') return item;
            if (result.ok) return { ...item, status: 'sent', turnId: result.data?.receipt?.result?.turn?.id };
            const retryCommand = result.errorCode === 'command_outcome_unknown' && (separate || supportsAtomicInitialPrompt)
              ? { hostGeneration, command: promptCommand } : undefined;
            return { ...item, status: 'failed', errorCode: result.errorCode, errorMessage: result.errorMessage, retryCommand };
          }));
        } else if (!created.ok) {
          onToastRef.current(created.errorMessage ?? '未收到工作站回执');
        }
        triggerTactileFeedback(created.ok ? 'confirm' : 'reject');
        if (openedEarly && succeeded && openedEpoch === navigationEpochRef.current) {
          void refreshActiveHistory(true, { background: true });
        }
        timersRef.current.schedule('snap', () => { void refreshSnapshot({ silent: true }); }, 700);
        return newHubId;
      } catch (err) {
        onToastRef.current(err instanceof Error ? err.message : '远端新建会话失败，请重试');
        return null;
      } finally {
        idempotencyRef.current.release(guardKey, succeeded);
        setLaunchingKey(null);
      }
    },
    [idempotencyRef, isPromptInterrupted, navigationEpochRef, onToastRef, refreshActiveHistory, refreshSnapshot, setActiveTarget, setOptimisticPrompts, timersRef],
  );

  const resumeCandidate = useCallback(
    async (
      runner: RemoteRunnerInfo,
      cand: RemoteDiscoveryCandidate,
      opts?: { onOptimisticOpen?: (runnerId: string, hubSessionId: string) => void },
    ) => {
      const plan = resolveCandidateConnectPlan({
        runner,
        candidate: cand,
        sessions: sessionsRef.current,
        makeFallbackHubId: () => makeClientCmdId(),
      });
      if (plan.kind === 'existing') {
        navigationEpochRef.current += 1;
        setActiveTarget({ runnerId: runner.id, hubSessionId: plan.hubSessionId });
        opts?.onOptimisticOpen?.(runner.id, plan.hubSessionId);
        return plan.hubSessionId;
      }
      if (!runner.hostGeneration) {
        onToastRef.current('该 Runner 尚未就绪（缺少 host_generation），请稍候自动同步');
        return null;
      }
      const guardKey = `resume:${runner.id}:${cand.providerSessionId}`;
      if (!idempotencyRef.current.tryAcquire(guardKey)) return null;
      const navEpoch = ++navigationEpochRef.current;
      const targetHubId = plan.hubSessionId;
      const candPidLower = cand.providerSessionId.trim().toLowerCase();
      setLaunchingKey(cand.providerSessionId);

      // Immediately switch main stage into loading state (zero sidebar "正在打开…" delay)
      const initialOptimisticSession: RemoteSessionInfo = {
        hubSessionId: targetHubId,
        runnerId: runner.id,
        title: cand.title || targetHubId,
        agent: cand.provider || 'agent',
        workspacePath: resolveWireWorkspaceId(cand.workspacePath, runner),
        executionState: cand.executionState || 'idle',
        controlConnected: false,
        hostGeneration: runner.hostGeneration || '',
        online: runner.online,
        providerSessionId: cand.providerSessionId,
        model: cand.model,
        totalTokens: cand.totalTokens,
        lastActivityAtMs: cand.lastActivityAtMs ?? Date.now(),
        desktopActive: Boolean(cand.desktopActive),
        subagents: cand.subagents,
      };
      setSessions((prev) => {
        const filtered = prev.filter(
          (s) =>
            !(
              s.runnerId === runner.id &&
              (s.hubSessionId === targetHubId ||
                (candPidLower && s.providerSessionId?.trim().toLowerCase() === candPidLower))
            ),
        );
        return [initialOptimisticSession, ...filtered];
      });
      setActiveTarget({ runnerId: runner.id, hubSessionId: targetHubId });
      opts?.onOptimisticOpen?.(runner.id, targetHubId);

      let succeeded = false;
      try {
        const res = await dispatchRemoteCommand(
          runner.id,
          targetHubId,
          runner.hostGeneration,
          plan.command ?? {
            action: 'connect',
            mode: 'preview',
            workspace_path: resolveWireWorkspaceId(cand.workspacePath, runner),
            provider_session_id: cand.providerSessionId,
            sandbox: 'read-only',
            approval_policy: 'untrusted',
          },
        );
        if (res.ok) {
          succeeded = true;
          triggerTactileFeedback('confirm');
          const receiptBinding = res.data?.receipt?.result?.binding;
          const authoritativeHubId =
            (typeof receiptBinding?.hub_session_id === 'string' && receiptBinding.hub_session_id) ||
            (typeof res.data?.hub_session_id === 'string' && res.data.hub_session_id) ||
            targetHubId;
          // Reconcile optimistic placeholder cleanly with authoritative binding (deduped by providerSessionId)
          setSessions((prev) => {
            const cleaned = prev.filter(
              (s) =>
                !(
                  s.runnerId === runner.id &&
                  (s.hubSessionId === targetHubId ||
                    s.hubSessionId === authoritativeHubId ||
                    (candPidLower && s.providerSessionId?.trim().toLowerCase() === candPidLower))
                ),
            );
            const resolvedSession: RemoteSessionInfo = {
              ...initialOptimisticSession,
              hubSessionId: authoritativeHubId,
              workspacePath: resolveWireWorkspaceId(receiptBinding?.workspace_path || cand.workspacePath, runner),
              executionState: receiptBinding?.execution_state || cand.executionState || 'idle',
              controlConnected: Boolean(receiptBinding?.control_connected),
            };
            return [resolvedSession, ...cleaned];
          });
          // Guard against rapid-click races: only navigate if user hasn't clicked another session meanwhile
          if (navEpoch !== navigationEpochRef.current) {
            timersRef.current.schedule('snap', () => { void refreshSnapshot({ silent: true }); }, 700);
            return null;
          }
          if (authoritativeHubId !== targetHubId) {
            setActiveTarget({ runnerId: runner.id, hubSessionId: authoritativeHubId });
            opts?.onOptimisticOpen?.(runner.id, authoritativeHubId);
          } else {
            void refreshActiveHistory(false, { background: false });
          }
          timersRef.current.schedule('snap', () => { void refreshSnapshot({ silent: true }); }, 700);
          return authoritativeHubId;
        }
        // Roll back temporary optimistic entry on failure
        setSessions((prev) => prev.filter((s) => !(s.runnerId === runner.id && s.hubSessionId === targetHubId)));
        if (navEpoch === navigationEpochRef.current) {
          setActiveTarget((prev) => (prev && prev.runnerId === runner.id && prev.hubSessionId === targetHubId ? null : prev));
        }
        triggerTactileFeedback('reject');
        onToastRef.current(res.errorMessage ?? '打开远端会话失败');
        return null;
      } finally {
        idempotencyRef.current.release(guardKey, succeeded);
        setLaunchingKey(null);
      }
    },
    [idempotencyRef, navigationEpochRef, onToastRef, refreshActiveHistory, refreshSnapshot, sessionsRef, setActiveTarget, setSessions, timersRef],
  );

  const changeSessionControl = useCallback(async (
    mode: 'acquire' | 'release', signal: AbortSignal, progress: (phase: ControlProgress) => void,
  ) => {
    if (!activeSession || !activeRunner?.online || activeRunner.hostGeneration !== activeSession.hostGeneration) {
      throw Error('工作站状态已变化，请刷新后重试');
    }
    const epoch = navigationEpochRef.current;
    const { runnerId, hubSessionId } = activeSession;
    setControlPhase(p => transitionControlFsm(p, { type: mode === 'release' ? 'BEGIN_RELEASE' : 'BEGIN_ACQUIRE' }));
    try {
      const confirmed = mode === 'release'
        ? await releaseSessionControl(activeSession, signal, progress)
        : await takeOverIdleCodex(activeSession, signal, progress, activeRunner.localDirect);
      signal.throwIfAborted();
      if (epoch !== navigationEpochRef.current) return;
      const ownerId = confirmed.hubSessionId;
      const observedAt = Date.now();
      setSessions(prev => prev.map(item => {
        if (item.runnerId !== runnerId || item.hubSessionId !== ownerId || item.hostGeneration !== confirmed.hostGeneration ||
            item.providerSessionId !== confirmed.providerSessionId || item.currentTurnId) return item;
        return { ...item, controlConnected: confirmed.controlConnected, executionState: confirmed.executionState,
          currentTurnId: confirmed.currentTurnId, bindingStateAtMs: observedAt, desktopActive: false };
      }));
      if (ownerId !== hubSessionId) {
        // An idle sibling can already own this native thread. Keep unsent messages available for explicit retry.
        setOptimisticPrompts(prev => prev.map(item =>
          item.runnerId === runnerId && item.hubSessionId === hubSessionId && item.status === 'failed' &&
          item.errorCode === 'native_writer_busy' ? { ...item, hubSessionId: ownerId } : item));
      }
      setControlPhase(p => transitionControlFsm(p, { type: 'CMD_OK', action: mode }));
      return ownerId;
    } catch (error) {
      if (epoch === navigationEpochRef.current) {
        const current = sessionsRef.current.find(s => s.runnerId === runnerId && s.hubSessionId === hubSessionId);
        setControlPhase(current?.controlConnected ? 'controlled' : 'readonly');
      }
      throw error;
    } finally {
      void refreshSnapshot({ silent: true, forceHello: true });
    }
  }, [activeRunner, activeSession, navigationEpochRef, refreshSnapshot, sessionsRef, setControlPhase, setOptimisticPrompts, setSessions]);

  const sendSessionCommand = useCallback(
    async (command: Record<string, unknown>, label: string, hostGenOverride?: string) => {
      if (!activeSession) return false;
      // Always prefer live runner host_generation over potentially stale bound session host_generation
      const hostGen = hostGenOverride || activeRunner?.hostGeneration || activeSession.hostGeneration || '';
      if (!hostGen) {
        onToastRef.current('该 Runner 尚未就绪（缺少 host_generation），请稍候自动同步');
        return false;
      }
      const action = String(command.action ?? '');
      const isInterrupt = action === 'interrupt';
      const guardKey = `cmd:${activeSession.runnerId}:${activeSession.hubSessionId}:${action}`;
      if (isInterrupt && interruptBusyRef.current) return false;
      if (action !== 'send_prompt' && !idempotencyRef.current.tryAcquire(guardKey)) return false;

      if (isInterrupt) {
        interruptBusyRef.current = true;
        setInterruptBusy(true);
        const sessionKey = `${activeSession.runnerId}::${activeSession.hubSessionId}`;
        interruptEpochRef.current.set(sessionKey, (interruptEpochRef.current.get(sessionKey) ?? 0) + 1);
        setOptimisticPrompts((prev) => {
          let changed = false;
          const next = prev.filter((item) => {
            if (item.runnerId !== activeSession.runnerId || item.hubSessionId !== activeSession.hubSessionId || !isPreReceiptOptimisticPrompt(item)) return true;
            if (item.clientCmdId) rememberInterruptedCmd(item.clientCmdId);
            changed = true;
            return false;
          });
          return changed ? next : prev;
        });
        setControlPhase((p) => transitionControlFsm(p, { type: 'BEGIN_INTERRUPT' }));
      }

      beginCmdBusy();
      let succeeded = false;
      try {
        const res = await dispatchRemoteCommand(activeSession.runnerId, activeSession.hubSessionId, hostGen, command);
        if (res.ok) {
          succeeded = true;
          triggerTactileFeedback('confirm');
          if (isInterrupt) {
            setControlPhase((p) => transitionControlFsm(p, { type: 'CMD_OK', action: 'interrupt' }));
          }
          if (!isInterrupt) onToastRef.current(`已发送：${label}`);
          timersRef.current.schedule('snap', () => { void refreshSnapshot({ silent: true }); }, 600);
          return true;
        }
        triggerTactileFeedback('reject');
        setControlPhase((p) => transitionControlFsm(p, { type: 'CMD_FAIL', fallbackControlled: activeSession.controlConnected }));
        onToastRef.current(res.errorMessage ?? `${label}失败`);
        return false;
      } finally {
        if (action !== 'send_prompt') idempotencyRef.current.release(guardKey, succeeded);
        if (isInterrupt) { interruptBusyRef.current = false; setInterruptBusy(false); }
        endCmdBusy();
      }
    },
    [activeRunner?.hostGeneration, activeSession, beginCmdBusy, endCmdBusy, idempotencyRef, onToastRef, refreshSnapshot, rememberInterruptedCmd, setControlPhase, setOptimisticPrompts, timersRef],
  );

  const sendOptimisticPrompt = useCallback(
    async (rawText: string, acquireOrOpts: boolean | SendRemotePromptOptions = true, target = activeSession) => {
      const opts: SendRemotePromptOptions =
        typeof acquireOrOpts === 'boolean' ? { acquireControl: acquireOrOpts } : acquireOrOpts;
      const acquireControl = !opts.expectedTurnId && opts.acquireControl !== false;
      const text = rawText.trim();
      const hasAttachments = Boolean(opts.attachments && opts.attachments.length > 0);
      if ((!text && !hasAttachments) || !target) return false;
      const runner = runners.find(item => item.id === target.runnerId);
      const hostGen = runner?.hostGeneration || target.hostGeneration || '';
      if (!hostGen) {
        onToastRef.current('该 Runner 尚未就绪（缺少 host_generation），请稍候自动同步');
        return false;
      }

      const optId = `opt_${makeClientCmdId().replace(/-/g, '').slice(0, 10)}`;
      const clientCmdId = makeClientCmdId();
      const runnerId = target.runnerId;
      const hubSessionId = target.hubSessionId;
      const sessionKey = `${runnerId}::${hubSessionId}`;
      const sendInterruptEpoch = interruptEpochRef.current.get(sessionKey) ?? 0;
      const selected = activeSession?.runnerId === runnerId && activeSession.hubSessionId === hubSessionId;
      const effort = opts.expectedTurnId ? undefined : resolveRemoteEffort(runner, target.agent, opts.model || target.model, opts.effort);
      rememberSentImages(runnerId, hubSessionId, clientCmdId, opts.attachments);
      setOptimisticPrompts((prev) => [
        ...retainUnreconciled(prev),
        {
          id: optId,
          runnerId,
          hubSessionId,
          text,
          rawText: text,
          clientCmdId,
          createdAt: Date.now(),
          status: 'sending',
          acquireControl,
          expectedTurnId: opts.expectedTurnId,
          priorUserKeys: selected ? new Set(canonicalItems.filter(item => item.kind === 'user')
            .map(item => opts.expectedTurnId ? item.id : remoteUserKey(item))) : undefined,
          ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
          ...(opts.model ? { model: opts.model } : {}),
          ...(effort ? { effort } : {}),
          ...(hasAttachments ? { attachments: opts.attachments } : {}),
        },
      ]);
      if (selected && acquireControl && !target.controlConnected) {
        setControlPhase((p) => transitionControlFsm(p, { type: 'BEGIN_ACQUIRE' }));
      }
      triggerTactileFeedback('tick');
      beginCmdBusy();
      try {
        const command = {
          action: 'send_prompt',
          text,
          acquire_control: acquireControl,
          ...(opts.expectedTurnId ? { expected_turn_id: opts.expectedTurnId } : {
            permission_mode: remotePermissionSettings(opts.permissionMode).permission_mode,
            ...(opts.model ? { model: opts.model } : {}),
            ...(effort ? { effort } : {}),
          }),
          ...(hasAttachments ? { attachments: opts.attachments } : {}),
        };
        const res = await dispatchRemoteCommand(runnerId, hubSessionId, hostGen, command, clientCmdId);
        if (isPromptInterrupted(sessionKey, clientCmdId, sendInterruptEpoch)) return false;
        if (res.ok) {
          triggerTactileFeedback('confirm');
          const turnId = res.data?.receipt?.result?.turn?.id;
          setOptimisticPrompts(prev => prev.map(item => item.id === optId && item.status === 'sending'
            ? { ...item, status: 'sent', turnId } : item));
          if (acquireControl && res.status !== 202) {
            if (selected) setControlPhase((p) => transitionControlFsm(p, { type: 'CMD_OK', action: 'acquire' }));
            setSessions((prev) =>
              prev.map((s) =>
                s.runnerId === runnerId && s.hubSessionId === hubSessionId ? {
                  ...s, controlConnected: true,
                  ...(turnId && !s.currentTurnId ? { executionState: 'running', currentTurnId: turnId, bindingStateAtMs: Date.now() } : {}),
                } : s,
              ),
            );
          }
          timersRef.current.schedule('snap', () => { void refreshSnapshot({ silent: true }); }, 600);
          return true;
        }
        const errMsg = res.errorMessage ?? '发送远端指令失败';
        triggerTactileFeedback('reject');
        setOptimisticPrompts((prev) =>
          prev.map((it) => (it.id === optId && it.status === 'sending' ? { ...it, status: 'failed', errorMessage: errMsg,
            errorCode: res.errorCode, retryCommand: res.errorCode === 'command_outcome_unknown'
              ? { hostGeneration: hostGen, command } : undefined } : it)),
        );
        if (res.errorCode === 'command_outcome_unknown') void refreshActiveHistory(true, { background: true });
        if (selected) setControlPhase((p) => transitionControlFsm(p, { type: 'CMD_FAIL', fallbackControlled: target.controlConnected }));
        onToastRef.current(errMsg);
        return false;
      } finally {
        endCmdBusy();
      }
    },
    [canonicalItems, runners, activeSession, beginCmdBusy, endCmdBusy, isPromptInterrupted, onToastRef, refreshActiveHistory, refreshSnapshot, setControlPhase, setOptimisticPrompts, setSessions, timersRef],
  );

  const dismissOptimisticPrompt = useCallback(
    (optimisticId: string) => {
      setOptimisticPrompts((prev) => prev.filter((it) => it.id !== optimisticId));
    },
    [setOptimisticPrompts],
  );

  const retryOptimisticPrompt = useCallback(
    async (optimisticId: string) => {
      const found = optimisticPrompts.find((it) => it.id === optimisticId);
      if (!found || found.status !== 'failed' || found.hubSessionId !== activeSession?.hubSessionId ||
          found.runnerId !== activeSession.runnerId) return false;
      if (found.errorCode === 'command_outcome_unknown' && found.retryCommand && found.clientCmdId) {
        const { hostGeneration, command } = found.retryCommand;
        beginCmdBusy();
        try {
          const result = await dispatchRemoteCommand(found.runnerId, found.hubSessionId, hostGeneration, command, found.clientCmdId);
          setOptimisticPrompts(prev => prev.map(item => item.id === found.id ? {
            ...item, status: result.ok ? 'sent' : 'failed', turnId: result.data?.receipt?.result?.turn?.id,
            errorCode: result.errorCode, errorMessage: result.errorMessage,
          } : item));
          await refreshActiveHistory(true);
          return result.ok;
        } finally {
          endCmdBusy();
        }
      }
      if (found.launch && !activeSession.providerSessionId) {
        const runner = runners.find((item) => item.id === found.runnerId && item.online);
        if (!runner) return false;
        const hubId = await launchWorkspaceSession(runner, found.launch.workspacePath, found.launch.label, {
          agentType: found.launch.agentType, initialPrompt: found.rawText, model: found.model,
          effort: found.effort, permissionMode: found.permissionMode, attachments: found.attachments,
        });
        if (hubId) dismissOptimisticPrompt(optimisticId);
        return Boolean(hubId);
      }
      dismissOptimisticPrompt(optimisticId);
      return sendOptimisticPrompt(found.rawText ?? found.text, {
        acquireControl: found.acquireControl ?? true,
        expectedTurnId: found.expectedTurnId,
        ...(found.permissionMode ? { permissionMode: found.permissionMode } : {}),
        ...(found.model ? { model: found.model } : {}),
        ...(found.effort ? { effort: found.effort } : {}),
        ...(found.attachments && found.attachments.length > 0 ? { attachments: found.attachments } : {}),
      });
    },
    [activeSession, beginCmdBusy, dismissOptimisticPrompt, endCmdBusy, launchWorkspaceSession, optimisticPrompts,
      refreshActiveHistory, runners, sendOptimisticPrompt, setOptimisticPrompts],
  );

  const resolveApproval = useCallback(
    async (approval: RemotePendingApproval, approved: boolean, runnerIdOverride?: string): Promise<'confirmed' | 'pending' | false> => {
      const rid = runnerIdOverride || activeSession?.runnerId || '';
      const runner = runners.find((r) => r.id === rid);
      const hostGen = runner?.hostGeneration || approval.hostGeneration;
      if (!rid || !hostGen || (approval.hostGeneration && hostGen !== approval.hostGeneration)) {
        void refreshSnapshot({ silent: true, forceHello: true });
        return false;
      }
      const guardKey = `approval:${rid}:${approval.hubSessionId}:${approval.approvalId}`;
      if (!idempotencyRef.current.tryAcquire(guardKey)) return false;

      setResolvingIds((prev) => new Set(prev).add(approval.approvalId));
      beginCmdBusy();
      let succeeded = false;
      try {
        const res = await dispatchRemoteCommand(rid, approval.hubSessionId, hostGen, {
          action: 'resolve_approval',
          approval_id: approval.approvalId,
          approved,
        });
        timersRef.current.schedule(`approval:${rid}`, () => {
          void refreshSnapshot({ silent: true, forceHello: true });
          void refreshActiveHistory(false, { background: true });
        }, 500);
        if (res.ok || res.errorCode === 'approval_not_pending' || res.errorCode === 'command_outcome_unknown') {
          succeeded = true;
          if (res.errorCode !== 'approval_not_pending' && res.data?.receipt?.status !== 'accepted') {
            triggerTactileFeedback('tick');
            return 'pending';
          }
          triggerTactileFeedback(approved ? 'confirm' : 'light');
          setGlobalApprovals((prev) => {
            const current = prev[approval.approvalId];
            if (current?.runnerId !== rid || current.hubSessionId !== approval.hubSessionId || current.turnId !== approval.turnId) return prev;
            const copy = { ...prev };
            delete copy[approval.approvalId];
            return copy;
          });
          return 'confirmed';
        }
        triggerTactileFeedback('reject');
        return false;
      } finally {
        idempotencyRef.current.release(guardKey, succeeded);
        setResolvingIds((prev) => { const next = new Set(prev); next.delete(approval.approvalId); return next; });
        endCmdBusy();
      }
    },
    [activeSession, beginCmdBusy, endCmdBusy, idempotencyRef, refreshActiveHistory, refreshSnapshot, runners, setGlobalApprovals, timersRef],
  );

  const answerQuestion = useCallback(
    async (question: RemotePendingQuestion, answer: string | string[], runnerIdOverride?: string) => {
      const rid = runnerIdOverride || activeSession?.runnerId || '';
      const runner = runners.find((r) => r.id === rid);
      const hostGen = runner?.hostGeneration || activeRunner?.hostGeneration || question.hostGeneration || activeSession?.hostGeneration || '';
      if (!rid || !hostGen) {
        onToastRef.current('缺少 Runner 上下文，请稍候自动同步');
        return false;
      }
      const guardKey = `question:${question.questionId}`;
      if (!idempotencyRef.current.tryAcquire(guardKey)) return false;

      setResolvingIds((prev) => new Set(prev).add(question.questionId));
      beginCmdBusy();
      let succeeded = false;
      try {
        const res = await dispatchRemoteCommand(rid, question.hubSessionId, hostGen, {
          action: 'answer_question',
          question_id: question.questionId,
          answer,
        });
        if (res.ok) {
          succeeded = true;
          triggerTactileFeedback('confirm');
          setGlobalQuestions((prev) => {
            if (!prev[question.questionId]) return prev;
            const copy = { ...prev };
            delete copy[question.questionId];
            return copy;
          });
          onToastRef.current('已回复远端提问');
          timersRef.current.schedule('snap-hist', () => { void refreshSnapshot({ silent: true }); void refreshActiveHistory(false, { background: true }); }, 500);
          return true;
        }
        triggerTactileFeedback('reject');
        onToastRef.current(res.errorMessage ?? '提交回复失败');
        return false;
      } finally {
        idempotencyRef.current.release(guardKey, succeeded);
        setResolvingIds((prev) => { const next = new Set(prev); next.delete(question.questionId); return next; });
        endCmdBusy();
      }
    },
    [activeSession, beginCmdBusy, endCmdBusy, idempotencyRef, onToastRef, refreshActiveHistory, refreshSnapshot, runners, setGlobalQuestions, timersRef],
  );

  const delegateOsmatToRunner = useCallback(
    async (runner: RemoteRunnerInfo, workspacePath: string, label: string, handoffPrompt: string) => {
      const cleanPrompt = handoffPrompt.trim();
      const hubId = await launchWorkspaceSession(
        runner,
        workspacePath,
        label,
        { initialPrompt: cleanPrompt },
      );
      return Boolean(hubId);
    },
    [launchWorkspaceSession],
  );

  return {
    launchingKey,
    cmdBusy,
    interruptBusy,
    resolvingIds,
    launchWorkspaceSession,
    resumeCandidate,
    changeSessionControl,
    sendSessionCommand,
    sendOptimisticPrompt,
    retryOptimisticPrompt,
    dismissOptimisticPrompt,
    resolveApproval,
    answerQuestion,
    delegateOsmatToRunner,
  };
}
