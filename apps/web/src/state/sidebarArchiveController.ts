import type { AgentHubSidebarItem } from '../lib/agenthubSessionTree';
import type { Conversation } from '../lib/conversationList';
import {
  buildRemoteArchiveKeys,
  getActiveArchiveScope,
  popArchiveUndoForScope,
  pushArchiveUndo,
  type ArchiveUndoEntry,
  type RemoteArchivableRef,
} from './archivedSessionsStore';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { captureGatewayScopeGuard } from './productGatewaySwitch';

export interface SidebarArchiveDeps {
  showArchived: boolean;
  isEn: boolean;
  archiveLocation: string;
  activeSessionId: string;
  isRemoteArchived: (ref: RemoteArchivableRef) => boolean;
  archiveOne: (ref: RemoteArchivableRef) => boolean;
  unarchiveOne: (ref: RemoteArchivableRef) => boolean;
  archiveMany: (refs: ReadonlyArray<RemoteArchivableRef>) => number;
  unarchiveMany: (refs: ReadonlyArray<RemoteArchivableRef>) => number;
  archiveLocalSession: (id: string, archived?: boolean, fromMirror?: boolean) => Promise<boolean>;
  selectSession: (id: string) => void;
  pushToast: (message: string, actionLabel?: string, onAction?: () => void) => void;
}

export interface SidebarArchiveController {
  runLatestUndo: () => Promise<void>;
  toggleRemoteArchive: (item: AgentHubSidebarItem) => void;
  archiveLocalSession: (sessionId: string, archived?: boolean, fromMirror?: boolean) => Promise<boolean>;
  applyBatchArchive: (picked: readonly Conversation[]) => Promise<void>;
}

