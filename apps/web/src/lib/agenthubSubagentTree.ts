/**
 * Osmat — Trusted Parent-Child Subagent Tree & Family Resolution (`agenthubSubagentTree.ts`).
 * Nests Antigravity, Codex, and Claude subagents under their parent session strictly by
 * trusted parent-child IDs and device (`runnerId`) scope — never by title — while keeping
 * orphan/late-arriving-parent, same-title independent, and historical sessions recoverable.
 * Author: Tanner
 */
import {
  formatSubagentKind,
  formatSubagentTitle,
  isSubagentRunning,
  subagentPreviewSessionId,
  type DiscoverySubagent,
} from '@xiaoran7/agenthub-remote-core/subagents';
import type {
  RemoteDiscoveryCandidate,
  RemoteRunnerInfo,
  RemoteSessionInfo,
  RemoteSubagentInfo,
} from './agenthubRemoteFold';
import type { AgentHubSidebarItem, SessionLiveStatus } from './agenthubSessionTree';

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

const CLAUDE_SUB_ID_RE = /^claude_sub_(.+?)__(.+)$/i;

export function parseParentProviderSessionId(raw: Record<string, unknown> | null | undefined): string | undefined {
  if (!raw) return undefined;
  const candidate =
    raw.parent_provider_session_id ??
    raw.parentProviderSessionId ??
    raw.parent_session_id ??
    raw.parentSessionId;
  if (typeof candidate !== 'string') return undefined;
  const clean = candidate.trim();
  return clean || undefined;
}

export function inferClaudeSubagentParentId(providerSessionId: string | undefined): string | undefined {
  const clean = (providerSessionId ?? '').trim();
  if (!clean) return undefined;
  const m = CLAUDE_SUB_ID_RE.exec(clean);
  if (!m?.[1]) return undefined;
  return `claude_${m[1]}`;
}

/**
 * Generates runner-scoped canonical lookup keys for a session or subagent ID.
 * Handles provider prefix variants (`antigravity_`, `ag_`, `claude_`) strictly within the same `runnerId`.
 * Never uses titles or cross-runner keys.
 */
export function canonicalSubagentLookupKeys(
  runnerId: string,
  providerSessionId: string | undefined,
  provider?: string,
  rawSubId?: string,
): string[] {
  if (!runnerId) return [];
  const keys = new Set<string>();
  const add = (id: string | undefined) => {
    const clean = (id ?? '').trim().toLowerCase();
    if (!clean) return;
    keys.add(`${runnerId}/${clean}`);
    const prov = (provider ?? '').trim().toLowerCase();
    const isAg = prov.includes('antigravity') || prov === 'agy' || clean.startsWith('antigravity_') || clean.startsWith('ag_');
    if (isAg) {
      const stripped = clean.replace(/^(?:antigravity|ag)[_:-]/, '');
      if (stripped) {
        keys.add(`${runnerId}/${stripped}`);
        keys.add(`${runnerId}/antigravity_${stripped}`);
      }
    }
    const isClaude = prov.includes('claude') || clean.startsWith('claude_');
    if (isClaude && !clean.startsWith('claude_sub_')) {
      const stripped = clean.replace(/^claude_/, '');
      if (stripped) {
        keys.add(`${runnerId}/${stripped}`);
        keys.add(`${runnerId}/claude_${stripped}`);
      }
    }
  };
  add(providerSessionId);
  add(rawSubId);
  return [...keys];
}

