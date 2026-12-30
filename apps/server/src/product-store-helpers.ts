/**
 * Osmat v2.5.0 Pure ProductStore Helpers, Types, Cloning, Settings Normalization & Markdown Export.
 * Extracted from `product-store.ts` to keep every source module clean and below 800 lines.
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import {
  deriveBranchPreview,
  isReasoningEffort,
  normalizeGenerationParams,
  normalizeLegacyFlatEntryParents,
  projectActiveBranchEntries,
  resolveBranchTodos,
  resolveEffectiveSessionLeafId,
  truncateSessionTreeEntries,
} from '@osmat/protocol';
import type {
  FileCheckpointRecord,
  ModelGenerationParams,
  PersistentChatSession, RunStreamSseEvent, SessionTreeEntry, SkillDocument, TodoChecklistItem, ToolApprovalDecision, WireUserMessage,
} from '@osmat/protocol';
import { getBuiltinSkills } from '@osmat/harness';
import { sameGenerationParams } from './generation-params-helpers.js';
import type { ProductSqliteEngine, SessionSearchHit, SessionSummaryRow } from './product-sqlite.js';
import { beginCorruptSqliteQuarantine, extractRawSnippet, isCorruptSqliteError } from './product-sqlite-schema.js';
import { hasSessionBranches } from './session-page-helpers.js';
import type { SteerRunConfig } from './steer-config.js';
import {
  VALID_MODES,
  VALID_PLANES,
  VALID_STRENGTH_PROFILES,
  type ProductSettings,
} from './product-settings-helpers.js';

export {
  DEFAULT_SIDEBAR_PAGES,
  VALID_MODES,
  VALID_PLANES,
  VALID_STRENGTH_PROFILES,
  applyOriginSafeSettingsPatch,
  buildDefaultProductSettings,
  computeAgentHubAuthFingerprint,
  extractNormalizedOrigin,
  maskSecretKey,
  normalizeProductSettings,
  stripCredentialCrLf,
  toPublicProductSettings,
  type ProductSettings,
  type PublicProductSettings,
} from './product-settings-helpers.js';

export interface PendingRunApprovalState {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  code: string;
  reason: string;
  risk: 'medium' | 'high' | 'critical';
  createdAt: string;
  resolve: (decision: ToolApprovalDecision) => void;
}

export interface ActiveRunSummary {
  runId: string;
  sessionId: string;
  compareGroupId?: string;
  status: 'running' | 'awaiting_approval' | 'completed' | 'failed';
  startedAt: string;
  lastSeq: number;
  pendingApproval: Omit<PendingRunApprovalState, 'resolve'> | null;
}

export interface ActiveRunController {
  runId: string;
  sessionId: string;
  compareGroupId?: string;
  startedAt: string;
  status: 'running' | 'awaiting_approval' | 'completed' | 'failed';
  abortController: AbortController;
  steerQueue: WireUserMessage[];
  steerClosed?: boolean;
  acceptsSteerImages?: boolean;
  lockedConfig?: SteerRunConfig;
  events: Array<{ seq: number; event: RunStreamSseEvent }>;
  lastSeq: number;
  maxEvictedSeq: number;
  subscribers: Set<(seq: number, event: RunStreamSseEvent) => void>;
  finishListeners?: Set<() => void>;
  pendingApproval?: PendingRunApprovalState;
  finishedAtMs?: number;
  promptSuggestion?: Promise<import('./prompt-suggestion.js').RunPromptSuggestion | null>;
}

export interface ProductStoreOptions {
  dataDir?: string;
  workspaceRoot?: string;
  magpieUrl?: string;
  seedMagpieUrlDefault?: boolean;
}

export type CreateSessionInput = Partial<Pick<
  PersistentChatSession,
  'sessionId' | 'title' | 'workspaceLabel' | 'workspacePath' | 'agentId' | 'strengthProfile'
  | 'modelId' | 'effort' | 'generationParams' | 'harnessMode' | 'executionPlane'
  | 'pinned' | 'archived' | 'groupId' | 'entries' | 'todos' | 'parentSessionId' | 'branchedFromEntryId'
  | 'activeLeafId' | 'allowedTools'
>>;

/** What a run of a conversation takes from it. "Always allow" grants are left out: they belong to that one conversation. */
export type SessionRunSettings = Pick<
  PersistentChatSession,
  'modelId' | 'workspacePath' | 'agentId' | 'strengthProfile' | 'effort' | 'generationParams' | 'harnessMode' | 'executionPlane'
>;

