/**
 * Osmat — Pure Subagent ID Canonicalization, Parsing & State Matchers (`agenthubSubagentHelpers.ts`).
 * Author: Tanner
 */
import {
  formatSubagentKind,
  formatSubagentTitle,
  isSubagentRunning,
  subagentPreviewSessionId,
  type DiscoverySubagent,
} from '@xiaoran7/agenthub-remote-core/subagents';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo, RemoteSessionInfo, RemoteSubagentInfo } from './agenthubRemoteFold';

const CLAUDE_SUB_ID_RE = /^claude_sub_(.+?)__(.+)$/i;

export const RUNNING_EXECUTION_STATE_RE =
  /^(?:running|active|streaming|executing|thinking|working|busy|in_progress|inprogress|generating)$/i;

export const WAITING_EXECUTION_STATE_RE =
  /^(?:awaiting_permission|waiting_approval|awaiting_input|waiting_input)$/i;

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

export function indexSessionCandidates(runners: readonly RemoteRunnerInfo[], sessions: readonly RemoteSessionInfo[]) {
  const index = new Map<string, RemoteDiscoveryCandidate>();
  const addChildren = (runnerId: string, parent: RemoteSessionInfo | RemoteDiscoveryCandidate) => {
    if (!parent.providerSessionId || !parent.subagents?.length) return;
    const provider = 'provider' in parent ? parent.provider : parent.agent;
    for (const child of parent.subagents) {
      const candidate = {
        ...child,
        title: child.description || child.title || '',
        provider,
        workspacePath: parent.workspacePath,
        parentProviderSessionId: parent.providerSessionId,
        resumable: false,
      };
      for (const key of canonicalSubagentLookupKeys(runnerId, child.providerSessionId, provider)) {
        index.set(key, candidate);
      }
    }
  };
  for (const session of sessions) addChildren(session.runnerId, session);
  for (const runner of runners) {
    for (const candidate of runner.candidates ?? []) addChildren(runner.id, candidate);
    for (const candidate of runner.candidates ?? []) {
      const key = `${runner.id}/${candidate.providerSessionId.toLowerCase()}`;
      const nested = index.get(key);
      index.set(key, nested ? {
        ...candidate,
        title: nested.title || candidate.title,
        parentProviderSessionId: nested.parentProviderSessionId,
      } : candidate);
    }
  }
  return index;
}