export function parseDiscoverySubagents(
  rawSubs: unknown,
  parentProviderSessionId: string,
  parentProvider?: string,
): RemoteSubagentInfo[] {
  if (!Array.isArray(rawSubs) || rawSubs.length === 0) return [];
  const out: RemoteSubagentInfo[] = [];
  const seen = new Set<string>();
  for (const raw of rawSubs) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const rawId = typeof rec.id === 'string' ? rec.id.trim() : '';
    const explicitPid = typeof rec.provider_session_id === 'string'
      ? rec.provider_session_id.trim()
      : typeof rec.providerSessionId === 'string'
        ? rec.providerSessionId.trim()
        : '';
    if (!rawId && !explicitPid) continue;
    const wireSub: DiscoverySubagent = {
      id: rawId || explicitPid,
      provider_session_id: explicitPid || undefined,
      kind: typeof rec.kind === 'string' ? rec.kind : undefined,
      agent_type: typeof rec.agent_type === 'string' ? rec.agent_type : undefined,
      description: typeof rec.description === 'string' ? rec.description : undefined,
      parent: typeof rec.parent === 'string' ? rec.parent : undefined,
      depth: typeof rec.depth === 'number' ? rec.depth : undefined,
      execution_state: typeof rec.execution_state === 'string'
        ? rec.execution_state
        : rec.is_running === true
          ? 'running'
          : undefined,
      model: typeof rec.model === 'string' ? rec.model : undefined,
      total_tokens: typeof rec.total_tokens === 'number' ? rec.total_tokens : undefined,
      last_activity_at_ms: typeof rec.last_activity_at_ms === 'number' ? rec.last_activity_at_ms : undefined,
    };
    const previewId = subagentPreviewSessionId(wireSub, parentProviderSessionId, parentProvider);
    const dedupKey = previewId.toLowerCase();
    if (!dedupKey || seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const explicitTitle = typeof rec.title === 'string' ? rec.title.trim() : '';
    const description = typeof rec.description === 'string' ? rec.description.trim() : '';
    const kind = formatSubagentKind(wireSub);
    const title = explicitTitle || formatSubagentTitle(wireSub);
    const executionState = isSubagentRunning(wireSub)
      ? 'running'
      : (typeof wireSub.execution_state === 'string' && wireSub.execution_state.trim()
        ? wireSub.execution_state.trim().toLowerCase()
        : 'idle');
    const depth = typeof wireSub.depth === 'number' && Number.isFinite(wireSub.depth)
      ? Math.max(1, Math.min(8, Math.trunc(wireSub.depth)))
      : 1;
    out.push({
      ...(rawId ? { id: rawId } : {}),
      providerSessionId: previewId,
      title: title || undefined,
      ...(description ? { description } : {}),
      ...(kind && kind !== 'subagent' ? { kind } : {}),
      ...(wireSub.parent?.trim() ? { parent: wireSub.parent.trim() } : {}),
      ...(depth > 1 ? { depth } : {}),
      executionState,
      model: wireSub.model ?? undefined,
      totalTokens: wireSub.total_tokens ?? undefined,
      lastActivityAtMs: wireSub.last_activity_at_ms ?? undefined,
    });
  }
  return out;
}

