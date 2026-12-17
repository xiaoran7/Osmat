import type {
  DiscoveryCandidate,
  DiscoverySubagent,
  RemoteRunner,
} from "./remote-types.js";

export type { DiscoveryCandidate, DiscoverySubagent };

export interface SubagentLink {
  readonly runnerId: string;
  readonly parentProviderSessionId: string;
  readonly parentTitle: string | null;
  readonly parentWorkspacePath: string;
  readonly parentProvider: string | undefined;
  readonly subagent: DiscoverySubagent;
  readonly previewSessionId: string;
  readonly kind: string;
  readonly title: string;
  readonly depth: number;
  readonly parentSubagentId: string | null;
  readonly isRunning: boolean;
  readonly lastActivityAtMs: number;
}

export interface SubagentIndex {
  readonly byParentKey: ReadonlyMap<string, ReadonlyArray<SubagentLink>>;
  readonly bySubagentKey: ReadonlyMap<string, SubagentLink>;
}

export interface SessionSubagentFamily {
  readonly runnerId: string;
  readonly parentProviderSessionId: string;
  readonly parentTitle: string | null;
  readonly parentWorkspacePath: string;
  readonly parentProvider: string | undefined;
  readonly isViewingSubagent: boolean;
  readonly activeSubagent: SubagentLink | null;
  readonly subagents: ReadonlyArray<SubagentLink>;
  readonly runningCount: number;
}

export function isSubagentRunning(sub: DiscoverySubagent): boolean {
  const st = (sub.execution_state ?? "").trim().toLowerCase();
  return (
    st === "running" ||
    st === "active" ||
    st === "in_progress" ||
    st === "inprogress" ||
    st === "generating"
  );
}

export function subagentPreviewSessionId(
  sub: DiscoverySubagent,
  parentProviderSessionId?: string,
  parentProvider?: string,
): string {
  const explicit = sub.provider_session_id?.trim();
  if (explicit) return explicit;
  const rawId = sub.id.trim();
  if (!rawId) return rawId;
  const prov = (parentProvider ?? "").trim().toLowerCase();
  if (
    prov === "antigravity" ||
    parentProviderSessionId?.startsWith("antigravity_")
  ) {
    return rawId.startsWith("antigravity_") ? rawId : `antigravity_${rawId}`;
  }
  if (
    prov === "claude_code" ||
    prov === "claude_desktop" ||
    parentProviderSessionId?.startsWith("claude_")
  ) {
    if (rawId.startsWith("claude_sub_")) return rawId;
    const parentRaw = (parentProviderSessionId ?? "").replace(/^claude_/, "");
    return parentRaw ? `claude_sub_${parentRaw}__${rawId}` : `claude_${rawId}`;
  }
  return rawId;
}

export function formatSubagentKind(sub: DiscoverySubagent): string {
  const raw = (sub.kind ?? sub.agent_type ?? "").trim();
  return raw || "subagent";
}

export function formatSubagentTitle(sub: DiscoverySubagent): string {
  const desc = (sub.description ?? "").trim();
  if (desc) return desc;
  const kind = formatSubagentKind(sub);
  if (kind !== "subagent") return kind;
  return sub.id.slice(0, 12);
}

export function buildSubagentIndexFromCandidates(
  entries: ReadonlyArray<{
    runnerId: string;
    candidate: Pick<
      DiscoveryCandidate,
      "provider_session_id" | "workspace_path" | "title" | "subagents"
    > & { provider?: string | undefined };
  }>,
): SubagentIndex {
  const byParentKey = new Map<string, SubagentLink[]>();
  const bySubagentKey = new Map<string, SubagentLink>();
  for (const { runnerId, candidate } of entries) {
    const subs = candidate.subagents;
    if (!subs || subs.length === 0) continue;
    const parentKey = `${runnerId}/${candidate.provider_session_id}`;
    const links: SubagentLink[] = [];
    for (const sub of subs) {
      const id = sub.id?.trim();
      if (!id) continue;
      const previewSessionId = subagentPreviewSessionId(
        sub,
        candidate.provider_session_id,
        candidate.provider,
      );
      const link: SubagentLink = {
        runnerId,
        parentProviderSessionId: candidate.provider_session_id,
        parentTitle: candidate.title,
        parentWorkspacePath: candidate.workspace_path,
        parentProvider: candidate.provider,
        subagent: sub,
        previewSessionId,
        kind: formatSubagentKind(sub),
        title: formatSubagentTitle(sub),
        depth: Math.max(1, Math.min(8, Math.trunc(sub.depth ?? 1))),
        parentSubagentId: sub.parent?.trim() || null,
        isRunning: isSubagentRunning(sub),
        lastActivityAtMs: sub.last_activity_at_ms ?? 0,
      };
      links.push(link);
      bySubagentKey.set(`${runnerId}/${previewSessionId}`, link);
      const rawKey = `${runnerId}/${id}`;
      if (!bySubagentKey.has(rawKey)) {
        bySubagentKey.set(rawKey, link);
      }
    }
    if (links.length > 0) {
      links.sort((a, b) => {
        if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
        return b.lastActivityAtMs - a.lastActivityAtMs;
      });
      byParentKey.set(parentKey, links);
    }
  }
  return { byParentKey, bySubagentKey };
}