export function createSidebarArchiveController(
  undoStack: ArchiveUndoEntry[],
  getDeps: () => SidebarArchiveDeps,
): SidebarArchiveController {
  const undoLabel = () => (getDeps().isEn ? 'Undo' : '撤销');
  const getScopedArchiveKey = (): string => {
    const { scopeKey, scopeEpoch, gatewayBaseUrl } = captureGatewayScopeGuard().snapshot;
    return `${getActiveArchiveScope()}|${scopeKey}|${scopeEpoch}|${gatewayBaseUrl}`;
  };

  const runLatestUndo = async (): Promise<void> => {
    const currentScope = getScopedArchiveKey();
    const entry = popArchiveUndoForScope(undoStack, currentScope);
    if (!entry) return;
    const deps = getDeps();
    if (entry.remoteRefs.length > 0) {
      if (entry.targetArchived) deps.archiveMany(entry.remoteRefs);
      else deps.unarchiveMany(entry.remoteRefs);
    }
    for (let i = entry.localSessionIds.length - 1; i >= 0; i -= 1) {
      if (getScopedArchiveKey() !== currentScope) break;
      const id = entry.localSessionIds[i]!;
      const ok = await deps.archiveLocalSession(id, entry.targetArchived, true);
      if (getScopedArchiveKey() !== currentScope) break;
      if (ok && entry.targetArchived && getDeps().activeSessionId === id) {
        getDeps().selectSession('');
      }
    }
  };

  const toggleRemoteArchive = (item: AgentHubSidebarItem): void => {
    const deps = getDeps();
    triggerTactileFeedback('tick');
    const capturedScope = getScopedArchiveKey();
    if (deps.showArchived) {
      if (!deps.unarchiveOne(item)) return;
      pushArchiveUndo(undoStack, {
        scope: capturedScope,
        targetArchived: true,
        remoteRefs: [item],
        localSessionIds: [],
      });
      deps.pushToast((deps.isEn ? 'Session restored' : '已恢复会话') + deps.archiveLocation, undoLabel(), () => {
        void runLatestUndo();
      });
    } else {
      if (!deps.archiveOne(item)) return;
      pushArchiveUndo(undoStack, {
        scope: capturedScope,
        targetArchived: false,
        remoteRefs: [item],
        localSessionIds: [],
      });
      deps.pushToast((deps.isEn ? 'Session archived' : '已归档会话') + deps.archiveLocation, undoLabel(), () => {
        void runLatestUndo();
      });
    }
  };

  const archiveLocalSession = async (
    sessionId: string,
    archived = true,
    fromMirror = false,
  ): Promise<boolean> => {
    const deps = getDeps();
    if (fromMirror) return deps.archiveLocalSession(sessionId, archived, true);
    triggerTactileFeedback('tick');
    const capturedScope = getScopedArchiveKey();
    const ok = await deps.archiveLocalSession(sessionId, archived, true);
    if (!ok) {
      const latest = getDeps();
      if (getScopedArchiveKey() === capturedScope) {
        latest.pushToast(
          archived
            ? (latest.isEn ? 'Failed to archive conversation' : '归档对话失败，请检查服务连接')
            : (latest.isEn ? 'Failed to restore conversation' : '恢复对话失败，请检查服务连接'),
        );
      }
      return false;
    }
    if (getScopedArchiveKey() !== capturedScope) return true;
    const latest = getDeps();
    if (archived && latest.activeSessionId === sessionId) {
      latest.selectSession('');
    }
    pushArchiveUndo(undoStack, {
      scope: capturedScope,
      targetArchived: !archived,
      remoteRefs: [],
      localSessionIds: [sessionId],
    });
    latest.pushToast(
      archived
        ? (latest.isEn ? 'Conversation archived' : '对话已移入归档')
        : (latest.isEn ? 'Conversation restored' : '已恢复对话'),
      undoLabel(),
      () => {
        void runLatestUndo();
      },
    );
    return true;
  };

  const applyBatchArchive = async (picked: readonly Conversation[]): Promise<void> => {
    if (picked.length === 0) return;
    triggerTactileFeedback('confirm');
    const deps = getDeps();
    const capturedScope = getScopedArchiveKey();
    const targetArchived = !deps.showArchived;
    const remoteItems = picked.filter((item): item is AgentHubSidebarItem => item.kind !== 'local');
    const appliedRemoteRefs = remoteItems.filter((ref) =>
      buildRemoteArchiveKeys(ref).length > 0 && (targetArchived ? !deps.isRemoteArchived(ref) : deps.isRemoteArchived(ref)),
    );
    const remoteCount = targetArchived
      ? deps.archiveMany(appliedRemoteRefs)
      : deps.unarchiveMany(appliedRemoteRefs);
    const appliedLocalIds: string[] = [];
    for (const item of picked) {
      if (item.kind === 'local') {
        if (getScopedArchiveKey() !== capturedScope) break;
        const ok = await deps.archiveLocalSession(item.session.sessionId, targetArchived, true);
        if (getScopedArchiveKey() !== capturedScope) break;
        if (ok) {
          appliedLocalIds.push(item.session.sessionId);
          if (targetArchived && getDeps().activeSessionId === item.session.sessionId) {
            getDeps().selectSession('');
          }
        }
      }
    }
    const totalCount = remoteCount + appliedLocalIds.length;
    if (totalCount === 0 || getScopedArchiveKey() !== capturedScope) return;
    pushArchiveUndo(undoStack, {
      scope: capturedScope,
      targetArchived: !targetArchived,
      remoteRefs: remoteCount > 0 ? appliedRemoteRefs : [],
      localSessionIds: appliedLocalIds,
    });
    const latest = getDeps();
    latest.pushToast((deps.showArchived
      ? (latest.isEn ? `Restored ${totalCount} conversations` : `已恢复 ${totalCount} 个对话`)
      : (latest.isEn ? `Archived ${totalCount} conversations` : `已归档 ${totalCount} 个对话`)) + latest.archiveLocation, undoLabel(), () => {
      void runLatestUndo();
    });
  };

  return {
    runLatestUndo,
    toggleRemoteArchive,
    archiveLocalSession,
    applyBatchArchive,
  };
}