export type UpdateSessionPatch = Partial<Pick<
  PersistentChatSession,
  'title' | 'pinned' | 'archived' | 'groupId' | 'workspaceLabel' | 'workspacePath' | 'agentId' | 'strengthProfile'
  | 'modelId' | 'effort' | 'harnessMode' | 'executionPlane' | 'todos' | 'activeLeafId' | 'allowedTools'
>> & { generationParams?: ModelGenerationParams | null };

export type PersistentChatSessionSummary = PersistentChatSession & {
  entryCount?: number;
  lastPreview?: string;
  summaryOnly?: boolean;
};

export function cloneEntry(entry: SessionTreeEntry): SessionTreeEntry {
  return {
    ...entry,
    ...(entry.toolInput ? { toolInput: { ...entry.toolInput } } : {}),
    ...(entry.diffStat ? { diffStat: { ...entry.diffStat } } : {}),
    ...(entry.compaction
      ? {
          compaction: {
            ...entry.compaction,
            constraints: [...entry.compaction.constraints],
            ...(entry.compaction.userRules ? { userRules: [...entry.compaction.userRules] } : {}),
            ...(entry.compaction.identifiers ? { identifiers: [...entry.compaction.identifiers] } : {}),
            done: [...entry.compaction.done],
            inProgress: [...entry.compaction.inProgress],
            keyDecisions: [...entry.compaction.keyDecisions],
            nextSteps: [...entry.compaction.nextSteps],
            readFiles: [...entry.compaction.readFiles],
            modifiedFiles: [...entry.compaction.modifiedFiles],
          },
        }
      : {}),
  };
}

export const cloneSession = (s: PersistentChatSession): PersistentChatSession => ({
  ...s,
  ...(s.generationParams ? { generationParams: { ...s.generationParams } } : {}),
  entries: s.entries.map(cloneEntry),
  todos: s.todos.map((t) => ({ ...t })),
  ...(s.allowedTools ? { allowedTools: [...s.allowedTools] } : {}),
});

export function sessionToSummaryRow(s: PersistentChatSession): SessionSummaryRow {
  return {
    sessionId: s.sessionId,
    title: s.title,
    pinned: s.pinned,
    archived: s.archived,
    ...(typeof s.groupId === 'string' && s.groupId.trim() ? { groupId: s.groupId.trim() } : {}),
    workspaceLabel: s.workspaceLabel,
    ...(s.workspacePath ? { workspacePath: s.workspacePath } : {}),
    agentId: s.agentId ?? 'osmat',
    strengthProfile: s.strengthProfile ?? 'auto',
    effort: s.effort ?? '',
    ...(s.generationParams ? { generationParams: { ...s.generationParams } } : {}),
    modelId: s.modelId,
    harnessMode: s.harnessMode,
    executionPlane: s.executionPlane,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
    ...(s.branchedFromEntryId ? { branchedFromEntryId: s.branchedFromEntryId } : {}),
    ...(s.activeLeafId !== undefined ? { activeLeafId: s.activeLeafId } : {}),
    ...(s.allowedTools && s.allowedTools.length > 0 ? { allowedTools: [...s.allowedTools] } : {}),
    todos: s.todos.map((t) => ({ ...t })),
    entryCount: s.entries.length,
    lastPreview: deriveBranchPreview(s.entries, s.activeLeafId),
    hasBranches: hasSessionBranches(s.entries),
  };
}

export function summaryRowToSession(
  meta: SessionSummaryRow,
  entries: SessionTreeEntry[],
  summaryOnly = false,
): PersistentChatSessionSummary {
  return {
    sessionId: meta.sessionId,
    title: meta.title,
    pinned: meta.pinned,
    archived: meta.archived,
    ...(typeof meta.groupId === 'string' && meta.groupId.trim() ? { groupId: meta.groupId.trim() } : {}),
    workspaceLabel: meta.workspaceLabel,
    ...(meta.workspacePath ? { workspacePath: meta.workspacePath } : {}),
    agentId: meta.agentId,
    strengthProfile: meta.strengthProfile,
    effort: meta.effort,
    ...(meta.generationParams ? { generationParams: { ...meta.generationParams } } : {}),
    modelId: meta.modelId,
    harnessMode: meta.harnessMode,
    executionPlane: meta.executionPlane,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    entries,
    todos: meta.todos.map((t) => ({ ...t })),
    ...(meta.parentSessionId ? { parentSessionId: meta.parentSessionId } : {}),
    ...(meta.branchedFromEntryId ? { branchedFromEntryId: meta.branchedFromEntryId } : {}),
    ...(meta.activeLeafId !== undefined ? { activeLeafId: meta.activeLeafId } : {}),
    ...(meta.allowedTools && meta.allowedTools.length > 0 ? { allowedTools: [...meta.allowedTools] } : {}),
    ...(summaryOnly ? { entryCount: meta.entryCount, lastPreview: meta.lastPreview, summaryOnly: true } : {}),
  };
}