export function buildSubagentIndex(
  runners: ReadonlyArray<RemoteRunner>,
): SubagentIndex {
  const entries: Array<{ runnerId: string; candidate: DiscoveryCandidate }> =
    [];
  for (const runner of runners) {
    const cands = runner.hello?.discovery?.candidates;
    if (!cands || cands.length === 0) continue;
    for (const candidate of cands) {
      if (candidate.subagents && candidate.subagents.length > 0) {
        entries.push({ runnerId: runner.runner_id, candidate });
      }
    }
  }
  return buildSubagentIndexFromCandidates(entries);
}

export function isKnownSubagentSession(
  index: SubagentIndex,
  runnerId: string,
  providerSessionId: string,
): boolean {
  if (!providerSessionId) return false;
  if (providerSessionId.startsWith("claude_sub_")) return true;
  return index.bySubagentKey.has(`${runnerId}/${providerSessionId}`);
}

export function resolveSessionFamily(
  index: SubagentIndex,
  runnerId: string,
  currentProviderSessionId: string,
  fallbackParentTitle?: string | null,
  fallbackWorkspacePath?: string,
  fallbackProvider?: string,
): SessionSubagentFamily | null {
  if (!runnerId || !currentProviderSessionId) return null;
  const selfKey = `${runnerId}/${currentProviderSessionId}`;
  const asSub = index.bySubagentKey.get(selfKey);
  if (asSub) {
    const parentKey = `${runnerId}/${asSub.parentProviderSessionId}`;
    const siblings = index.byParentKey.get(parentKey) ?? [asSub];
    return {
      runnerId,
      parentProviderSessionId: asSub.parentProviderSessionId,
      parentTitle: asSub.parentTitle,
      parentWorkspacePath: asSub.parentWorkspacePath,
      parentProvider: asSub.parentProvider,
      isViewingSubagent: true,
      activeSubagent: asSub,
      subagents: siblings,
      runningCount: siblings.filter((s) => s.isRunning).length,
    };
  }
  const children = index.byParentKey.get(selfKey);
  if (!children || children.length === 0) return null;
  const first = children[0]!;
  return {
    runnerId,
    parentProviderSessionId: currentProviderSessionId,
    parentTitle: fallbackParentTitle ?? first.parentTitle,
    parentWorkspacePath: fallbackWorkspacePath ?? first.parentWorkspacePath,
    parentProvider: fallbackProvider ?? first.parentProvider,
    isViewingSubagent: false,
    activeSubagent: null,
    subagents: children,
    runningCount: children.filter((s) => s.isRunning).length,
  };
}

export function matchSubagentForToolCall(
  subagents: ReadonlyArray<SubagentLink>,
  haystack: string,
): SubagentLink | null {
  if (subagents.length === 0) return null;
  const text = haystack.trim();
  if (text) {
    const lower = text.toLowerCase();
    for (const sub of subagents) {
      const rawId = sub.subagent.id.toLowerCase();
      const previewId = sub.previewSessionId.toLowerCase();
      if (
        (rawId.length >= 6 && lower.includes(rawId)) ||
        (previewId.length >= 6 && lower.includes(previewId))
      ) {
        return sub;
      }
    }
    for (const sub of subagents) {
      const desc = (sub.subagent.description ?? "").trim().toLowerCase();
      if (desc.length >= 4 && lower.includes(desc)) {
        return sub;
      }
    }
    for (const sub of subagents) {
      const kind = sub.kind.trim().toLowerCase();
      if (kind.length >= 3 && kind !== "subagent" && lower.includes(kind)) {
        return sub;
      }
    }
  }
  return subagents.length === 1 ? subagents[0]! : null;
}