export function subagentsEqual(
  a: ReadonlyArray<RemoteSubagentInfo> | undefined,
  b: ReadonlyArray<RemoteSubagentInfo> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return (a?.length ?? 0) === (b?.length ?? 0);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const sa = a[i]!;
    const sb = b[i]!;
    if (
      sa.providerSessionId !== sb.providerSessionId ||
      sa.id !== sb.id ||
      sa.title !== sb.title ||
      sa.description !== sb.description ||
      sa.kind !== sb.kind ||
      sa.parent !== sb.parent ||
      sa.depth !== sb.depth ||
      sa.executionState !== sb.executionState ||
      sa.model !== sb.model ||
      sa.totalTokens !== sb.totalTokens ||
      sa.lastActivityAtMs !== sb.lastActivityAtMs
    ) {
      return false;
    }
  }
  return true;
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
  if (runnerOnline && /^(?:running|active|streaming|executing|thinking|working|busy|in_progress|inprogress|generating)$/i.test(st)) {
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
  const resolvedParentByItemKey = new Map<string, { rootKey: string; depth: number; meta?: RemoteSubagentInfo }>();
  for (const item of items) {
    const first = findDirectParent(item);
    if (!first) continue;
    const visited = new Set<string>([item.key]);
    let curr = first.parent;
    let depth = first.meta?.depth ?? 1;
    let cycle = false;
    for (let hop = 0; hop < 8; hop += 1) {
      if (visited.has(curr.key)) {
        cycle = true;
        break;
      }
      visited.add(curr.key);
      const next = findDirectParent(curr);
      if (!next) break;
      curr = next.parent;
      depth = Math.min(8, depth + 1);
    }
    if (!cycle && curr.key !== item.key) {
      resolvedParentByItemKey.set(item.key, { rootKey: curr.key, depth, meta: first.meta });
    }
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
      status: item.status,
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
    for (const sub of ownerItem.subagents) {
      const childKeys = canonicalSubagentLookupKeys(ownerItem.runnerId, sub.providerSessionId, ownerItem.agent, sub.id);
      if (childKeys.some((ck) => seen.has(ck) || rootCanonicals.has(ck))) continue;
      for (const ck of childKeys) seen.add(ck);
      const status = deriveSubagentStatus(sub.executionState, ownerItem.runnerOnline, 0, isEn);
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
        resumable: true,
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
  const currentKeys = new Set(canonicalSubagentLookupKeys(runnerId, currentPid, currentSession.agent));

  const runnerSessions = sessions.filter((s) => s.runnerId === runnerId);
  const runnerCandidates = runner?.candidates ?? [];

  const findBoundByCanonical = (pid: string, provider?: string, rawId?: string) => {
    const keys = new Set(canonicalSubagentLookupKeys(runnerId, pid, provider, rawId));
    return runnerSessions.find((s) =>
      canonicalSubagentLookupKeys(runnerId, s.providerSessionId, s.agent).some((k) => keys.has(k)),
    );
  };

  // Helper to assemble members list from a parent candidate / session
  const buildMembers = (
    parentPid: string,
    parentAgent: string,
    declaredSubs: ReadonlyArray<RemoteSubagentInfo>,
  ): RemoteSubagentFamilyMember[] => {
    const members: RemoteSubagentFamilyMember[] = [];
    const seen = new Set<string>();
    const addMember = (m: RemoteSubagentFamilyMember, rawId?: string) => {
      const keys = canonicalSubagentLookupKeys(runnerId, m.providerSessionId, parentAgent, rawId);
      if (keys.some((k) => seen.has(k))) return;
      for (const k of keys) seen.add(k);
      members.push(m);
    };

    for (const sub of declaredSubs) {
      const bound = findBoundByCanonical(sub.providerSessionId, parentAgent, sub.id);
      const execState = (bound?.executionState && bound.executionState !== 'unknown'
        ? bound.executionState
        : sub.executionState) ?? 'idle';
      const isRunning = /^(?:running|active|streaming|executing|thinking|working|busy|in_progress|inprogress|generating)$/i.test(execState);
      const isWaiting = /^(?:awaiting_permission|waiting_approval|awaiting_input|waiting_input)$/i.test(execState);
      addMember({
        providerSessionId: bound?.providerSessionId || sub.providerSessionId,
        rawId: sub.id,
        title: sub.description || sub.title || bound?.title || sub.kind || sub.providerSessionId.slice(0, 12),
        kind: sub.kind,
        model: bound?.model ?? sub.model,
        executionState: execState,
        isRunning,
        isWaiting,
        depth: sub.depth ?? 1,
        lastActivityAtMs: Math.max(bound?.lastActivityAtMs ?? 0, sub.lastActivityAtMs ?? 0) || undefined,
        hubSessionId: bound?.hubSessionId,
      }, sub.id);
    }

    // Also include any bound sessions / candidates explicitly referencing this parent
    const parentKeys = new Set(canonicalSubagentLookupKeys(runnerId, parentPid, parentAgent));
    for (const s of runnerSessions) {
      const pid = s.providerSessionId;
      if (!pid) continue;
      const pRef = s.parentProviderSessionId || inferClaudeSubagentParentId(pid);
      if (!pRef) continue;
      if (!canonicalSubagentLookupKeys(runnerId, pRef, s.agent).some((k) => parentKeys.has(k))) continue;
      const execState = s.executionState || 'idle';
      addMember({
        providerSessionId: pid,
        title: s.title,
        model: s.model,
        executionState: execState,
        isRunning: /^(?:running|active|streaming|executing|thinking|working|busy|in_progress)$/i.test(execState),
        isWaiting: /^(?:awaiting_permission|waiting_approval|awaiting_input|waiting_input)$/i.test(execState),
        depth: 1,
        lastActivityAtMs: s.lastActivityAtMs,
        hubSessionId: s.hubSessionId,
      });
    }

    members.sort((a, b) =>
      Number(b.isWaiting) - Number(a.isWaiting) ||
      Number(b.isRunning) - Number(a.isRunning) ||
      (b.lastActivityAtMs ?? 0) - (a.lastActivityAtMs ?? 0) ||
      a.title.localeCompare(b.title),
    );
    return members;
  };

  // 1. Check if currentSession is a child of a known parent candidate or bound session
  for (const cand of runnerCandidates) {
    if (!cand.subagents?.length) continue;
    const match = cand.subagents.find((sub) =>
      canonicalSubagentLookupKeys(runnerId, sub.providerSessionId, cand.provider, sub.id).some((k) => currentKeys.has(k)),
    );
    if (!match) continue;
    const parentBound = findBoundByCanonical(cand.providerSessionId, cand.provider);
    const members = buildMembers(cand.providerSessionId, cand.provider, cand.subagents);
    return {
      runnerId,
      parentProviderSessionId: parentBound?.providerSessionId || cand.providerSessionId,
      parentHubSessionId: parentBound?.hubSessionId,
      parentTitle: parentBound?.title || cand.title || cand.providerSessionId.slice(0, 12),
      parentWorkspacePath: parentBound?.workspacePath || cand.workspacePath,
      parentProvider: parentBound?.agent || cand.provider,
      isViewingSubagent: true,
      activeSubagentId: currentPid,
      subagents: members,
      runningCount: members.filter((m) => m.isRunning).length,
    };
  }

  const explicitParentId = currentSession.parentProviderSessionId || inferClaudeSubagentParentId(currentPid);
  if (explicitParentId) {
    const parentKeys = new Set(canonicalSubagentLookupKeys(runnerId, explicitParentId, currentSession.agent));
    const parentCand = runnerCandidates.find((c) =>
      canonicalSubagentLookupKeys(runnerId, c.providerSessionId, c.provider).some((k) => parentKeys.has(k)),
    );
    const parentBound = runnerSessions.find((s) =>
      canonicalSubagentLookupKeys(runnerId, s.providerSessionId, s.agent).some((k) => parentKeys.has(k)),
    );
    if (parentCand || parentBound) {
      const parentPid = parentBound?.providerSessionId || parentCand?.providerSessionId || explicitParentId;
      const parentAgent = parentBound?.agent || parentCand?.provider || currentSession.agent;
      const members = buildMembers(parentPid, parentAgent, parentBound?.subagents ?? parentCand?.subagents ?? []);
      return {
        runnerId,
        parentProviderSessionId: parentPid,
        parentHubSessionId: parentBound?.hubSessionId,
        parentTitle: parentBound?.title || parentCand?.title || parentPid.slice(0, 12),
        parentWorkspacePath: parentBound?.workspacePath || parentCand?.workspacePath || currentSession.workspacePath,
        parentProvider: parentAgent,
        isViewingSubagent: true,
        activeSubagentId: currentPid,
        subagents: members,
        runningCount: members.filter((m) => m.isRunning).length,
      };
    }
  }

  // 2. Otherwise, check if currentSession is a parent with subagents
  const selfCand = runnerCandidates.find((c) =>
    canonicalSubagentLookupKeys(runnerId, c.providerSessionId, c.provider).some((k) => currentKeys.has(k)),
  );
  const declaredSubs = currentSession.subagents?.length ? currentSession.subagents : (selfCand?.subagents ?? []);
  const members = buildMembers(currentPid, currentSession.agent, declaredSubs);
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
