/**
 * Osmat — Isolated AgentHub Remote Composer Dock (`AgentHubComposerDock.tsx`).
 * Keeps keystroke-frequency `promptDraft` and `useSharedDraft` state local so typing
 * never re-renders the `AgentHubMainStage` transcript timeline or message cards.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import { isCodexGoalCommand } from '../lib/agentSlashCommands';
import type { RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import type { OsmatChatUiPrefs } from '../state/uiPreferences';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import { useSharedDraft } from '../state/useSharedDraft';
import { consumeMigratedDraft, readSessionDraft, useDraftPersistence, writeSessionDraft } from '../utils/experienceContinuity';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { AgentHubComposer, type AgentHubComposerSubmitPayload } from './AgentHubComposer';

type ComposerProps = ComponentProps<typeof AgentHubComposer>;

export interface AgentHubComposerDockProps {
  agentHub: AgentHubGlobalStore;
  session: RemoteSessionInfo;
  sessionScopeKey: string;
  stageVisible?: boolean;
  runnerLabel: string;
  contextUsage?: ComposerProps['contextUsage'];
  modelOptions: ComposerProps['modelOptions'];
  codexGoal: boolean;
  canSendGoalNow: boolean;
  nativeCommands?: ComposerProps['nativeCommands'];
  isMobile: boolean;
  isEn: boolean;
  isRemoteRunning: boolean;
  cmdBusy: boolean;
  controlPending: boolean;
  browserOnline: boolean;
  canDeliverNow: boolean;
  canSteer: boolean;
  runningSend?: OsmatChatUiPrefs['runningSend'];
  syncDrafts: boolean;
  onDispatchPayload: (payload: AgentHubComposerSubmitPayload, steer?: boolean) => Promise<boolean>;
}

export const AgentHubComposerDock = memo(function AgentHubComposerDock({
  agentHub,
  session,
  sessionScopeKey,
  stageVisible,
  runnerLabel,
  contextUsage,
  modelOptions,
  codexGoal,
  canSendGoalNow,
  nativeCommands,
  isMobile,
  isEn,
  isRemoteRunning,
  cmdBusy,
  controlPending,
  browserOnline,
  canDeliverNow,
  canSteer,
  runningSend,
  syncDrafts,
  onDispatchPayload,
}: AgentHubComposerDockProps) {
  const [promptDraft, setPromptDraft] = useState<string>(() => readSessionDraft(sessionScopeKey));
  const draftRef = useRef(promptDraft);
  draftRef.current = promptDraft;

  const queued = agentHub.queue?.items ?? [];
  const [queueIndex, setQueueIndex] = useState(0);
  const selectedIndex = Math.max(0, Math.min(queueIndex, queued.length - 1));
  const bufferedPayload = queued[selectedIndex];

  const sharedDraft = useSharedDraft(session, syncDrafts, promptDraft, setPromptDraft);
  useDraftPersistence(sessionScopeKey, promptDraft, draftRef);
  useEffect(() => () => {
    if (consumeMigratedDraft(sessionScopeKey)) return;
    writeSessionDraft(sessionScopeKey, draftRef.current);
  }, [sessionScopeKey]);

  const handleComposerSubmit = useCallback(
    async (payload: AgentHubComposerSubmitPayload, queue = true) => {
      const original = draftRef.current;
      const goal = canSendGoalNow && isCodexGoalCommand(payload.prompt);
      const defer = !goal && !canDeliverNow && (!canSteer || queue || payload.prompt.startsWith('/'));
      const accepted = defer ? await agentHub.queue.enqueue(payload) : await onDispatchPayload(payload, !goal && canSteer);
      if (!accepted) return;
      if (defer) triggerTactileFeedback('confirm');
      if (draftRef.current === original) {
        draftRef.current = '';
        setPromptDraft('');
        if (readSessionDraft(sessionScopeKey) === original) writeSessionDraft(sessionScopeKey, '');
        sharedDraft.clear();
      }
      if (payload.attachments) agentHub.queue.setAttachments(files => files.filter(file => !payload.attachments?.includes(file)));
    },
    [agentHub.queue, canDeliverNow, canSendGoalNow, canSteer, onDispatchPayload, sessionScopeKey, sharedDraft],
  );

  const handleInterrupt = useCallback(
    () => {
      if (!session.controlConnected || controlPending || session.executionState === 'releasing_control') return;
      void agentHub.sendSessionCommand({ action: 'interrupt' }, '中断当前轮次');
    },
    [agentHub, controlPending, session.controlConnected, session.executionState],
  );
  const handleFlushQueuedNow = useCallback(() => {
    if (bufferedPayload && canSteer && session.currentTurnId) void agentHub.queue.steer(bufferedPayload.id, session.currentTurnId);
  }, [agentHub.queue, bufferedPayload, canSteer, session.currentTurnId]);
  const handleEditQueued = useCallback(async () => {
    if (!bufferedPayload || !await agentHub.queue.remove(bufferedPayload.id)) return;
    const text = bufferedPayload.command.text;
    setPromptDraft(current => current ? `${current}\n${text}` : text);
    writeSessionDraft(sessionScopeKey, draftRef.current ? `${draftRef.current}\n${text}` : text);
    agentHub.queue.setAttachments(files => [...files, ...bufferedPayload.command.attachments ?? []]);
  }, [agentHub.queue, bufferedPayload, sessionScopeKey]);
  const handleCancelQueued = useCallback(
    () => { if (bufferedPayload) void agentHub.queue.remove(bufferedPayload.id); },
    [agentHub.queue, bufferedPayload],
  );
  const handleToast = useCallback((msg: string) => agentHub.pushToast?.(msg), [agentHub]);

  return (
    <>
      {sharedDraft.conflict && (
        <div className="ah-queued-banner" role="status">
          <span className="ah-queued-text">{isEn ? 'Other draft' : '另一端的草稿'} · {sharedDraft.conflict.text || (isEn ? 'Cleared' : '已清空')}</span>
          <div className="ah-queued-actions">
            <button type="button" className="remote-card-mini-copy" onClick={sharedDraft.keepLocal}>{isEn ? 'Keep mine' : '保留本机'}</button>
            <button type="button" className="remote-card-mini-copy" onClick={sharedDraft.useRemote}>{isEn ? 'Use other' : '使用另一端'}</button>
          </div>
        </div>
      )}
      <AgentHubComposer
        session={session}
        stageVisible={stageVisible}
        runnerLabel={runnerLabel}
        contextUsage={contextUsage}
        modelOptions={modelOptions}
        codexGoal={codexGoal}
        canSendGoalNow={canSendGoalNow}
        nativeCommands={nativeCommands}
        isMobile={isMobile}
        isEn={isEn}
        isRemoteRunning={isRemoteRunning}
        cmdBusy={cmdBusy}
        controlPending={controlPending}
        browserOnline={browserOnline}
        canDeliverNow={canDeliverNow}
        canSteer={canSteer}
        runningSend={runningSend}
        queueLength={queued.length}
        sendingQueued={agentHub.queue.busy || bufferedPayload?.state === 'sending'}
        queuedState={bufferedPayload?.state}
        queueIndex={selectedIndex}
        onQueueIndexChange={setQueueIndex}
        promptDraft={promptDraft}
        queuedPrompt={bufferedPayload?.command.text ?? ''}
        queuedAttachmentCount={bufferedPayload?.command.attachments?.length ?? 0}
        attachments={agentHub.queue.attachments}
        setAttachments={agentHub.queue.setAttachments}
        onPromptDraftChange={setPromptDraft}
        onSubmitPrompt={handleComposerSubmit}
        onInterrupt={handleInterrupt}
        onFlushQueuedNow={handleFlushQueuedNow}
        onEditQueued={handleEditQueued}
        onCancelQueued={handleCancelQueued}
        onToast={handleToast}
      />
    </>
  );
});