export function subagentLabels(items: readonly { title: string; providerSessionId?: string; key?: string }[]): string[] {
  const names = items.map(item => item.title.replace(/^Cluster:\s+(?=\S)/i, ''));
  const keys = items.map(item => item.providerSessionId || item.key || '');
  const ids = new Map<string, string[]>();
  keys.forEach((key, index) => {
    const name = names[index]!;
    const siblings = ids.get(name);
    if (siblings) siblings.push(key);
    else ids.set(name, [key]);
  });
  for (const siblings of ids.values()) siblings.sort();
  return names.map((name, index) => {
    const siblings = ids.get(name)!;
    return siblings.length === 1 ? name : `#${siblings.indexOf(keys[index]!) + 1} · ${name}`;
  });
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

function cleanSubagentState(state: string | undefined): string | undefined {
  const trimmed = state?.trim().toLowerCase();
  return trimmed && trimmed !== 'unknown' ? trimmed : undefined;
}

function isLiveSubagentState(state: string | undefined): boolean {
  return Boolean(state && (RUNNING_EXECUTION_STATE_RE.test(state) || WAITING_EXECUTION_STATE_RE.test(state)));
}

function mergeSubagentEntry(base: RemoteSubagentInfo, incoming: RemoteSubagentInfo): RemoteSubagentInfo {
  const baseAt = base.lastActivityAtMs;
  const incAt = incoming.lastActivityAtMs;
  const lastActivityAtMs =
    typeof baseAt === 'number' && typeof incAt === 'number'
      ? Math.max(baseAt, incAt)
      : (baseAt ?? incAt);
  const baseState = cleanSubagentState(base.executionState);
  const incState = cleanSubagentState(incoming.executionState);
  const incFresher = typeof incAt === 'number' && (baseAt === undefined || incAt > baseAt);
  const executionState = !baseState
    ? (incoming.executionState ?? base.executionState)
    : incState && (incFresher || (baseAt === undefined && incAt === undefined && !isLiveSubagentState(baseState) && isLiveSubagentState(incState)))
      ? incoming.executionState
      : base.executionState;
  const id = base.id || incoming.id;
  const title = base.title || incoming.title;
  const description = base.description || incoming.description;
  const kind = base.kind || incoming.kind;
  const parent = base.parent || incoming.parent;
  const depth = base.depth ?? incoming.depth;
  const model = base.model || incoming.model;
  const totalTokens = base.totalTokens ?? incoming.totalTokens;
  return {
    providerSessionId: base.providerSessionId || incoming.providerSessionId,
    ...(id ? { id } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(kind ? { kind } : {}),
    ...(parent ? { parent } : {}),
    ...(depth !== undefined ? { depth } : {}),
    ...(executionState !== undefined ? { executionState } : {}),
    ...(model ? { model } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(lastActivityAtMs !== undefined ? { lastActivityAtMs } : {}),
  };
}

/**
 * Merges bound and candidate `RemoteSubagentInfo` lists by runner-scoped canonical keys.
 * Preserves all unique subagents, keeps bound metadata as base while preferring fresher
 * `executionState` and `lastActivityAtMs` on canonical key collisions, and returns `undefined`
 * when both inputs are empty or absent.
 */
export function mergeSubagentLists(
  runnerId: string,
  provider: string | undefined,
  boundSubs: ReadonlyArray<RemoteSubagentInfo> | undefined,
  candSubs: ReadonlyArray<RemoteSubagentInfo> | undefined,
): RemoteSubagentInfo[] | undefined {
  const bLen = boundSubs?.length ?? 0;
  const cLen = candSubs?.length ?? 0;
  if (bLen === 0 && cLen === 0) return undefined;

  const merged: RemoteSubagentInfo[] = [];
  const indexByCanonical = new Map<string, number>();

  const ingest = (list: ReadonlyArray<RemoteSubagentInfo> | undefined) => {
    if (!list?.length) return;
    for (const sub of list) {
      const keys = runnerId
        ? canonicalSubagentLookupKeys(runnerId, sub.providerSessionId, provider, sub.id)
        : [(sub.providerSessionId || sub.id || '').trim().toLowerCase()].filter(Boolean);
      let existingIdx: number | undefined;
      for (const k of keys) {
        const hit = indexByCanonical.get(k);
        if (hit !== undefined) {
          existingIdx = hit;
          break;
        }
      }
      if (existingIdx !== undefined) {
        merged[existingIdx] = mergeSubagentEntry(merged[existingIdx]!, sub);
        for (const k of keys) indexByCanonical.set(k, existingIdx);
      } else {
        const nextIdx = merged.length;
        merged.push(sub);
        for (const k of keys) indexByCanonical.set(k, nextIdx);
      }
    }
  };

  ingest(boundSubs);
  ingest(candSubs);
  return merged.length > 0 ? merged : undefined;
}

function sessionHostGenerationRank(runnerGen: string | undefined, sessionGen: string | undefined): number {
  const r = (runnerGen ?? '').trim();
  const s = (sessionGen ?? '').trim();
  if (!r || !s) return 1;
  return s === r ? 2 : 0;
}

function boundOnlineRank(session: RemoteSessionInfo): number {
  if (session.online) return session.gatewayHistory ? 1 : 2;
  return session.gatewayHistory ? -1 : 0;
}

function boundLiveStateRank(session: RemoteSessionInfo): number {
  const st = session.executionState.trim().toLowerCase();
  if (WAITING_EXECUTION_STATE_RE.test(st)) return 4;
  if (RUNNING_EXECUTION_STATE_RE.test(st) || Boolean(session.desktopActive)) return 3;
  if (session.controlConnected) return 2;
  if (st === 'reconnecting' || st === 'connecting' || st === 'releasing_control') return 1;
  return 0;
}

/**
 * Ranks duplicate bound `RemoteSessionInfo` records for the same canonical session key.
 * Precedence: `hostGeneration` match > online & non-`gatewayHistory` > live `executionState` /
 * `desktopActive` / `controlConnected` > `lastActivityAtMs` > lexicographic `hubSessionId`.
 */
export function isBetterBoundRemoteSession(
  candidate: RemoteSessionInfo,
  existing: RemoteSessionInfo,
  runnerHostGeneration?: string,
): boolean {
  const genDiff =
    sessionHostGenerationRank(runnerHostGeneration, candidate.hostGeneration) -
    sessionHostGenerationRank(runnerHostGeneration, existing.hostGeneration);
  if (genDiff !== 0) return genDiff > 0;
  const onlineDiff = boundOnlineRank(candidate) - boundOnlineRank(existing);
  if (onlineDiff !== 0) return onlineDiff > 0;
  const stateDiff = boundLiveStateRank(candidate) - boundLiveStateRank(existing);
  if (stateDiff !== 0) return stateDiff > 0;
  if (candidate.controlConnected !== existing.controlConnected) return candidate.controlConnected;
  const activityDiff = (candidate.lastActivityAtMs ?? 0) - (existing.lastActivityAtMs ?? 0);
  if (activityDiff !== 0) return activityDiff > 0;
  return candidate.hubSessionId < existing.hubSessionId;
}
