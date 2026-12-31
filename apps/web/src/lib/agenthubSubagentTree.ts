/**
 * Osmat — Trusted Parent-Child Subagent Tree & Family Resolution (`agenthubSubagentTree.ts`).
 * Nests Antigravity, Codex, and Claude subagents under their parent session strictly by
 * trusted parent-child IDs and device (`runnerId`) scope — never by title — while keeping
 * orphan/late-arriving-parent, same-title independent, and historical sessions recoverable.
 * Author: Tanner
 */
import type {
  RemoteDiscoveryCandidate,
  RemoteRunnerInfo,
  RemoteSessionInfo,
  RemoteSubagentInfo,
} from './agenthubRemoteFold';
import type { AgentHubSidebarItem, SessionLiveStatus } from './agenthubSessionTree';
import {
  canonicalSubagentLookupKeys,
  inferClaudeSubagentParentId,
  isBetterBoundRemoteSession,
  mergeSubagentLists,
  parseDiscoverySubagents,
  parseParentProviderSessionId,
  RUNNING_EXECUTION_STATE_RE,
  subagentsEqual,
  WAITING_EXECUTION_STATE_RE,
} from './agenthubSubagentHelpers';

export {
  canonicalSubagentLookupKeys,
  inferClaudeSubagentParentId,
  parseDiscoverySubagents,
  parseParentProviderSessionId,
  subagentsEqual,
};

export interface AgentHubSidebarSubItem {
  key: string;
  kind: 'bound' | 'candidate';
  runnerId: string;
  hubSessionId?: string;
  providerSessionId: string;
  rawId?: string;
  title: string;
  kindLabel?: string;
  model?: string;
  lastActivityAtMs?: number;
  executionState: string;
  status: SessionLiveStatus;
  pendingCount: number;
  canOpen: boolean;
  depth: number;
  parentSubagentId?: string;
  boundSession?: RemoteSessionInfo;
  candidate?: RemoteDiscoveryCandidate;
}

export interface RemoteSubagentFamilyMember {
  providerSessionId: string;
  rawId?: string;
  title: string;
  kind?: string;
  model?: string;
  executionState: string;
  isRunning: boolean;
  isWaiting: boolean;
  depth: number;
  lastActivityAtMs?: number;
  hubSessionId?: string;
}

export interface RemoteSubagentFamily {
  runnerId: string;
  parentProviderSessionId: string;
  parentHubSessionId?: string;
  parentTitle: string;
  parentWorkspacePath: string;
  parentProvider: string;
  isViewingSubagent: boolean;
  activeSubagentId: string | null;
  subagents: RemoteSubagentFamilyMember[];
  runningCount: number;
}

function isOfflineGatewayHistory(bound?: RemoteSessionInfo): boolean {
  return Boolean(bound?.gatewayHistory && !bound.online);
}

function deriveSubagentStatus(
  executionState: string | undefined,
  runnerOnline: boolean,
  pendingCount: number,
  isEn: boolean,
): SessionLiveStatus {
  const st = (executionState ?? '').trim().toLowerCase();
  if (pendingCount > 0 || (runnerOnline && (st === 'awaiting_permission' || st === 'waiting_approval'))) {
    return { dotClass: 'waiting', badgeLabel: isEn ? 'Approval' : '待审批', badgeKind: 'waiting' };
  }
  if (runnerOnline && (st === 'awaiting_input' || st === 'waiting_input')) {
    return { dotClass: 'waiting', badgeLabel: isEn ? 'Input' : '待输入', badgeKind: 'waiting' };
  }
  if (runnerOnline && RUNNING_EXECUTION_STATE_RE.test(st)) {
    return { dotClass: 'running', badgeLabel: isEn ? 'Working' : '运行中', badgeKind: 'shimmer' };
  }
  return { dotClass: 'idle', badgeLabel: '', badgeKind: 'none' };
}

function liveStatusRank(status: SessionLiveStatus, pendingCount: number, executionState?: string): number {
  if (pendingCount > 0) return 4;
  if (status.dotClass === 'waiting') {
    const st = (executionState ?? '').trim().toLowerCase();
    if (st === 'awaiting_permission' || st === 'waiting_approval' || status.badgeLabel === 'Approval' || status.badgeLabel === '待审批') {
      return 4;
    }
    return 3;
  }
  if (status.dotClass === 'running') return 2;
  if (status.dotClass === 'reconnecting') return 1;
  return 0;
}

