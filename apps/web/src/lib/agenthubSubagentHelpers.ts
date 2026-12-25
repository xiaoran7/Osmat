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
import type { RemoteSubagentInfo } from './agenthubRemoteFold';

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