export function sliceEntriesUpToBranch(entries: SessionTreeEntry[], entryId?: string): SessionTreeEntry[] | null {
  if (!entryId?.trim()) return entries.map(cloneEntry);
  const targetId = entryId.trim();
  const targetIdx = entries.findIndex((e) => e.id === targetId);
  if (targetIdx === -1) return null;

  const hasTreeLinks = entries.some((e) => typeof e.parentId === 'string' && e.parentId.trim().length > 0);
  if (!hasTreeLinks) {
    return entries.slice(0, targetIdx + 1).map(cloneEntry);
  }
  return projectActiveBranchEntries(entries, targetId).map(cloneEntry);
}

/**
 * Lazily materializes linear `parentId` links on a session's leading legacy flat prefix
 * before appending a branched turn, persisting only changed entries in place and keeping
 * `activeLeafId` intact.
 */
export function materializeLegacyFlatSessionParents(
  productStore: {
    appendSessionEntries: (id: string, incomingEntries: SessionTreeEntry[]) => PersistentChatSession | undefined;
    updateSession: (id: string, patch: UpdateSessionPatch) => PersistentChatSession | undefined;
  },
  session: PersistentChatSession,
): PersistentChatSession {
  const normalized = normalizeLegacyFlatEntryParents(session.entries);
  if (normalized === session.entries) return session;
  const changed = normalized.filter((entry, idx) => entry !== session.entries[idx]);
  if (changed.length === 0) return session;
  const prevActiveLeafId = session.activeLeafId;
  const updated = productStore.appendSessionEntries(session.sessionId, changed) ?? { ...session, entries: normalized };
  if (prevActiveLeafId !== updated.activeLeafId) {
    return productStore.updateSession(session.sessionId, {
      activeLeafId: prevActiveLeafId === undefined ? '' : prevActiveLeafId,
    }) ?? updated;
  }
  return updated;
}

export function buildBranchedSessionInput(
  source: PersistentChatSession,
  entryId?: string,
  newTitle?: string,
  opts?: { beforeEntryId?: string; groupId?: string | null },
): CreateSessionInput | undefined {
  const beforeEntryId = opts?.beforeEntryId?.trim() || undefined;
  const explicitEntryId = beforeEntryId ? undefined : (entryId?.trim() || undefined);
  const effectiveLeafId = resolveEffectiveSessionLeafId(source.entries, source.activeLeafId);
  let sliced: SessionTreeEntry[];
  let resolvedEntryId: string | undefined;
  let branchedActiveLeafId: string | null | undefined;
  if (beforeEntryId) {
    const upToTarget = sliceEntriesUpToBranch(source.entries, beforeEntryId);
    if (upToTarget === null) return undefined;
    sliced = upToTarget.slice(0, -1);
    resolvedEntryId = sliced.at(-1)?.id;
    branchedActiveLeafId = resolvedEntryId ?? null;
  } else if (explicitEntryId) {
    const explicitSliced = sliceEntriesUpToBranch(source.entries, explicitEntryId);
    if (explicitSliced === null) return undefined;
    sliced = explicitSliced;
    resolvedEntryId = explicitEntryId;
    branchedActiveLeafId = explicitEntryId;
  } else if (source.activeLeafId === null) {
    sliced = [];
    branchedActiveLeafId = null;
  } else {
    const activeSliced = effectiveLeafId ? sliceEntriesUpToBranch(source.entries, effectiveLeafId) : [];
    sliced = activeSliced ?? [];
    resolvedEntryId = activeSliced ? (effectiveLeafId ?? undefined) : undefined;
    branchedActiveLeafId = resolvedEntryId;
  }
  const copyFallbackTodos = !beforeEntryId && source.activeLeafId !== null
    && (effectiveLeafId !== null ? resolvedEntryId === effectiveLeafId : source.entries.length === 0);
  const branchTodos = resolveBranchTodos(source.entries, resolvedEntryId ?? null, copyFallbackTodos ? source.todos : []);
  const rawGroupId = opts?.groupId !== undefined ? opts.groupId : source.groupId;
  const branchedGroupId = typeof rawGroupId === 'string' && rawGroupId.trim() ? rawGroupId.trim() : undefined;
  return {
    title: newTitle?.trim() || `${source.title} (分支)`,
    ...(branchedGroupId ? { groupId: branchedGroupId } : {}),
    workspaceLabel: source.workspaceLabel,
    workspacePath: source.workspacePath,
    agentId: source.agentId,
    strengthProfile: source.strengthProfile,
    effort: source.effort,
    ...(source.generationParams ? { generationParams: { ...source.generationParams } } : {}),
    modelId: source.modelId,
    harnessMode: source.harnessMode,
    executionPlane: source.executionPlane,
    entries: sliced,
    todos: branchTodos,
    parentSessionId: source.sessionId,
    ...(resolvedEntryId ? { branchedFromEntryId: resolvedEntryId } : {}),
    ...(branchedActiveLeafId !== undefined ? { activeLeafId: branchedActiveLeafId } : {}),
    ...(source.allowedTools && source.allowedTools.length > 0 ? { allowedTools: [...source.allowedTools] } : {}),
  };
}

