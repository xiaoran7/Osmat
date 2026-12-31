/**
 * Structural-sharing row reference stability helper (`sidebarRowStability.ts`).
 * Reconciles newly built `Conversation` arrays against the previous committed map
 * keyed by `conversationSelectionKey` so unchanged rows keep their exact object
 * reference and preserve `React.memo` on `SidebarSessionRow`.
 * Author: Tanner
 */
import type {
  AgentHubSidebarItem,
  AgentHubSidebarSubItem,
  SessionLiveStatus,
} from './agenthubSessionTree';
import type { RemoteRunnerInfo } from './agenthubRemoteClient';
import { uniqueRunnerDevices } from './agenthubRunnerLabels';
import { canonicalSubagentLookupKeys } from './agenthubSubagentTree';
import { conversationSelectionKey, type Conversation } from './conversationList';
import type { ActiveRemoteTarget } from '../state/useAgentHubActions';

export function sortSidebarRunners(
  runners: readonly RemoteRunnerInfo[],
  verifiedLocalRunnerId: string | null | undefined,
): RemoteRunnerInfo[] {
  return uniqueRunnerDevices(runners, verifiedLocalRunnerId)
    .map((runner) => (runner.localDirect && runner.id !== verifiedLocalRunnerId ? { ...runner, localDirect: false } : runner))
    .sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return (a.deviceName || a.id).localeCompare(b.deviceName || b.id);
    });
}

function isStatusEqual(a: SessionLiveStatus, b: SessionLiveStatus): boolean {
  return a.dotClass === b.dotClass && a.badgeKind === b.badgeKind && a.badgeLabel === b.badgeLabel;
}

function areSubItemsEqual(
  a: readonly AgentHubSidebarSubItem[] | undefined,
  b: readonly AgentHubSidebarSubItem[] | undefined,
): boolean {
  if (a === b) return true;
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA !== lenB) return false;
  if (lenA === 0) return true;
  for (let i = 0; i < lenA; i += 1) {
    const left = a![i]!;
    const right = b![i]!;
    if (
      left.key !== right.key ||
      left.kind !== right.kind ||
      left.runnerId !== right.runnerId ||
      left.hubSessionId !== right.hubSessionId ||
      left.providerSessionId !== right.providerSessionId ||
      left.rawId !== right.rawId ||
      left.title !== right.title ||
      left.kindLabel !== right.kindLabel ||
      left.model !== right.model ||
      left.depth !== right.depth ||
      left.executionState !== right.executionState ||
      left.canOpen !== right.canOpen ||
      left.pendingCount !== right.pendingCount ||
      !isStatusEqual(left.status, right.status)
    ) {
      return false;
    }
  }
  return true;
}

function areRemoteDisplayFieldsEqual(a: AgentHubSidebarItem, b: AgentHubSidebarItem): boolean {
  return (
    a.hubSessionId === b.hubSessionId &&
    a.providerSessionId === b.providerSessionId &&
    a.boundSession?.hostGeneration === b.boundSession?.hostGeneration &&
    a.boundSession?.currentTurnId === b.boundSession?.currentTurnId &&
    a.runnerOnline === b.runnerOnline &&
    a.executionState === b.executionState &&
    a.controlConnected === b.controlConnected &&
    a.desktopActive === b.desktopActive &&
    a.candidate?.providerSessionId === b.candidate?.providerSessionId &&
    a.candidate?.workspacePath === b.candidate?.workspacePath &&
    a.pendingCount === b.pendingCount &&
    isStatusEqual(a.status, b.status) &&
    areSubItemsEqual(a.childItems, b.childItems)
  );
}

function areMirrorItemsEqual(
  a: AgentHubSidebarItem | undefined,
  b: AgentHubSidebarItem | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.key === b.key &&
    a.runnerId === b.runnerId &&
    areRemoteDisplayFieldsEqual(a, b)
  );
}

export function areConversationsDisplayEqual(prev: Conversation, next: Conversation): boolean {
  if (prev === next) return true;
  if (
    prev.kind !== next.kind ||
    prev.key !== next.key ||
    prev.runnerId !== next.runnerId ||
    prev.runnerLabel !== next.runnerLabel ||
    prev.title !== next.title ||
    prev.agent !== next.agent ||
    prev.normalizedAgent !== next.normalizedAgent ||
    prev.workspacePath !== next.workspacePath ||
    prev.workspaceLeaf !== next.workspaceLeaf ||
    prev.model !== next.model ||
    prev.lastActivityAtMs !== next.lastActivityAtMs ||
    prev.canOpen !== next.canOpen ||
    prev.pendingCount !== next.pendingCount ||
    !isStatusEqual(prev.status, next.status)
  ) {
    return false;
  }

  if (prev.kind === 'local' && next.kind === 'local') {
    return (
      prev.session.sessionId === next.session.sessionId &&
      prev.session.title === next.session.title &&
      Boolean(prev.session.pinned) === Boolean(next.session.pinned) &&
      Boolean(prev.session.archived) === Boolean(next.session.archived) &&
      (prev.session.groupId ?? null) === (next.session.groupId ?? null) &&
      prev.session.workspacePath === next.session.workspacePath &&
      prev.session.workspaceLabel === next.session.workspaceLabel &&
      prev.session.activeLeafId === next.session.activeLeafId &&
      areMirrorItemsEqual(prev.mirror, next.mirror)
    );
  }

  if (prev.kind !== 'local' && next.kind !== 'local') {
    return areRemoteDisplayFieldsEqual(prev, next);
  }

  return false;
}

