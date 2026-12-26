import type { AgentHubSidebarSubItem } from '../lib/agenthubSessionTree';
import { conversationSelectionKey, type Conversation } from '../lib/conversationList';
import type { AgentHubGlobalStore } from './useAgentHubStore';
import { triggerTactileFeedback } from '../utils/interactionPhysics';

export interface SidebarOpenSessionDeps {
  batchMode: boolean;
  isMobile: boolean;
  onOpenLocalSession?: (sessionId: string) => void;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
  selectLocalSession: (sessionId: string) => void;
  setDrawerOpen: (open: boolean) => void;
  selectRemoteSession: (runnerId: string, hubSessionId: string) => void;
  runners: readonly AgentHubGlobalStore['runners'][number][];
  resumeCandidate: AgentHubGlobalStore['resumeCandidate'];
}

export function openSidebarSubagent(
  sub: AgentHubSidebarSubItem,
  deps: SidebarOpenSessionDeps,
): void {
  if (!sub.canOpen) return;
  triggerTactileFeedback('tick');
  if (sub.kind === 'bound' && sub.hubSessionId) {
    if (deps.onOpenRemoteSession) deps.onOpenRemoteSession(sub.runnerId, sub.hubSessionId);
    else deps.selectRemoteSession(sub.runnerId, sub.hubSessionId);
    if (deps.isMobile) deps.setDrawerOpen(false);
    return;
  }
  if (sub.candidate) {
    const runner = deps.runners.find((r) => r.id === sub.runnerId);
    if (!runner) return;
    if (deps.isMobile) deps.setDrawerOpen(false);
    void deps.resumeCandidate(runner, sub.candidate, {
      onOptimisticOpen: (rid, hid) => {
        if (deps.onOpenRemoteSession) deps.onOpenRemoteSession(rid, hid);
        else deps.selectRemoteSession(rid, hid);
      },
    });
  }
}

export function openSidebarConversation(
  item: Conversation,
  deps: SidebarOpenSessionDeps,
  toggleBatchKey: (key: string) => void,
): void {
  if (deps.batchMode) {
    triggerTactileFeedback('tick');
    toggleBatchKey(conversationSelectionKey(item));
    return;
  }
  if (!item.canOpen) return;
  triggerTactileFeedback('tick');
  if (item.kind === 'local') {
    if (deps.onOpenLocalSession) deps.onOpenLocalSession(item.session.sessionId);
    else deps.selectLocalSession(item.session.sessionId);
    return;
  }
  if (item.kind === 'bound' && item.hubSessionId) {
    if (deps.onOpenRemoteSession) deps.onOpenRemoteSession(item.runnerId, item.hubSessionId);
    else deps.selectRemoteSession(item.runnerId, item.hubSessionId);
    if (deps.isMobile) deps.setDrawerOpen(false);
    return;
  }
  if (item.kind === 'candidate' && item.candidate) {
    const runner = deps.runners.find((r) => r.id === item.runnerId);
    if (!runner) return;
    if (deps.isMobile) deps.setDrawerOpen(false);
    void deps.resumeCandidate(runner, item.candidate, {
      onOptimisticOpen: (rid, hid) => {
        if (deps.onOpenRemoteSession) deps.onOpenRemoteSession(rid, hid);
        else deps.selectRemoteSession(rid, hid);
      },
    });
  }
}
