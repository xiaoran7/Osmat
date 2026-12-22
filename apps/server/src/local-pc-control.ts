/**
 * Local-Direct `pc_control` Parity Helpers (`local-pc-control.ts`).
 * - Derives canonical `ws-*` workspace IDs matching `vendor/agenthub/crates/runner/src/privacy.rs`.
 * - Tracks recent local-direct command outcomes in a bounded in-memory ledger keyed by `(runnerId, commandId)`.
 * - Reads local runner `/api/events` + `/api/snapshot` and folds assistant messages into `read_session` replies.
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import type { LocalOsmatRunnerDirectClient } from './local-runner-direct.js';
import { asObj, isRemoteWorkspaceId, normalizePathSlashes } from './local-runner-merge.js';

export interface LocalCommandOutcome {
  runnerId: string;
  commandId: string;
  hubSessionId: string;
  status: 'accepted' | 'rejected' | 'indeterminate';
  code?: string;
  recordedAt: number;
}

export interface FoldedLocalReply {
  cursor: number;
  text: string;
}

export function normalizePathForFingerprint(rawCwd: string, isWindows = process.platform === 'win32'): string {
  let normalized = rawCwd.trim().replace(/[/\\]+$/, '').replace(/\\/g, '/');
  if (normalized.startsWith('//?/')) {
    normalized = normalized.slice(4);
  }
  if ((normalized.length >= 2 && normalized.charCodeAt(1) === 58) || isWindows) {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

export function projectDisplayName(rawCwd: string, homeDir?: string): string {
  const trimmed = rawCwd.trim().replace(/[/\\]+$/, '');
  if (!trimmed) return 'unknown-project';
  const home = (homeDir ?? process.env.USERPROFILE ?? process.env.HOME ?? '').trim().replace(/[/\\]+$/, '');
  if (home && normalizePathForFingerprint(trimmed) === normalizePathForFingerprint(home)) {
    return 'home';
  }
  const parts = trimmed.split(/[/\\]/).filter((part) => part.length > 0);
  return parts.length > 0 ? parts[parts.length - 1]! : 'unknown-project';
}

export function workspaceIdForPath(rawCwd: string, homeDir?: string): string {
  const normalized = normalizePathForFingerprint(rawCwd);
  const hash = createHash('sha256')
    .update('agenthub_workspace_v1:')
    .update(normalized, 'utf8')
    .digest('hex')
    .slice(0, 16);
  const display = projectDisplayName(rawCwd, homeDir);
  const safeDisplay = Array.from(display)
    .slice(0, 24)
    .map((ch) => (/^[A-Za-z0-9_-]$/.test(ch) ? ch : '_'))
    .join('');
  return `ws-${safeDisplay || 'unknown-project'}-${hash}`;
}

export function normalizeLocalWorkspaces(rawWorkspaces: unknown): {
  workspaces: string[];
  workspaceLabels: Record<string, string>;
} {
  const workspaces: string[] = [];
  const seen = new Set<string>();
  const workspaceLabels: Record<string, string> = {};
  if (!Array.isArray(rawWorkspaces)) {
    return { workspaces, workspaceLabels };
  }
  for (const entry of rawWorkspaces) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (isRemoteWorkspaceId(trimmed)) {
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        workspaces.push(trimmed);
      }
      continue;
    }
    const wsId = workspaceIdForPath(trimmed);
    if (!seen.has(wsId)) {
      seen.add(wsId);
      workspaces.push(wsId);
    }
    workspaceLabels[wsId] = normalizePathSlashes(trimmed);
  }
  return { workspaces, workspaceLabels };
}

export class LocalCommandOutcomeLedger {
  private readonly entries = new Map<string, LocalCommandOutcome>();

  constructor(private readonly maxEntries = 256) {}

  private key(runnerId: string, commandId: string): string {
    return `${runnerId}\0${commandId}`;
  }

  public record(outcome: Omit<LocalCommandOutcome, 'recordedAt'>): void {
    const runnerId = outcome.runnerId.trim();
    const commandId = outcome.commandId.trim();
    if (!runnerId || !commandId) return;
    const k = this.key(runnerId, commandId);
    this.entries.delete(k);
    this.entries.set(k, {
      ...outcome,
      runnerId,
      commandId,
      recordedAt: Date.now(),
    });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  public get(runnerId: string, commandId: string): LocalCommandOutcome | undefined {
    const k = this.key(runnerId.trim(), commandId.trim());
    return this.entries.get(k);
  }
}

function extractItemText(item: Record<string, unknown>): string {
  if (typeof item.text === 'string' && item.text.length > 0) return item.text;
  if (Array.isArray(item.content)) {
    const parts: string[] = [];
    for (const block of item.content) {
      const obj = asObj(block);
      if (obj && obj.type === 'text' && typeof obj.text === 'string') {
        parts.push(obj.text);
      }
    }
    if (parts.length > 0) return parts.join('\n');
  }
  return '';
}

export function foldLocalAssistantReplies(rawEvents: ReadonlyArray<unknown>): {
  replies: FoldedLocalReply[];
  latestState?: string;
  maxCursor: number;
} {
  const ordered: Array<{ key: string; cursor: number; text: string }> = [];
  const byKey = new Map<string, { key: string; cursor: number; text: string }>();
  let latestState: string | undefined;
  let maxCursor = 0;
  let anonymousSeq = 0;

  for (const raw of rawEvents) {
    const item = asObj(raw);
    const cursor = typeof item?.cursor === 'number' ? item.cursor : 0;
    if (cursor > maxCursor) maxCursor = cursor;
    const payload = asObj(item?.payload);
    const event = asObj(payload?.event);
    if (!event) continue;

    const binding = asObj(event.binding);
    if (typeof binding?.execution_state === 'string' && binding.execution_state.trim()) {
      latestState = binding.execution_state.trim();
    }
    const kind = typeof event.kind === 'string' ? event.kind : '';
    if (kind === 'turn/completed' && !latestState) latestState = 'idle';
    if (kind === 'turn/started' && !latestState) latestState = 'running';

    const rawObj = asObj(event.raw);
    const params = asObj(rawObj?.params) ?? event;
    const evtItem = asObj(params.item);
    const turnId =
      (typeof params.turnId === 'string' && params.turnId) ||
      (typeof binding?.current_turn_id === 'string' && binding.current_turn_id) ||
      '';
    const rawItemId =
      (typeof params.itemId === 'string' && params.itemId) ||
      (typeof evtItem?.id === 'string' && evtItem.id) ||
      '';
    const itemKey = rawItemId
      ? turnId && (rawItemId === 'claude_msg' || rawItemId === 'antigravity_msg')
        ? `${rawItemId}:${turnId}`
        : rawItemId
      : `anon:${++anonymousSeq}`;

    if (kind === 'item/agentMessage/delta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (!delta) continue;
      const existing = byKey.get(itemKey);
      if (existing) {
        existing.text += delta;
        existing.cursor = Math.max(existing.cursor, cursor);
      } else {
        const created = { key: itemKey, cursor, text: delta };
        byKey.set(itemKey, created);
        ordered.push(created);
      }
      continue;
    }

    if (kind === 'item/completed' && evtItem?.type === 'agentMessage') {
      const text = extractItemText(evtItem);
      const existing = byKey.get(itemKey);
      if (existing) {
        if (text) existing.text = text;
        existing.cursor = Math.max(existing.cursor, cursor);
      } else if (text) {
        const created = { key: itemKey, cursor, text };
        byKey.set(itemKey, created);
        ordered.push(created);
      }
      continue;
    }
  }

  return {
    replies: ordered.filter((r) => r.text.length > 0).map(({ cursor, text }) => ({ cursor, text })),
    ...(latestState ? { latestState } : {}),
    maxCursor,
  };
}

export async function readLocalSessionReplies(
  localRunnerDirect: LocalOsmatRunnerDirectClient,
  ledger: LocalCommandOutcomeLedger,
  params: { runnerId: string; hubSessionId: string; after: number; commandId?: string },
): Promise<{ ok: boolean; data?: unknown; code?: string; message?: string }> {
  const { runnerId, hubSessionId, after, commandId } = params;
  const cleanCommandId = commandId?.trim() || '';
  let outcome: LocalCommandOutcome | undefined;

  if (cleanCommandId) {
    outcome = ledger.get(runnerId, cleanCommandId);
    if (!outcome || outcome.status === 'indeterminate') {
      return {
        ok: false,
        code: 'COMMAND_STATUS_UNAVAILABLE',
        message: 'Local command receipt is unavailable or indeterminate.',
      };
    }
  }

  const [eventsRes, detailRes] = await Promise.all([
    localRunnerDirect.fetchLocalEventsFallback(runnerId, after, 200, hubSessionId),
    localRunnerDirect.fetchLocalSessionDetailFallback(runnerId, hubSessionId),
  ]);

  if (!eventsRes.handled) {
    return {
      ok: false,
      code: eventsRes.status ? `HTTP_${eventsRes.status}` : 'LOCAL_RUNNER_UNAVAILABLE',
      message: 'Cannot read the delegated local session.',
    };
  }

  const rawEvents = Array.isArray(eventsRes.body.events) ? eventsRes.body.events : [];
  const folded = foldLocalAssistantReplies(rawEvents);
  const eventsCursor = typeof eventsRes.body.cursor === 'number' ? eventsRes.body.cursor : after;
  const cursor = Math.max(after, eventsCursor, folded.maxCursor);

  const detailBinding = detailRes.handled ? asObj(detailRes.body.binding) : null;
  const state =
    (typeof detailBinding?.execution_state === 'string' && detailBinding.execution_state.trim()) ||
    folded.latestState ||
    'idle';

  return {
    ok: true,
    data: {
      cursor,
      state,
      replies: folded.replies,
      local: true,
      ...(outcome
        ? {
            commandId: outcome.commandId,
            status: outcome.status,
            ...(outcome.code ? { code: outcome.code } : {}),
          }
        : {}),
    },
  };
}