export interface ReconciledConversationsResult {
  items: Conversation[];
  byKey: Map<string, Conversation>;
  reusedCount: number;
}

export function reconcileConversations(
  prevByKey: ReadonlyMap<string, Conversation>,
  nextItems: readonly Conversation[],
): ReconciledConversationsResult {
  const byKey = new Map<string, Conversation>();
  const items = new Array<Conversation>(nextItems.length);
  let reusedCount = 0;

  for (let i = 0; i < nextItems.length; i += 1) {
    const next = nextItems[i]!;
    const selectionKey = conversationSelectionKey(next);
    const prev = prevByKey.get(selectionKey);
    if (prev && areConversationsDisplayEqual(prev, next)) {
      items[i] = prev;
      byKey.set(selectionKey, prev);
      reusedCount += 1;
    } else {
      items[i] = next;
      byKey.set(selectionKey, next);
    }
  }

  return { items, byKey, reusedCount };
}

export interface SidebarRowRenderContext {
  activeTarget: ActiveRemoteTarget | null;
  activeSessionId: string;
  activeProviderKey?: string;
  activeCanonicalKeys: ReadonlySet<string> | null;
  hasActiveRetry: boolean;
  batchMode: boolean;
  batchSelectedKeys: ReadonlySet<string>;
  renamingId: string | null;
}

export function buildSidebarRowRenderContext(params: {
  activeTarget: ActiveRemoteTarget | null;
  activeSessionId: string;
  activeSessionProviderId?: string;
  activeSessionAgent?: string;
  hasActiveRetry: boolean;
  batchMode: boolean;
  batchSelectedKeys: ReadonlySet<string>;
  renamingId: string | null;
}): SidebarRowRenderContext {
  return {
    activeTarget: params.activeTarget,
    activeSessionId: params.activeSessionId,
    activeProviderKey: params.activeSessionProviderId?.toLowerCase(),
    activeCanonicalKeys: params.activeTarget && params.activeSessionProviderId
      ? new Set(canonicalSubagentLookupKeys(
          params.activeTarget.runnerId,
          params.activeSessionProviderId,
          params.activeSessionAgent,
        ))
      : null,
    hasActiveRetry: params.hasActiveRetry,
    batchMode: params.batchMode,
    batchSelectedKeys: params.batchSelectedKeys,
    renamingId: params.renamingId,
  };
}

export function resolveSidebarRowRenderState(
  item: Conversation,
  selectionKey: string,
  ctx: SidebarRowRenderContext,
) {
  const source = item.kind === 'local' ? item.mirror : item;
  const isSelected = !ctx.batchMode && (ctx.activeTarget
    ? source?.runnerId === ctx.activeTarget.runnerId &&
      (source.hubSessionId === ctx.activeTarget.hubSessionId ||
        (!!source.providerSessionId && ctx.activeProviderKey === source.providerSessionId.toLowerCase()))
    : item.kind === 'local' && item.session.sessionId === ctx.activeSessionId);
  const selectedChild = !ctx.batchMode && ctx.activeTarget && source?.childItems?.length
    ? source.childItems.find((sub) =>
        sub.runnerId === ctx.activeTarget!.runnerId &&
        (sub.hubSessionId === ctx.activeTarget!.hubSessionId ||
          (ctx.activeCanonicalKeys !== null &&
            canonicalSubagentLookupKeys(sub.runnerId, sub.providerSessionId, item.agent, sub.rawId)
              .some((ck) => ctx.activeCanonicalKeys!.has(ck)))))
    : undefined;
  const isChecked = ctx.batchMode && ctx.batchSelectedKeys.has(selectionKey);
  const reconnecting = isSelected && item.status.dotClass === 'running' && ctx.hasActiveRetry;
  const isRenaming = item.kind === 'local' && ctx.renamingId === item.session.sessionId;
  return {
    isSelected,
    selectedChildKey: selectedChild?.key ?? null,
    isChecked,
    reconnecting,
    isRenaming,
  };
}
