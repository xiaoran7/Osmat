/**
 * Osmat — Shared Review Panel & Context Sidebar Helpers (`reviewPanelHelpers.ts`).
 * Keeps remote Git target guards and native fallback tool-diff extraction in sync
 * across `ContextReviewPanel` and `OsmatContextSidebar` without breaking lazy chunks.
 * Author: Tanner
 */
import type { FileCheckpointRecord, SessionTreeEntry } from '@osmat/protocol';
import type { RemoteRunnerInfo, RemoteSessionInfo } from './agenthubRemoteClient';
import { isOpaqueWorkspaceId, normalizeReadableWorkspacePath } from './agenthubWorkspaceFormat';
import {
  aggregateFileDiffs,
  extractAllToolDiffs,
  normalizePathKey,
  type DiffableToolItem,
  type ParsedDiffStats,
} from './universalDiffParser';
import type { ConnectionRuntimeMode } from '../types/product';

export interface ResolveReviewGitTargetInput {
  connectionMode: ConnectionRuntimeMode;
  activeRemote?: Pick<RemoteSessionInfo, 'workspacePath'> | null;
  activeRunner?: Pick<RemoteRunnerInfo, 'localDirect' | 'workspaceLabels'> | null;
  selectedWorkspacePath?: string;
  activeSessionWorkspacePath?: string;
  workspaceRoot?: string;
}

/**
 * Resolves the local filesystem workspace path eligible for `/v1/workspaces/diff`.
 * Only local `server-hub` sessions and local-direct AgentHub runners (`localDirect === true`)
 * may inspect the local Git working tree.
 */
export function resolveReviewGitTarget(input: ResolveReviewGitTargetInput): string {
  if (input.connectionMode !== 'server-hub') return '';
  if (input.activeRemote) {
    if (input.activeRunner?.localDirect !== true) return '';
    const mapped =
      input.activeRunner.workspaceLabels?.[input.activeRemote.workspacePath] ||
      input.activeRemote.workspacePath ||
      '';
    const norm = normalizeReadableWorkspacePath(mapped);
    return norm && !isOpaqueWorkspaceId(norm) && norm !== '.' ? norm : '';
  }
  return (
    input.selectedWorkspacePath ||
    input.activeSessionWorkspacePath ||
    input.workspaceRoot ||
    ''
  ).trim();
}

const singleEntryDiffItemCache = new WeakMap<SessionTreeEntry, DiffableToolItem>();
const pairedEntryDiffItemCache = new WeakMap<SessionTreeEntry, WeakMap<SessionTreeEntry, DiffableToolItem>>();

function isExcludedToolState(
  status: SessionTreeEntry['toolStatus'] | undefined,
  isError: boolean,
): boolean {
  return isError || status === 'failed' || status === 'blocked' || status === 'running';
}

function getOrCreatePairedDiffItem(
  call: SessionTreeEntry,
  result: SessionTreeEntry | undefined,
): DiffableToolItem {
  if (!result) {
    const cached = singleEntryDiffItemCache.get(call);
    if (cached) return cached;
    const item: DiffableToolItem = {
      title: call.toolName ?? call.title,
      toolName: call.toolName,
      rawInput: call.toolInput,
      output: call.content,
      diffStat: call.diffStat,
    };
    singleEntryDiffItemCache.set(call, item);
    return item;
  }

  let byResult = pairedEntryDiffItemCache.get(call);
  if (byResult) {
    const cached = byResult.get(result);
    if (cached) return cached;
  } else {
    byResult = new WeakMap<SessionTreeEntry, DiffableToolItem>();
    pairedEntryDiffItemCache.set(call, byResult);
  }

  const item: DiffableToolItem = {
    title: call.toolName ?? result.toolName ?? call.title ?? result.title,
    toolName: call.toolName ?? result.toolName,
    rawInput: call.toolInput ?? result.toolInput,
    output: result.content ?? call.content,
    diffStat: result.diffStat ?? call.diffStat,
  };
  byResult.set(result, item);
  return item;
}

/**
 * Extracts deduplicated native fallback tool diffs from session tree entries.
 * Pairs `tool_call` and `tool_result` entries by `toolCallId`, `parentId`, or `${entry.id}_res`,
 * skips errored/failed/blocked/running tool runs, normalizes `./` paths against checkpoints,
 * and caches `DiffableToolItem` objects by entry reference so `extractAllToolDiffs` hits its WeakMap.
 */
export function extractNativeFallbackToolDiffs(
  entries: ReadonlyArray<SessionTreeEntry>,
  checkpoints: ReadonlyArray<Pick<FileCheckpointRecord, 'filePath'>>,
): ParsedDiffStats[] {
  if (entries.length === 0) return [];

  const resultByToolCallId = new Map<string, SessionTreeEntry>();
  const resultByParent = new Map<string, SessionTreeEntry>();
  const resultById = new Map<string, SessionTreeEntry>();

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (entry.kind !== 'tool_result') continue;
    if (entry.toolCallId && !resultByToolCallId.has(entry.toolCallId)) {
      resultByToolCallId.set(entry.toolCallId, entry);
    }
    if (entry.parentId && !resultByParent.has(entry.parentId)) {
      resultByParent.set(entry.parentId, entry);
    }
    if (!resultById.has(entry.id)) {
      resultById.set(entry.id, entry);
    }
  }

  const checkpointPaths = new Set(checkpoints.map((c) => normalizePathKey(c.filePath)));
  const consumed = new Set<string>();
  const extra: ParsedDiffStats[] = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    let diffItem: DiffableToolItem | null = null;

    if (entry.kind === 'tool_call') {
      const paired =
        resultByToolCallId.get(entry.toolCallId ?? entry.id) ??
        resultByParent.get(entry.id) ??
        resultById.get(`${entry.id}_res`);
      if (paired) consumed.add(paired.id);

      const resolvedStatus = paired?.toolStatus ?? entry.toolStatus;
      const isError = paired?.isError === true || entry.isError === true;
      if (isExcludedToolState(resolvedStatus, isError)) continue;
      diffItem = getOrCreatePairedDiffItem(entry, paired);
    } else if (entry.kind === 'tool_result' && !consumed.has(entry.id)) {
      if (isExcludedToolState(entry.toolStatus, entry.isError === true)) continue;
      diffItem = getOrCreatePairedDiffItem(entry, undefined);
    } else {
      continue;
    }

    const res = extractAllToolDiffs(diffItem);
    if (!res) continue;
    for (const d of res.diffs) {
      if (!checkpointPaths.has(normalizePathKey(d.filePath))) {
        extra.push(d);
      }
    }
  }

  return aggregateFileDiffs(extra);
}