function elevateParentStatus(
  parent: AgentHubSidebarItem,
  children: ReadonlyArray<AgentHubSidebarSubItem>,
  isEn: boolean,
): SessionLiveStatus {
  const parentRank = liveStatusRank(parent.status, parent.pendingCount, parent.executionState);
  let bestChildRank = 0;
  for (const child of children) {
    const rank = liveStatusRank(child.status, child.pendingCount, child.executionState);
    if (rank >= 2 && rank > bestChildRank) bestChildRank = rank;
  }
  if (bestChildRank <= parentRank) return parent.status;
  if (bestChildRank === 4) {
    return { dotClass: 'waiting', badgeLabel: isEn ? 'Approval' : '待审批', badgeKind: 'waiting' };
  }
  if (bestChildRank === 3) {
    return { dotClass: 'waiting', badgeLabel: isEn ? 'Input' : '待输入', badgeKind: 'waiting' };
  }
  return { dotClass: 'running', badgeLabel: isEn ? 'Working' : '正在工作', badgeKind: 'shimmer' };
}

function subItemPriority(sub: AgentHubSidebarSubItem): number {
  if (sub.status.dotClass === 'waiting') return 3;
  if (sub.status.dotClass === 'running') return 2;
  return sub.kind === 'bound' ? 1 : 0;
}

/**
 * Nests known subagent items under their parent `AgentHubSidebarItem` within the same `runnerId`.
 * - Trusted links only: parent's `subagents[]`, explicit `parentProviderSessionId`, or `claude_sub_<parent>__<id>`.
 * - Missing/late-arriving parent: child stays at top level as an orphan (never dropped).
 * - Same-title independent sessions: never merged.
 */