function parseIsoTimestampMs(raw: string | undefined): number {
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function mergeSeedSkills(
  persisted: SkillDocument[] | null,
  diskSkills?: SkillDocument[] | null,
  options?: { hasDiskSkillsDir?: boolean },
): SkillDocument[] {
  const builtins = getBuiltinSkills();
  const byId = new Map<string, SkillDocument>(builtins.map((b) => [b.id, { ...b, source: 'builtin' }]));
  const persistedCustom = new Map<string, SkillDocument>();

  if (Array.isArray(persisted)) {
    for (const item of persisted) {
      if (!item || typeof item.id !== 'string') continue;
      const existingBuiltin = byId.get(item.id);
      if (existingBuiltin?.builtin) {
        byId.set(item.id, {
          ...existingBuiltin,
          source: 'builtin',
          enabled: typeof item.enabled === 'boolean' ? item.enabled : existingBuiltin.enabled,
          autoLoad: typeof item.autoLoad === 'boolean' ? item.autoLoad : existingBuiltin.autoLoad,
        });
      } else if (!item.builtin && item.source !== 'project') {
        persistedCustom.set(item.id, { ...item, builtin: false, source: 'global' });
      }
    }
  }

  if (diskSkills !== undefined && diskSkills !== null) {
    const diskById = new Map<string, SkillDocument>();
    for (const ds of diskSkills) {
      if (!ds || typeof ds.id !== 'string' || ds.builtin) continue;
      if (byId.get(ds.id)?.builtin) continue;
      diskById.set(ds.id, { ...ds, builtin: false, source: 'global' });
    }
    for (const [id, disk] of diskById) {
      const saved = persistedCustom.get(id);
      if (!saved) {
        byId.set(id, disk);
      } else {
        const diskMs = parseIsoTimestampMs(disk.updatedAt);
        const savedMs = parseIsoTimestampMs(saved.updatedAt);
        byId.set(id, diskMs > savedMs ? disk : saved);
      }
    }
    if (!options?.hasDiskSkillsDir) {
      for (const [id, saved] of persistedCustom) {
        if (!byId.has(id)) byId.set(id, saved);
      }
    }
  } else {
    for (const [id, saved] of persistedCustom) {
      byId.set(id, saved);
    }
  }

  return Array.from(byId.values());
}

export function stripCheckpointBlobs(cp: FileCheckpointRecord): FileCheckpointRecord {
  if (!cp.beforeContent && !cp.afterContent) return { ...cp };
  return { ...cp, beforeContent: '', afterContent: '' };
}

export function pruneSessionCheckpoints(
  checkpointsMeta: FileCheckpointRecord[],
  checkpointsMetaById: Map<string, FileCheckpointRecord>,
  memoryCheckpointBlobs: Map<string, { beforeContent: string; afterContent: string }>,
  sessionId: string,
  onRemoved?: (checkpointId: string) => void,
): number {
  let removed = 0;
  let writeIdx = 0;
  for (let i = 0; i < checkpointsMeta.length; i += 1) {
    const cp = checkpointsMeta[i]!;
    if (cp.sessionId === sessionId) {
      checkpointsMetaById.delete(cp.checkpointId);
      memoryCheckpointBlobs.delete(cp.checkpointId);
      onRemoved?.(cp.checkpointId);
      removed += 1;
    } else {
      checkpointsMeta[writeIdx] = cp;
      writeIdx += 1;
    }
  }
  if (removed > 0) checkpointsMeta.length = writeIdx;
  return removed;
}

export interface AuthoritativeRunStoreView {
  getSessionRevision(id: string): number | undefined;
  getSessionEpoch(sessionId: string): number;
  getActiveRun(runIdOrSessionId: string): ActiveRunController | undefined;
}

export function isRunAuthoritativeForSession(
  store: AuthoritativeRunStoreView,
  sessionId: string,
  runEpoch: number,
  runCtrl: ActiveRunController,
): boolean {
  return (
    store.getSessionRevision(sessionId) !== undefined &&
    store.getSessionEpoch(sessionId) === runEpoch &&
    (store.getActiveRun(runCtrl.runId) === runCtrl || store.getActiveRun(sessionId) === runCtrl)
  );
}

export function createRunCheckpointHandler(params: {
  store: AuthoritativeRunStoreView & { addCheckpoint(rec: FileCheckpointRecord): FileCheckpointRecord };
  sessionId: string;
  runEpoch: number;
  runCtrl: ActiveRunController;
  workspacePath: string;
  currentEntry?: () => { turnId?: string; entryId?: string };
}): (cp: FileCheckpointRecord) => void {
  const { store, sessionId, runEpoch, runCtrl, workspacePath } = params;
  return (cp) => {
    if (!isRunAuthoritativeForSession(store, sessionId, runEpoch, runCtrl)) return;
    const current = params.currentEntry?.();
    if (!cp.turnId && current?.turnId) cp.turnId = current.turnId;
    if (!cp.entryId && current?.entryId) cp.entryId = current.entryId;
    cp.checkpointId = store.addCheckpoint({ ...cp, workspacePath }).checkpointId;
  };
}

export function buildNewSessionRecord(
  input: CreateSessionInput,
  defaults: { workspaceLabel: string; settings: ProductSettings },
): PersistentChatSession {
  const sessionId = input.sessionId?.trim() || `sess_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const now = new Date().toISOString();
  const cleanWsPath = input.workspacePath?.trim() || undefined;
  const derivedLabel = input.workspaceLabel?.trim() || (cleanWsPath ? basename(resolve(cleanWsPath)) || cleanWsPath : defaults.workspaceLabel);
  const entries = (input.entries ?? []).map(cloneEntry);
  const normalizedAllowedTools = Array.isArray(input.allowedTools)
    ? Array.from(new Set(input.allowedTools.map((t) => String(t).trim()).filter(Boolean)))
    : [];
  const resolvedActiveLeafId: string | null | undefined =
    input.activeLeafId === null
      ? null
      : typeof input.activeLeafId === 'string' && input.activeLeafId.trim()
        ? input.activeLeafId.trim()
        : undefined;
  const generationParams = normalizeGenerationParams(input.generationParams);
  const resolvedGroupId = typeof input.groupId === 'string' && input.groupId.trim()
    ? input.groupId.trim()
    : input.groupId === null
      ? null
      : undefined;
  return {
    sessionId,
    title: input.title?.trim() || '新建对话',
    pinned: Boolean(input.pinned),
    archived: Boolean(input.archived),
    ...(resolvedGroupId !== undefined ? { groupId: resolvedGroupId } : {}),
    workspaceLabel: derivedLabel,
    ...(cleanWsPath ? { workspacePath: resolve(cleanWsPath) } : {}),
    agentId: input.agentId?.trim() || 'osmat',
    strengthProfile: input.strengthProfile && VALID_STRENGTH_PROFILES.has(input.strengthProfile) ? input.strengthProfile : 'auto',
    effort: isReasoningEffort(input.effort) ? input.effort : '',
    ...(generationParams ? { generationParams } : {}),
    modelId: input.modelId?.trim() || defaults.settings.defaultModelId,
    harnessMode: input.harnessMode && VALID_MODES.has(input.harnessMode) ? input.harnessMode : defaults.settings.defaultHarnessMode,
    executionPlane: input.executionPlane && VALID_PLANES.has(input.executionPlane) ? input.executionPlane : defaults.settings.defaultExecutionPlane,
    createdAt: now,
    updatedAt: now,
    entries,
    todos: (input.todos ?? []).map((t) => ({ ...t })),
    ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
    ...(input.branchedFromEntryId ? { branchedFromEntryId: input.branchedFromEntryId } : {}),
    ...(resolvedActiveLeafId !== undefined ? { activeLeafId: resolvedActiveLeafId } : {}),
    ...(normalizedAllowedTools.length > 0 ? { allowedTools: normalizedAllowedTools } : {}),
  };
}

export class InvalidActiveLeafIdError extends Error {
  readonly code = 'invalid_active_leaf_id';
  readonly activeLeafId: string;

  constructor(activeLeafId: string) {
    super(activeLeafId ? `Active leaf entry "${activeLeafId}" does not exist in session.` : 'Active leaf must be a non-empty entry ID or null.');
    this.name = 'InvalidActiveLeafIdError';
    this.activeLeafId = activeLeafId;
  }
}

export function assertValidPatchActiveLeafId(
  entries: readonly SessionTreeEntry[],
  activeLeafId: UpdateSessionPatch['activeLeafId'],
): void {
  if (activeLeafId === undefined || activeLeafId === null || typeof activeLeafId !== 'string') return;
  const trimmed = activeLeafId.trim();
  if (!trimmed) return;
  if (!entries.some((e) => e.id === trimmed)) {
    throw new InvalidActiveLeafIdError(trimmed);
  }
}

export function resolveAndValidateStreamRunLeaf(input: {
  entries: readonly SessionTreeEntry[];
  hasBranchParent: boolean;
  branchParent: string | null;
  truncateBefore: string;
  rawActiveLeafId: unknown;
}): string | null | undefined {
  const retained = input.truncateBefore
    ? (truncateSessionTreeEntries(input.entries, { beforeEntryId: input.truncateBefore })?.entries ?? input.entries)
    : input.entries;
  if (input.hasBranchParent) {
    assertValidPatchActiveLeafId(retained, input.branchParent);
    return undefined;
  }
  const raw = input.rawActiveLeafId;
  if (raw === undefined || raw === null) return raw;
  if (typeof raw !== 'string' || !raw.trim()) throw new InvalidActiveLeafIdError('');
  const leaf = raw.trim();
  assertValidPatchActiveLeafId(retained, leaf);
  return leaf;
}

export function syncBranchTodosToSessionAndMeta(
  full: PersistentChatSession,
  meta: SessionSummaryRow,
  fallbackTodos: readonly TodoChecklistItem[] = full.todos,
): void {
  const projected = resolveBranchTodos(full.entries, meta.activeLeafId, fallbackTodos);
  meta.todos = projected;
  full.todos = projected.map((t) => ({ ...t }));
}

export function applySessionMetaPatch(
  meta: SessionSummaryRow,
  patch: UpdateSessionPatch,
  hot?: PersistentChatSession,
): { changed: boolean; invalidateCache: boolean } {
  let invalidateCache = false;
  let changed = false;
  if (typeof patch.title === 'string' && patch.title.trim() && patch.title.trim() !== meta.title) {
    meta.title = patch.title.trim(); changed = true;
  }
  if (typeof patch.pinned === 'boolean' && patch.pinned !== meta.pinned) {
    meta.pinned = patch.pinned; changed = true;
  }
  if (typeof patch.archived === 'boolean' && patch.archived !== meta.archived) {
    meta.archived = patch.archived; changed = true;
  }
  if (patch.groupId !== undefined) {
    const nextGroupId = typeof patch.groupId === 'string' && patch.groupId.trim() ? patch.groupId.trim() : undefined;
    const prevGroupId = typeof meta.groupId === 'string' && meta.groupId.trim() ? meta.groupId.trim() : undefined;
    if (nextGroupId !== prevGroupId) {
      if (nextGroupId) meta.groupId = nextGroupId;
      else delete meta.groupId;
      changed = true;
    }
  }
  if (patch.workspacePath === '') {
    if (meta.workspacePath || meta.workspaceLabel) {
      delete meta.workspacePath;
      meta.workspaceLabel = '';
      invalidateCache = true;
      changed = true;
    }
  } else if (typeof patch.workspacePath === 'string' && patch.workspacePath.trim()) {
    const nextWs = resolve(patch.workspacePath.trim());
    if (nextWs !== meta.workspacePath) {
      meta.workspacePath = nextWs;
      meta.workspaceLabel = patch.workspaceLabel?.trim() || basename(nextWs) || nextWs;
      invalidateCache = true; changed = true;
    }
  } else if (typeof patch.workspaceLabel === 'string' && patch.workspaceLabel.trim() && patch.workspaceLabel.trim() !== meta.workspaceLabel) {
    meta.workspaceLabel = patch.workspaceLabel.trim(); changed = true;
  }
  if (typeof patch.agentId === 'string' && patch.agentId.trim() && patch.agentId.trim() !== meta.agentId) {
    meta.agentId = patch.agentId.trim(); changed = true;
  }
  if (patch.strengthProfile && VALID_STRENGTH_PROFILES.has(patch.strengthProfile) && patch.strengthProfile !== meta.strengthProfile) {
    meta.strengthProfile = patch.strengthProfile; invalidateCache = true; changed = true;
  }
  if (typeof patch.modelId === 'string' && patch.modelId.trim() && patch.modelId.trim() !== meta.modelId) {
    meta.modelId = patch.modelId.trim(); invalidateCache = true; changed = true;
  }
  if ((patch.effort === '' || isReasoningEffort(patch.effort)) && patch.effort !== meta.effort) {
    meta.effort = patch.effort; changed = true;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'generationParams')) {
    const nextGen = normalizeGenerationParams(patch.generationParams);
    if (!sameGenerationParams(meta.generationParams, nextGen)) {
      if (nextGen) meta.generationParams = nextGen;
      else delete meta.generationParams;
      changed = true;
    }
  }
  if (patch.harnessMode && VALID_MODES.has(patch.harnessMode) && patch.harnessMode !== meta.harnessMode) {
    meta.harnessMode = patch.harnessMode; invalidateCache = true; changed = true;
  }
  if (patch.executionPlane && VALID_PLANES.has(patch.executionPlane) && patch.executionPlane !== meta.executionPlane) {
    meta.executionPlane = patch.executionPlane; invalidateCache = true; changed = true;
  }
  if (Array.isArray(patch.todos)) {
    meta.todos = patch.todos.map((t) => ({ ...t })); changed = true;
  }
  if (patch.activeLeafId !== undefined) {
    const nextLeaf: string | null | undefined =
      patch.activeLeafId === null
        ? null
        : typeof patch.activeLeafId === 'string' && patch.activeLeafId.trim()
          ? patch.activeLeafId.trim()
          : undefined;
    if (nextLeaf !== meta.activeLeafId) {
      if (nextLeaf !== undefined) meta.activeLeafId = nextLeaf;
      else delete meta.activeLeafId;
      changed = true;
    }
  }
  if (Array.isArray(patch.allowedTools)) {
    meta.allowedTools = Array.from(new Set(patch.allowedTools.map((t) => String(t).trim()).filter(Boolean)));
    changed = true;
  }
  if (changed) {
    meta.updatedAt = new Date().toISOString();
    if (hot) {
      hot.title = meta.title; hot.pinned = meta.pinned; hot.archived = meta.archived;
      if (meta.groupId) hot.groupId = meta.groupId;
      else delete hot.groupId;
      hot.workspaceLabel = meta.workspaceLabel;
      if (meta.workspacePath) hot.workspacePath = meta.workspacePath;
      else delete hot.workspacePath;
      hot.agentId = meta.agentId; hot.strengthProfile = meta.strengthProfile; hot.effort = meta.effort;
      if (meta.generationParams) hot.generationParams = { ...meta.generationParams };
      else delete hot.generationParams;
      hot.modelId = meta.modelId; hot.harnessMode = meta.harnessMode;
      hot.executionPlane = meta.executionPlane; hot.todos = meta.todos;
      if (meta.activeLeafId !== undefined) hot.activeLeafId = meta.activeLeafId;
      else delete hot.activeLeafId;
      if (meta.allowedTools) hot.allowedTools = [...meta.allowedTools];
      hot.updatedAt = meta.updatedAt;
    }
  }
  return { changed, invalidateCache };
}

export function searchHotSessionsInMemory(
  sessions: Iterable<PersistentChatSession>,
  query: string,
  limit = 20,
  offset = 0,
): SessionSearchHit[] {
  const clean = query.trim();
  if (!clean) return [];
  const capped = Math.max(1, Math.min(100, Math.trunc(Number.isFinite(limit) ? limit : 20)));
  const safeOffset = Math.max(0, Math.trunc(Number.isFinite(offset) ? offset : 0));
  const lower = clean.toLowerCase();
  const ordered = Array.from(sessions).sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const byTime = b.updatedAt.localeCompare(a.updatedAt);
    return byTime !== 0 ? byTime : a.sessionId.localeCompare(b.sessionId);
  });
  const hits: SessionSearchHit[] = [];
  for (const s of ordered) {
    let matchedEntry: SessionTreeEntry | undefined;
    for (let i = s.entries.length - 1; i >= 0; i -= 1) {
      const e = s.entries[i]!;
      if ((e.content ?? '').toLowerCase().includes(lower)) {
        matchedEntry = e;
        break;
      }
    }
    if (matchedEntry) {
      hits.push({
        sessionId: s.sessionId,
        title: s.title,
        updatedAt: s.updatedAt,
        entryId: matchedEntry.id,
        snippet: extractRawSnippet(matchedEntry.content ?? '', clean, 180),
      });
    } else if (s.title.toLowerCase().includes(lower)) {
      hits.push({
        sessionId: s.sessionId,
        title: s.title,
        updatedAt: s.updatedAt,
        snippet: extractRawSnippet(s.title, clean, 180),
      });
    }
    if (hits.length >= safeOffset + capped) break;
  }
  return hits.slice(safeOffset, safeOffset + capped);
}

export function formatSessionExportMarkdown(session: PersistentChatSession): { markdown: string; filename: string } {
  const activeEntries = projectActiveBranchEntries(session.entries, session.activeLeafId);
  const activeTodos = resolveBranchTodos(
    session.entries,
    session.activeLeafId,
    session.activeLeafId === null ? [] : session.todos,
  );
  const lines: string[] = [
    `# ${session.title}`, '',
    `- **Session ID**: \`${session.sessionId}\``,
    `- **Model**: \`${session.modelId}\``,
    `- **Harness Mode**: \`${session.harnessMode}\``,
    `- **Execution Plane**: \`${session.executionPlane}\``,
    `- **Updated At**: ${session.updatedAt}`,
    ...(session.parentSessionId ? [`- **Branched From**: \`${session.parentSessionId}\` (${session.branchedFromEntryId ?? 'latest'})`] : []),
    '',
  ];
  if (activeTodos.length > 0) {
    lines.push('## Checklist', '');
    for (const item of activeTodos) {
      lines.push(`- [${item.status === 'completed' ? 'x' : item.status === 'in_progress' ? '-' : ' '}] ${item.title}`);
    }
    lines.push('');
  }
  lines.push('## Transcript', '');
  for (const entry of activeEntries) {
    if (entry.kind === 'user') lines.push(`### User (${entry.timestamp})`, '', entry.content ?? '', '');
    else if (entry.kind === 'assistant') {
      lines.push(`### Assistant — ${entry.modelId ?? session.modelId} (${entry.timestamp})`, '');
      if (entry.thinking) lines.push('<details><summary>Thinking</summary>', '', entry.thinking, '', '</details>', '');
      if (entry.content) lines.push(entry.content, '');
    } else if (entry.kind === 'tool_call') {
      lines.push(`#### Tool Call: \`${entry.toolName ?? 'tool'}\` (${entry.timestamp})`, '', '```json', JSON.stringify(entry.toolInput ?? {}, null, 2), '```', '');
    } else if (entry.kind === 'tool_result') {
      lines.push(`#### Tool Result: \`${entry.toolName ?? 'tool'}\` [${entry.toolStatus ?? 'completed'}]`, '');
      if (entry.diffStat?.patch) lines.push('```diff', entry.diffStat.patch, '```', '');
      else if (entry.content) lines.push('```text', entry.content, '```', '');
    } else if (entry.kind === 'compaction') {
      lines.push(`> **Context Checkpoint (${entry.timestamp})**: ${entry.content ?? ''}`, '');
    }
  }
  const slug = session.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'session';
  return { markdown: `${lines.join('\n').trimEnd()}\n`, filename: `osmat-${slug}-${session.sessionId.slice(-6)}.md` };
}