export function nestSubagentSidebarItems(
  items: ReadonlyArray<AgentHubSidebarItem>,
  runners: ReadonlyArray<RemoteRunnerInfo>,
  isEn: boolean,
): AgentHubSidebarItem[] {
  if (items.length === 0) return [];
  if (
    !items.some(item => item.subagents.length || item.parentProviderSessionId || inferClaudeSubagentParentId(item.providerSessionId)) &&
    !runners.some(runner => runner.candidates?.some(candidate => candidate.subagents?.length))
  ) return items.slice();
  const itemByKey = new Map<string, AgentHubSidebarItem>();
  const itemByCanonical = new Map<string, AgentHubSidebarItem>();

  for (const item of items) {
    itemByKey.set(item.key, item);
    for (const ck of canonicalSubagentLookupKeys(item.runnerId, item.providerSessionId, item.agent)) {
      if (!itemByCanonical.has(ck)) itemByCanonical.set(ck, item);
    }
  }

  // Map: child canonical key -> parent sidebar item key + declared subagent metadata
  const parentByChildCanonical = new Map<string, { parentKey: string; meta?: RemoteSubagentInfo }>();

  const registerDeclaredSubagents = (
    runnerId: string,
    parentProviderSessionId: string,
    parentAgent: string,
    subs: ReadonlyArray<RemoteSubagentInfo>,
  ) => {
    const parentItem = canonicalSubagentLookupKeys(runnerId, parentProviderSessionId, parentAgent)
      .map((ck) => itemByCanonical.get(ck))
      .find(Boolean);
    if (!parentItem) return;
    for (const sub of subs) {
      for (const ck of canonicalSubagentLookupKeys(runnerId, sub.providerSessionId, parentAgent, sub.id)) {
        if (!parentByChildCanonical.has(ck)) {
          parentByChildCanonical.set(ck, { parentKey: parentItem.key, meta: sub });
        }
      }
    }
  };

  for (const item of items) {
    if (item.providerSessionId && item.subagents.length > 0) {
      registerDeclaredSubagents(item.runnerId, item.providerSessionId, item.agent, item.subagents);
    }
  }
  for (const runner of runners) {
    for (const cand of runner.candidates ?? []) {
      if (cand.subagents?.length) {
        registerDeclaredSubagents(runner.id, cand.providerSessionId, cand.provider, cand.subagents);
      }
    }
  }

  const findDirectParent = (item: AgentHubSidebarItem): { parent: AgentHubSidebarItem; meta?: RemoteSubagentInfo } | null => {
    for (const ck of canonicalSubagentLookupKeys(item.runnerId, item.providerSessionId, item.agent)) {
      const declared = parentByChildCanonical.get(ck);
      if (declared && declared.parentKey !== item.key) {
        const parent = itemByKey.get(declared.parentKey);
        if (parent) return { parent, meta: declared.meta };
      }
    }
    const explicitParentId = item.parentProviderSessionId || inferClaudeSubagentParentId(item.providerSessionId);
    if (explicitParentId) {
      for (const ck of canonicalSubagentLookupKeys(item.runnerId, explicitParentId, item.agent)) {
        const parent = itemByCanonical.get(ck);
        if (parent && parent.key !== item.key) return { parent };
      }
    }
    return null;
  };

  // Resolve each item to its root parent (cycle-safe, max 8 hops)
  const resolvedParentByItemKey = new Map<
    string,
    { rootKey: string; depth: number; meta?: RemoteSubagentInfo; ancestorOnline: boolean }
  >();
  const unresolvedParentCanonicalKeys = new Set<string>();
  for (const item of items) {
    const first = findDirectParent(item);
    if (!first) continue;
    const visited = new Set<string>([item.key]);
    let curr = first.parent;
    let distance = 1;
    let cycle = false;
    let nearestBoundAncestor: RemoteSessionInfo | undefined;
    for (let hop = 0; hop < 8; hop += 1) {
      if (visited.has(curr.key)) {
        cycle = true;
        break;
      }
      visited.add(curr.key);
      if (!nearestBoundAncestor && curr.boundSession) {
        nearestBoundAncestor = curr.boundSession;
      }
      const next = findDirectParent(curr);
      if (!next) break;
      curr = next.parent;
      distance += 1;
    }
    // Cycles and chains beyond the cap keep concrete rows visible without synthesized copies.
    if (cycle || curr.key === item.key || findDirectParent(curr)) {
      for (const ck of canonicalSubagentLookupKeys(item.runnerId, item.providerSessionId, item.agent)) unresolvedParentCanonicalKeys.add(ck);
      continue;
    }
    const ancestorOnline =
      item.runnerOnline &&
      !isOfflineGatewayHistory(nearestBoundAncestor ?? curr.boundSession);
    const depth = Math.min(8, Math.max(distance, first.meta?.depth ?? 1));
    resolvedParentByItemKey.set(item.key, { rootKey: curr.key, depth, meta: first.meta, ancestorOnline });
  }

  // Group nested child items under their root parent, deduplicating against parent.subagents[]
  const childrenByRootKey = new Map<string, AgentHubSidebarSubItem[]>();
  const childCanonicalsByRootKey = new Map<string, Set<string>>();

  for (const item of items) {
    const link = resolvedParentByItemKey.get(item.key);
    if (!link) continue;
    const list = childrenByRootKey.get(link.rootKey) ?? [];
    const seen = childCanonicalsByRootKey.get(link.rootKey) ?? new Set<string>();
    const meta = link.meta;
    const providerSessionId = item.providerSessionId || meta?.providerSessionId || item.hubSessionId || item.key;
    const childKeys = canonicalSubagentLookupKeys(item.runnerId, providerSessionId, item.agent, meta?.id);
    if (childKeys.some((ck) => seen.has(ck))) continue;
    for (const ck of childKeys) seen.add(ck);
    const status =
      !item.boundSession && !link.ancestorOnline
        ? deriveSubagentStatus(item.executionState, false, item.pendingCount, isEn)
        : item.status;

    const subItem: AgentHubSidebarSubItem = {
      key: item.key,
      kind: item.kind,
      runnerId: item.runnerId,
      hubSessionId: item.hubSessionId,
      providerSessionId,
      ...(meta?.id ? { rawId: meta.id } : {}),
      title: meta?.description || meta?.title || item.title,
      ...(meta?.kind ? { kindLabel: meta.kind } : {}),
      model: item.model ?? meta?.model,
      lastActivityAtMs: Math.max(item.lastActivityAtMs ?? 0, meta?.lastActivityAtMs ?? 0) || undefined,
      executionState: item.executionState,
      status,
      pendingCount: item.pendingCount,
      canOpen: item.canOpen,
      depth: link.depth,
      ...(meta?.parent ? { parentSubagentId: meta.parent } : {}),
      boundSession: item.boundSession,
      candidate: item.candidate,
    };
    list.push(subItem);
    childrenByRootKey.set(link.rootKey, list);
    childCanonicalsByRootKey.set(link.rootKey, seen);
  }

  const rootCanonicalsByKey = new Map<string, Set<string>>();
  const getRootCanonicals = (rootKey: string): Set<string> => {
    let keys = rootCanonicalsByKey.get(rootKey);
    if (!keys) {
      const rootItem = itemByKey.get(rootKey);
      keys = new Set(
        rootItem ? canonicalSubagentLookupKeys(rootItem.runnerId, rootItem.providerSessionId, rootItem.agent) : [],
      );
      rootCanonicalsByKey.set(rootKey, keys);
    }
    return keys;
  };

  const appendSynthesizedSubagents = (
    ownerItem: AgentHubSidebarItem,
    rootKey: string,
    list: AgentHubSidebarSubItem[],
    seen: Set<string>,
    baseDepth: number,
  ) => {
    if (ownerItem.subagents.length === 0) return;
    const rootCanonicals = getRootCanonicals(rootKey);
    const ownerLink = resolvedParentByItemKey.get(ownerItem.key);
    const ownerOnline = ownerItem.boundSession
      ? ownerItem.runnerOnline && !isOfflineGatewayHistory(ownerItem.boundSession)
      : (ownerLink ? ownerLink.ancestorOnline : ownerItem.runnerOnline);
    for (const sub of ownerItem.subagents) {
      const childKeys = canonicalSubagentLookupKeys(ownerItem.runnerId, sub.providerSessionId, ownerItem.agent, sub.id);
      if (childKeys.some((ck) => seen.has(ck) || rootCanonicals.has(ck) || unresolvedParentCanonicalKeys.has(ck))) continue;
      for (const ck of childKeys) seen.add(ck);
      const status = deriveSubagentStatus(sub.executionState, ownerOnline, 0, isEn);
      const depth = Math.min(8, Math.max(baseDepth + 1, sub.depth ?? baseDepth + 1));
      const synthCandidate: RemoteDiscoveryCandidate = {
        providerSessionId: sub.providerSessionId,
        workspacePath: ownerItem.boundSession?.workspacePath ?? ownerItem.candidate?.workspacePath ?? ownerItem.workspacePath,
        title: sub.description || sub.title || sub.kind || sub.providerSessionId.slice(0, 12),
        provider: ownerItem.agent,
        model: sub.model,
        totalTokens: sub.totalTokens,
        executionState: sub.executionState ?? 'idle',
        lastActivityAtMs: sub.lastActivityAtMs,
        resumable: false,
        parentProviderSessionId: ownerItem.providerSessionId,
      };
      list.push({
        key: `sub:${ownerItem.runnerId}:${sub.providerSessionId}`,
        kind: 'candidate',
        runnerId: ownerItem.runnerId,
        providerSessionId: sub.providerSessionId,
        ...(sub.id ? { rawId: sub.id } : {}),
        title: synthCandidate.title,
        ...(sub.kind ? { kindLabel: sub.kind } : {}),
        model: sub.model,
        lastActivityAtMs: sub.lastActivityAtMs,
        executionState: sub.executionState ?? 'idle',
        status,
        pendingCount: 0,
        canOpen: true,
        depth,
        ...(sub.parent ? { parentSubagentId: sub.parent } : {}),
        candidate: synthCandidate,
      });
    }
  };

  // Synthesize declared subagents belonging to nested items (e.g. depth-2+ grandchildren)
  for (const item of items) {
    const link = resolvedParentByItemKey.get(item.key);
    if (!link || item.subagents.length === 0) continue;
    const list = childrenByRootKey.get(link.rootKey) ?? [];
    const seen = childCanonicalsByRootKey.get(link.rootKey) ?? new Set<string>();
    appendSynthesizedSubagents(item, link.rootKey, list, seen, link.depth);
    childrenByRootKey.set(link.rootKey, list);
    childCanonicalsByRootKey.set(link.rootKey, seen);
  }

  // Build final top-level items, synthesizing any declared parent.subagents not already represented
  const out: AgentHubSidebarItem[] = [];
  for (const item of items) {
    if (resolvedParentByItemKey.has(item.key)) continue;
    const list = [...(childrenByRootKey.get(item.key) ?? [])];
    const seen = childCanonicalsByRootKey.get(item.key) ?? new Set<string>();

    appendSynthesizedSubagents(item, item.key, list, seen, 0);

    if (list.length === 0) {
      out.push(item);
      continue;
    }

    list.sort((a, b) =>
      subItemPriority(b) - subItemPriority(a) ||
      (b.lastActivityAtMs ?? 0) - (a.lastActivityAtMs ?? 0) ||
      a.title.localeCompare(b.title) ||
      a.key.localeCompare(b.key),
    );

    const childPending = list.reduce((sum, c) => sum + c.pendingCount, 0);
    const totalPending = item.pendingCount + childPending;
    const maxChildActivity = list.reduce((max, c) => Math.max(max, c.lastActivityAtMs ?? 0), 0);
    const mergedActivity = Math.max(item.lastActivityAtMs ?? 0, maxChildActivity) || item.lastActivityAtMs;
    const status = elevateParentStatus(item, list, isEn);

    out.push({
      ...item,
      ownActivity: { status: item.status, pendingCount: item.pendingCount },
      pendingCount: totalPending,
      lastActivityAtMs: mergedActivity,
      status,
      childItems: list,
    });
  }

  return out;
}

export function subItemMatchesQuery(sub: AgentHubSidebarSubItem, queryLower: string): boolean {
  if (!queryLower) return true;
  return `${sub.title} ${sub.kindLabel ?? ''} ${sub.model ?? ''} ${sub.providerSessionId} ${sub.rawId ?? ''}`
    .toLowerCase()
    .includes(queryLower);
}

export function sidebarItemMatchesQuery(item: AgentHubSidebarItem, queryLower: string): boolean {
  if (!queryLower) return true;
  const selfMatch = `${item.title} ${item.workspaceLeaf} ${item.workspacePath} ${item.agent} ${item.model ?? ''} ${item.runnerLabel}`
    .toLowerCase()
    .includes(queryLower);
  if (selfMatch) return true;
  return Boolean(item.childItems?.some((sub) => subItemMatchesQuery(sub, queryLower)));
}

/**
 * Resolves the parent-child family for `AgentHubSwarmPanel` on both desktop and mobile remote runners.
 * Works whether `currentSession` is the parent OR one of its child subagents.
 */
export function resolveRemoteSubagentFamily(
  runners: ReadonlyArray<RemoteRunnerInfo>,
  sessions: ReadonlyArray<RemoteSessionInfo>,
  currentSession: RemoteSessionInfo,
): RemoteSubagentFamily | null {
  const runnerId = currentSession.runnerId;
  const currentPid = currentSession.providerSessionId?.trim();
  if (!runnerId || !currentPid) return null;
  const runner = runners.find((r) => r.id === runnerId);
  const runnerOnline = runner ? runner.online : currentSession.online !== false;
  const isMemberOnline = (bound?: RemoteSessionInfo, ownerOnline = runnerOnline): boolean => {
    if (!runnerOnline) return false;
    if (!bound) return ownerOnline;
    if (!runner ? !bound.online : isOfflineGatewayHistory(bound)) return false;
    return true;
  };
  const pickExecState = (state: string | undefined): string | undefined => {
    const trimmed = state?.trim();
    return trimmed && trimmed.toLowerCase() !== 'unknown' ? trimmed : undefined;
  };
  const currentKeys = new Set(canonicalSubagentLookupKeys(runnerId, currentPid, currentSession.agent));

  const runnerSessions = sessions.filter((s) => s.runnerId === runnerId);
  const runnerCandidates = runner?.candidates ?? [];

  const boundByCanonical = new Map<string, RemoteSessionInfo>();
  for (const s of runnerSessions) {
    for (const k of canonicalSubagentLookupKeys(runnerId, s.providerSessionId, s.agent)) {
      const existing = boundByCanonical.get(k);
      if (!existing || isBetterBoundRemoteSession(s, existing, runner?.hostGeneration)) {
        boundByCanonical.set(k, s);
      }
    }
  }
  const candByCanonical = new Map<string, RemoteDiscoveryCandidate>();
  for (const c of runnerCandidates) {
    for (const k of canonicalSubagentLookupKeys(runnerId, c.providerSessionId, c.provider)) {
      if (!candByCanonical.has(k)) candByCanonical.set(k, c);
    }
  }
  const findBoundByCanonical = (pid: string, provider?: string, rawId?: string) => {
    let best: RemoteSessionInfo | undefined;
    for (const k of canonicalSubagentLookupKeys(runnerId, pid, provider, rawId)) {
      const hit = boundByCanonical.get(k);
      if (hit && (!best || isBetterBoundRemoteSession(hit, best, runner?.hostGeneration))) {
        best = hit;
      }
    }
    return best;
  };
  const findCandByCanonical = (pid: string, provider?: string, rawId?: string) => {
    for (const k of canonicalSubagentLookupKeys(runnerId, pid, provider, rawId)) {
      const hit = candByCanonical.get(k);
      if (hit) return hit;
    }
    return undefined;
  };
  const resolveDeclaredSubs = (
    bound: RemoteSessionInfo | undefined,
    cand: RemoteDiscoveryCandidate | undefined,
  ): ReadonlyArray<RemoteSubagentInfo> =>
    mergeSubagentLists(runnerId, bound?.agent || cand?.provider, bound?.subagents, cand?.subagents) ?? [];

  interface FamilyParentRef {
    pid: string;
    agent: string;
    bound?: RemoteSessionInfo;
    cand?: RemoteDiscoveryCandidate;
  }

  const findDirectParent = (
    pid: string,
    agent: string,
    bound?: RemoteSessionInfo,
    cand?: RemoteDiscoveryCandidate,
  ): FamilyParentRef | null => {
    const nodeKeys = new Set(canonicalSubagentLookupKeys(runnerId, pid, agent));
    for (const c of runnerCandidates) {
      if (!c.subagents?.length) continue;
      if (canonicalSubagentLookupKeys(runnerId, c.providerSessionId, c.provider).some((k) => nodeKeys.has(k))) continue;
      if (c.subagents.some((sub) =>
        canonicalSubagentLookupKeys(runnerId, sub.providerSessionId, c.provider, sub.id).some((k) => nodeKeys.has(k)),
      )) {
        const pBound = findBoundByCanonical(c.providerSessionId, c.provider);
        return {
          pid: pBound?.providerSessionId || c.providerSessionId,
          agent: pBound?.agent || c.provider,
          bound: pBound,
          cand: c,
        };
      }
    }
    for (const s of runnerSessions) {
      if (!s.providerSessionId || !s.subagents?.length) continue;
      if (canonicalSubagentLookupKeys(runnerId, s.providerSessionId, s.agent).some((k) => nodeKeys.has(k))) continue;
      if (s.subagents.some((sub) =>
        canonicalSubagentLookupKeys(runnerId, sub.providerSessionId, s.agent, sub.id).some((k) => nodeKeys.has(k)),
      )) {
        const pBound = findBoundByCanonical(s.providerSessionId, s.agent) ?? s;
        const pPid = pBound.providerSessionId || s.providerSessionId;
        const pAgent = pBound.agent || s.agent;
        const pCand = findCandByCanonical(pPid, pAgent);
        return { pid: pPid, agent: pAgent, bound: pBound, cand: pCand };
      }
    }
    const explicitParentId =
      bound?.parentProviderSessionId || cand?.parentProviderSessionId || inferClaudeSubagentParentId(pid);
    if (explicitParentId) {
      const pBound = findBoundByCanonical(explicitParentId, agent);
      const pCand = findCandByCanonical(explicitParentId, agent);
      if (pBound || pCand) {
        const pPid = pBound?.providerSessionId || pCand?.providerSessionId || explicitParentId;
        const pAgent = pBound?.agent || pCand?.provider || agent;
        if (!canonicalSubagentLookupKeys(runnerId, pPid, pAgent).some((k) => nodeKeys.has(k))) {
          return { pid: pPid, agent: pAgent, bound: pBound, cand: pCand };
        }
      }
    }
    return null;
  };

  // BFS-expand all descendant subagents (cycle-safe, max depth 8)
  const buildMembers = (
    rootPid: string,
    rootAgent: string,
    rootDeclaredSubs: ReadonlyArray<RemoteSubagentInfo>,
    rootOnline: boolean,
  ): RemoteSubagentFamilyMember[] => {
    const members: RemoteSubagentFamilyMember[] = [];
    const seen = new Set<string>(canonicalSubagentLookupKeys(runnerId, rootPid, rootAgent));
    const queue: Array<{
      pid: string;
      agent: string;
      depth: number;
      declaredSubs: ReadonlyArray<RemoteSubagentInfo>;
      online: boolean;
    }> = [
      { pid: rootPid, agent: rootAgent, depth: 0, declaredSubs: rootDeclaredSubs, online: rootOnline },
    ];
    const addMember = (
      m: RemoteSubagentFamilyMember,
      agent: string,
      declaredSubs: ReadonlyArray<RemoteSubagentInfo>,
      online: boolean,
      rawId?: string,
    ) => {
      const keys = canonicalSubagentLookupKeys(runnerId, m.providerSessionId, agent, rawId);
      if (keys.some((k) => seen.has(k))) return;
      for (const k of keys) seen.add(k);
      members.push(m);
      if (m.depth < 8) queue.push({ pid: m.providerSessionId, agent, depth: m.depth, declaredSubs, online });
    };

    for (let head = 0; head < queue.length; head += 1) {
      const node = queue[head]!;
      const nextDepth = Math.min(8, node.depth + 1);

      for (const sub of node.declaredSubs) {
        const bound = findBoundByCanonical(sub.providerSessionId, node.agent, sub.id);
        const cand = findCandByCanonical(sub.providerSessionId, node.agent, sub.id);
        const execState =
          pickExecState(bound?.executionState) ??
          pickExecState(cand?.executionState) ??
          sub.executionState ??
          'idle';
        const memberOnline = isMemberOnline(bound, node.online);
        const memberAgent = bound?.agent || cand?.provider || node.agent;
        addMember({
          providerSessionId: bound?.providerSessionId || sub.providerSessionId,
          rawId: sub.id,
          title: sub.description || sub.title || bound?.title || sub.kind || sub.providerSessionId.slice(0, 12),
          kind: sub.kind,
          model: bound?.model ?? sub.model,
          executionState: execState,
          isRunning: memberOnline && (RUNNING_EXECUTION_STATE_RE.test(execState) || Boolean(bound?.desktopActive || cand?.desktopActive)),
          isWaiting: memberOnline && WAITING_EXECUTION_STATE_RE.test(execState),
          depth: Math.min(8, Math.max(nextDepth, sub.depth ?? nextDepth)),
          lastActivityAtMs: Math.max(bound?.lastActivityAtMs ?? 0, cand?.lastActivityAtMs ?? 0, sub.lastActivityAtMs ?? 0) || undefined,
          hubSessionId: bound?.hubSessionId,
        }, memberAgent, resolveDeclaredSubs(bound, cand), memberOnline, sub.id);
      }

      const nodeKeys = new Set(canonicalSubagentLookupKeys(runnerId, node.pid, node.agent));
      for (const s of runnerSessions) {
        const pid = s.providerSessionId;
        if (!pid) continue;
        const pRef = s.parentProviderSessionId || inferClaudeSubagentParentId(pid);
        if (!pRef || !canonicalSubagentLookupKeys(runnerId, pRef, s.agent).some((k) => nodeKeys.has(k))) continue;
        const best = findBoundByCanonical(pid, s.agent) ?? s;
        const bestPid = best.providerSessionId || pid;
        const cand = findCandByCanonical(bestPid, best.agent);
        const execState = pickExecState(best.executionState) ?? pickExecState(cand?.executionState) ?? 'idle';
        const memberOnline = isMemberOnline(best, node.online);
        addMember({
          providerSessionId: bestPid,
          title: best.title,
          model: best.model,
          executionState: execState,
          isRunning: memberOnline && (RUNNING_EXECUTION_STATE_RE.test(execState) || Boolean(best.desktopActive || cand?.desktopActive)),
          isWaiting: memberOnline && WAITING_EXECUTION_STATE_RE.test(execState),
          depth: nextDepth,
          lastActivityAtMs: Math.max(best.lastActivityAtMs ?? 0, cand?.lastActivityAtMs ?? 0) || undefined,
          hubSessionId: best.hubSessionId,
        }, best.agent, resolveDeclaredSubs(best, cand), memberOnline);
      }

      for (const c of runnerCandidates) {
        const pRef = c.parentProviderSessionId || inferClaudeSubagentParentId(c.providerSessionId);
        if (!pRef || !canonicalSubagentLookupKeys(runnerId, pRef, c.provider).some((k) => nodeKeys.has(k))) continue;
        const bound = findBoundByCanonical(c.providerSessionId, c.provider);
        const execState = pickExecState(bound?.executionState) ?? pickExecState(c.executionState) ?? 'idle';
        const memberOnline = isMemberOnline(bound, node.online);
        const memberAgent = bound?.agent || c.provider;
        addMember({
          providerSessionId: bound?.providerSessionId || c.providerSessionId,
          title: bound?.title || c.title || c.providerSessionId.slice(0, 12),
          model: bound?.model ?? c.model,
          executionState: execState,
          isRunning: memberOnline && (RUNNING_EXECUTION_STATE_RE.test(execState) || Boolean(bound?.desktopActive || c.desktopActive)),
          isWaiting: memberOnline && WAITING_EXECUTION_STATE_RE.test(execState),
          depth: nextDepth,
          lastActivityAtMs: Math.max(bound?.lastActivityAtMs ?? 0, c.lastActivityAtMs ?? 0) || undefined,
          hubSessionId: bound?.hubSessionId,
        }, memberAgent, resolveDeclaredSubs(bound, c), memberOnline);
      }
    }

    members.sort((a, b) =>
      Number(b.isWaiting) - Number(a.isWaiting) ||
      Number(b.isRunning) - Number(a.isRunning) ||
      (b.lastActivityAtMs ?? 0) - (a.lastActivityAtMs ?? 0) ||
      a.title.localeCompare(b.title),
    );
    return members;
  };

  // 1. Check if currentSession is a child/grandchild and walk up to its root parent (cycle-safe, max 8 hops)
  const selfCand = findCandByCanonical(currentPid, currentSession.agent);
  const firstParent = findDirectParent(currentPid, currentSession.agent, currentSession, selfCand);
  if (firstParent) {
    const visited = new Set<string>(currentKeys);
    let rootRef = firstParent;
    let cycle = false;
    for (let hop = 0; hop < 8; hop += 1) {
      const keys = canonicalSubagentLookupKeys(runnerId, rootRef.pid, rootRef.agent);
      if (keys.some((k) => visited.has(k))) {
        cycle = true;
        break;
      }
      for (const k of keys) visited.add(k);
      const next = findDirectParent(rootRef.pid, rootRef.agent, rootRef.bound, rootRef.cand);
      if (!next) break;
      rootRef = next;
    }
    if (!cycle) {
      const members = buildMembers(
        rootRef.pid,
        rootRef.agent,
        resolveDeclaredSubs(rootRef.bound, rootRef.cand),
        isMemberOnline(rootRef.bound),
      );
      return {
        runnerId,
        parentProviderSessionId: rootRef.pid,
        parentHubSessionId: rootRef.bound?.hubSessionId,
        parentTitle: rootRef.bound?.title || rootRef.cand?.title || rootRef.pid.slice(0, 12),
        parentWorkspacePath: rootRef.bound?.workspacePath || rootRef.cand?.workspacePath || currentSession.workspacePath,
        parentProvider: rootRef.agent,
        isViewingSubagent: true,
        activeSubagentId: currentPid,
        subagents: members,
        runningCount: members.filter((m) => m.isRunning).length,
      };
    }
  }

  // 2. Otherwise, check if currentSession is a parent with subagents
  const members = buildMembers(
    currentPid,
    currentSession.agent,
    resolveDeclaredSubs(currentSession, selfCand),
    isMemberOnline(currentSession),
  );
  if (members.length === 0) return null;

  return {
    runnerId,
    parentProviderSessionId: currentPid,
    parentHubSessionId: currentSession.hubSessionId,
    parentTitle: currentSession.title,
    parentWorkspacePath: currentSession.workspacePath,
    parentProvider: currentSession.agent,
    isViewingSubagent: false,
    activeSubagentId: null,
    subagents: members,
    runningCount: members.filter((m) => m.isRunning).length,
  };
}