export interface SqliteBootSnapshot {
  sqlite: ProductSqliteEngine;
  settings: Partial<ProductSettings> | null;
  skills: SkillDocument[] | null;
  sessionMetas: SessionSummaryRow[];
  checkpointsMeta: FileCheckpointRecord[];
}

export function loadSqliteBootSnapshot(
  initialSqlite: ProductSqliteEngine,
  reopenSqlite: (() => ProductSqliteEngine) | null,
): SqliteBootSnapshot {
  let sqlite = initialSqlite;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const settings = sqlite.getKvJson<Partial<ProductSettings>>('settings');
      const skills = sqlite.getKvJson<SkillDocument[]>('skills');
      const sessionMetas = sqlite.listSessionMeta(true);
      // Load checkpoint metadata ONLY (zero large blobs loaded into RAM at boot!)
      const checkpointsMeta = sqlite.listCheckpointsMeta().reverse();
      return { sqlite, settings, skills, sessionMetas, checkpointsMeta };
    } catch (err) {
      if (attempt > 0 || !reopenSqlite || !isCorruptSqliteError(err)) {
        sqlite.close();
        throw err;
      }
      const { backupPath } = beginCorruptSqliteQuarantine(sqlite.dbPath, () => {
        sqlite.closeWithoutCheckpoint();
      });
      console.error(`[ProductStore] Quarantined corrupt SQLite database to "${backupPath}" during startup read; reopening clean database (skipping legacy JSON auto-import).`);
      sqlite = reopenSqlite();
    }
  }
  throw new Error('SQLite startup read failed unexpectedly');
}
