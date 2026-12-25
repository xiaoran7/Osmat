/**
 * Osmat v2.5.0 Pure ProductStore Helpers, Types, Cloning, Settings Normalization & Markdown Export.
 * Extracted from `product-store.ts` to keep every source module clean and below 800 lines.
 * Author: Tanner
 */
import { createHash, randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { isReasoningEffort, resolveBranchTodos, resolveEffectiveSessionLeafId } from '@osmat/protocol';
import type {
  ExecutionPlane, FileCheckpointRecord, HarnessMode, ModelStrengthProfile,
  PersistentChatSession, RunStreamSseEvent, SessionTreeEntry, SkillDocument, ToolApprovalDecision, WireUserMessage,
} from '@osmat/protocol';
import { getBuiltinSkills } from '@osmat/harness';
import type { SessionSearchHit, SessionSummaryRow } from './product-sqlite.js';
import { extractRawSnippet } from './product-sqlite-schema.js';
import {
  extractValidProfileOrigin,
  mergeModelProfilesPatch,
  normalizeStoredProfiles,
  resolveUnifiedEndpointAndProfiles,
  syncLegacySingleEndpointIntoProfiles,
  toPublicModelProfiles,
  type ModelProviderProfilePatch,
  type PublicModelProviderProfile,
  type StoredModelProviderProfile,
} from './model-provider-profiles.js';

export const DEFAULT_SIDEBAR_PAGES = ['chat', 'terminal', 'prompts', 'devices'] as const;
export const VALID_MODES = new Set<HarnessMode>(['auto', 'pi-sovereign', 'omo-guarded', 'omo-dag']);
export const VALID_PLANES = new Set<ExecutionPlane>(['phone-direct-api', 'cloud-hub', 'workstation-remote', 'hybrid-auto']);
export const VALID_STRENGTH_PROFILES = new Set<ModelStrengthProfile>(['auto', 'strong-pi', 'weak-omo']);

export interface ProductSettings {
  startInstruction: string;
  defaultModelId: string;
  defaultHarnessMode: HarnessMode;
  defaultExecutionPlane: ExecutionPlane;
  upstreamBaseUrl: string;
  upstreamApiKey: string;
  modelProfiles?: StoredModelProviderProfile[];
  activeModelProfileId?: string;
  agentHubBaseUrl: string;
  agentHubToken: string;
  agentHubCookie: string;
  agentHubCfClientId: string;
  agentHubCfClientSecret: string;
  sidebarPages: string[];
  smartPcActiveMute: boolean;
  fcmEnabled: boolean;
  notificationsEnabled: boolean;
}

export interface PublicProductSettings extends Omit<ProductSettings, 'upstreamApiKey' | 'modelProfiles' | 'agentHubToken' | 'agentHubCookie' | 'agentHubCfClientSecret'> {
  upstreamApiKey: '';
  hasUpstreamApiKey: boolean;
  upstreamApiKeyMasked: string;
  modelProfiles: PublicModelProviderProfile[];
  activeModelProfileId: string;
  agentHubToken: '';
  agentHubCookie: '';
  agentHubCfClientSecret: '';
  hasAgentHubAuth: boolean;
  agentHubTokenMasked: string;
  agentHubAuthFingerprint: string;
  hasAgentHubCfSecret: boolean;
}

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
  status: 'running' | 'awaiting_approval' | 'completed' | 'failed';
  startedAt: string;
  lastSeq: number;
  pendingApproval: Omit<PendingRunApprovalState, 'resolve'> | null;
}

export interface ActiveRunController {
  runId: string;
  sessionId: string;
  startedAt: string;
  status: 'running' | 'awaiting_approval' | 'completed' | 'failed';
  abortController: AbortController;
  steerQueue: WireUserMessage[];
  acceptsSteerImages?: boolean;
  events: Array<{ seq: number; event: RunStreamSseEvent }>;
  lastSeq: number;
  subscribers: Set<(seq: number, event: RunStreamSseEvent) => void>;
  pendingApproval?: PendingRunApprovalState;
  finishedAtMs?: number;
}

export interface ProductStoreOptions {
  dataDir?: string;
  workspaceRoot?: string;
  magpieUrl?: string;
}

export type CreateSessionInput = Partial<Pick<
  PersistentChatSession,
  'sessionId' | 'title' | 'workspaceLabel' | 'workspacePath' | 'agentId' | 'strengthProfile'
  | 'modelId' | 'effort' | 'harnessMode' | 'executionPlane'
  | 'pinned' | 'archived' | 'entries' | 'todos' | 'parentSessionId' | 'branchedFromEntryId'
  | 'activeLeafId' | 'allowedTools'
>>;

export type UpdateSessionPatch = Partial<Pick<
  PersistentChatSession,
  'title' | 'pinned' | 'archived' | 'workspaceLabel' | 'workspacePath' | 'agentId' | 'strengthProfile'
  | 'modelId' | 'effort' | 'harnessMode' | 'executionPlane' | 'todos' | 'activeLeafId' | 'allowedTools'
>>;

export type PersistentChatSessionSummary = PersistentChatSession & {
  entryCount?: number;
  lastPreview?: string;
  summaryOnly?: boolean;
};

const toPureLf = (text: string): string => (text.indexOf('\r') === -1 ? text : text.replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
export const stripCredentialCrLf = (raw: string): string => raw.replace(/[\r\n]+/g, '').trim();

export function extractNormalizedOrigin(rawUrl: string | undefined): string {
  const trimmed = rawUrl ? stripCredentialCrLf(rawUrl) : '';
  if (!trimmed) return '';
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return '';
  }
}

export function maskSecretKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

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
  entries: s.entries.map(cloneEntry),
  todos: s.todos.map((t) => ({ ...t })),
  ...(s.allowedTools ? { allowedTools: [...s.allowedTools] } : {}),
});

export function derivePreview(entries: readonly SessionTreeEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!;
    if ((e.kind === 'assistant' || e.kind === 'user') && e.content) {
      return e.content.replace(/\s+/g, ' ').trim().slice(0, 140);
    }
  }
  return '';
}

export function sessionToSummaryRow(s: PersistentChatSession): SessionSummaryRow {
  return {
    sessionId: s.sessionId,
    title: s.title,
    pinned: s.pinned,
    archived: s.archived,
    workspaceLabel: s.workspaceLabel,
    ...(s.workspacePath ? { workspacePath: s.workspacePath } : {}),
    agentId: s.agentId ?? 'osmat',
    strengthProfile: s.strengthProfile ?? 'auto',
    effort: s.effort ?? '',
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
    lastPreview: derivePreview(s.entries),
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
    workspaceLabel: meta.workspaceLabel,
    ...(meta.workspacePath ? { workspacePath: meta.workspacePath } : {}),
    agentId: meta.agentId,
    strengthProfile: meta.strengthProfile,
    effort: meta.effort,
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

  const byId = new Map(entries.map((item) => [item.id, item]));
  const targetNode = entries[targetIdx]!;
  if (targetNode.parentId && byId.has(targetNode.parentId)) {
    const chain: SessionTreeEntry[] = [];
    const seen = new Set<string>();
    let cursor: SessionTreeEntry | undefined = targetNode;
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      chain.push(cloneEntry(cursor));
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
    return chain.reverse();
  }
  if (!targetNode.parentId && entries.some((e) => Boolean(e.parentId))) {
    return [cloneEntry(targetNode)];
  }
  return entries.slice(0, targetIdx + 1).map(cloneEntry);
}

export function buildBranchedSessionInput(
  source: PersistentChatSession,
  entryId?: string,
  newTitle?: string,
): CreateSessionInput | undefined {
  const explicitEntryId = entryId?.trim() || undefined;
  const effectiveLeafId = resolveEffectiveSessionLeafId(source.entries, source.activeLeafId);
  let sliced: SessionTreeEntry[];
  let resolvedEntryId: string | undefined;
  let branchedActiveLeafId: string | null | undefined;
  if (explicitEntryId) {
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
  const copyFallbackTodos = source.activeLeafId !== null
    && (effectiveLeafId !== null ? resolvedEntryId === effectiveLeafId : source.entries.length === 0);
  const branchTodos = resolveBranchTodos(source.entries, resolvedEntryId ?? null, copyFallbackTodos ? source.todos : []);
  return {
    title: newTitle?.trim() || `${source.title} (分支)`,
    workspaceLabel: source.workspaceLabel,
    workspacePath: source.workspacePath,
    agentId: source.agentId,
    strengthProfile: source.strengthProfile,
    effort: source.effort,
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

export function normalizeProductSettings(base: ProductSettings, patch: Partial<ProductSettings>): ProductSettings {
  const mode = patch.defaultHarnessMode && VALID_MODES.has(patch.defaultHarnessMode) ? patch.defaultHarnessMode : base.defaultHarnessMode;
  const plane = patch.defaultExecutionPlane && VALID_PLANES.has(patch.defaultExecutionPlane) ? patch.defaultExecutionPlane : base.defaultExecutionPlane;
  const pages = Array.isArray(patch.sidebarPages) && patch.sidebarPages.length > 0
    ? patch.sidebarPages.map((p) => String(p).trim()).filter(Boolean)
    : [...base.sidebarPages];
  const nextUpstreamBaseUrl = typeof patch.upstreamBaseUrl === 'string' ? stripCredentialCrLf(patch.upstreamBaseUrl) : base.upstreamBaseUrl;
  const nextUpstreamApiKey = typeof patch.upstreamApiKey === 'string' ? stripCredentialCrLf(patch.upstreamApiKey) : base.upstreamApiKey;
  const nextDefaultModelId = typeof patch.defaultModelId === 'string' ? stripCredentialCrLf(patch.defaultModelId) : base.defaultModelId;
  const unified = resolveUnifiedEndpointAndProfiles(
    patch.modelProfiles !== undefined ? patch.modelProfiles : base.modelProfiles,
    patch.activeModelProfileId !== undefined ? patch.activeModelProfileId : base.activeModelProfileId,
    { upstreamBaseUrl: nextUpstreamBaseUrl, upstreamApiKey: nextUpstreamApiKey, defaultModelId: nextDefaultModelId },
  );
  return {
    startInstruction: typeof patch.startInstruction === 'string' ? toPureLf(patch.startInstruction) : base.startInstruction,
    defaultModelId: unified.defaultModelId,
    defaultHarnessMode: mode,
    defaultExecutionPlane: plane,
    upstreamBaseUrl: unified.upstreamBaseUrl,
    upstreamApiKey: unified.upstreamApiKey,
    modelProfiles: unified.modelProfiles,
    activeModelProfileId: unified.activeModelProfileId,
    agentHubBaseUrl: typeof patch.agentHubBaseUrl === 'string' ? stripCredentialCrLf(patch.agentHubBaseUrl) : base.agentHubBaseUrl,
    agentHubToken: typeof patch.agentHubToken === 'string' ? stripCredentialCrLf(patch.agentHubToken) : base.agentHubToken,
    agentHubCookie: typeof patch.agentHubCookie === 'string' ? stripCredentialCrLf(patch.agentHubCookie) : base.agentHubCookie,
    agentHubCfClientId: typeof patch.agentHubCfClientId === 'string' ? stripCredentialCrLf(patch.agentHubCfClientId) : base.agentHubCfClientId,
    agentHubCfClientSecret: typeof patch.agentHubCfClientSecret === 'string' ? stripCredentialCrLf(patch.agentHubCfClientSecret) : base.agentHubCfClientSecret,
    sidebarPages: pages,
    smartPcActiveMute: typeof patch.smartPcActiveMute === 'boolean' ? patch.smartPcActiveMute : base.smartPcActiveMute,
    fcmEnabled: typeof patch.fcmEnabled === 'boolean' ? patch.fcmEnabled : base.fcmEnabled,
    notificationsEnabled: typeof patch.notificationsEnabled === 'boolean' ? patch.notificationsEnabled : base.notificationsEnabled,
  };
}

export function buildDefaultProductSettings(magpieUrl?: string): {
  defaultSettings: ProductSettings;
  defaultUpstreamBaseUrl: string;
  defaultAgentHubBaseUrl: string;
} {
  const defaultUpstreamBaseUrl = stripCredentialCrLf(
    magpieUrl || process.env.MAGPIE_BASE_URL || process.env.OSMAT_MAGPIE_URL || '',
  );
  const defaultAgentHubBaseUrl = stripCredentialCrLf(
    process.env.OSMAT_AGENTHUB_URL || process.env.AGENTHUB_URL || '',
  );
  return {
    defaultUpstreamBaseUrl,
    defaultAgentHubBaseUrl,
    defaultSettings: {
      startInstruction: '',
      defaultModelId: '',
      defaultHarnessMode: 'pi-sovereign',
      defaultExecutionPlane: 'hybrid-auto',
      upstreamBaseUrl: defaultUpstreamBaseUrl,
      upstreamApiKey: extractValidProfileOrigin(defaultUpstreamBaseUrl) ? stripCredentialCrLf(process.env.MAGPIE_API_KEY ?? '') : '',
      agentHubBaseUrl: defaultAgentHubBaseUrl,
      agentHubToken: stripCredentialCrLf(process.env.OSMAT_AGENTHUB_TOKEN || process.env.AGENTHUB_TOKEN || ''),
      agentHubCookie: '',
      agentHubCfClientId: stripCredentialCrLf(process.env.AGENTHUB_CF_CLIENT_ID || ''),
      agentHubCfClientSecret: stripCredentialCrLf(process.env.AGENTHUB_CF_CLIENT_SECRET || ''),
      sidebarPages: [...DEFAULT_SIDEBAR_PAGES],
      smartPcActiveMute: true,
      fcmEnabled: true,
      notificationsEnabled: true,
    },
  };
}

export function computeAgentHubAuthFingerprint(agentHubToken: string, agentHubCookie: string): string {
  const token = stripCredentialCrLf(agentHubToken);
  const cookie = stripCredentialCrLf(agentHubCookie);
  if (!token && !cookie) return '';
  return createHash('sha256').update(`${token}\0${cookie}`).digest('hex').slice(0, 16);
}

export function toPublicProductSettings(settings: ProductSettings): PublicProductSettings {
  const { upstreamApiKey, modelProfiles, activeModelProfileId, agentHubToken, agentHubCookie, agentHubCfClientSecret, ...rest } = settings;
  const unified = resolveUnifiedEndpointAndProfiles(modelProfiles, activeModelProfileId, {
    upstreamBaseUrl: settings.upstreamBaseUrl, upstreamApiKey, defaultModelId: settings.defaultModelId,
  });
  return {
    ...rest,
    upstreamBaseUrl: unified.upstreamBaseUrl,
    defaultModelId: unified.defaultModelId,
    sidebarPages: [...rest.sidebarPages],
    upstreamApiKey: '',
    hasUpstreamApiKey: unified.upstreamApiKey.trim().length > 0,
    upstreamApiKeyMasked: maskSecretKey(unified.upstreamApiKey),
    modelProfiles: toPublicModelProfiles(unified.modelProfiles, maskSecretKey),
    activeModelProfileId: unified.activeModelProfileId,
    agentHubToken: '',
    agentHubCookie: '',
    agentHubCfClientSecret: '',
    hasAgentHubAuth: agentHubToken.trim().length > 0 || agentHubCookie.trim().length > 0,
    agentHubTokenMasked: maskSecretKey(agentHubToken || agentHubCookie),
    agentHubAuthFingerprint: computeAgentHubAuthFingerprint(agentHubToken, agentHubCookie),
    hasAgentHubCfSecret: agentHubCfClientSecret.trim().length > 0,
  };
}

export function applyOriginSafeSettingsPatch(
  current: ProductSettings,
  patch: Partial<ProductSettings> & { modelProfilePatches?: ModelProviderProfilePatch[] },
  defaults: { defaultUpstreamBaseUrl: string; defaultAgentHubBaseUrl: string },
): ProductSettings {
  const { modelProfilePatches, ...restPatch } = patch;
  const sanitizedPatch: Partial<ProductSettings> = { ...restPatch };
  const currentProfiles = normalizeStoredProfiles(current.modelProfiles, current.activeModelProfileId, {
    upstreamBaseUrl: current.upstreamBaseUrl,
    upstreamApiKey: current.upstreamApiKey,
    defaultModelId: current.defaultModelId,
  });

  const hasProfileUpdate = Array.isArray(modelProfilePatches) || typeof patch.activeModelProfileId === 'string';
  if (hasProfileUpdate) {
    const mergedProfiles = Array.isArray(modelProfilePatches)
      ? mergeModelProfilesPatch({
          existingProfiles: currentProfiles.modelProfiles,
          incomingProfiles: modelProfilePatches,
          maskSecret: maskSecretKey,
          extractOrigin: extractNormalizedOrigin,
        })
      : currentProfiles.modelProfiles;
    const requestedActiveId =
      typeof patch.activeModelProfileId === 'string'
        ? patch.activeModelProfileId.trim()
        : currentProfiles.activeModelProfileId;
    const activeProfile =
      mergedProfiles.find((p) => p.id === requestedActiveId) ?? mergedProfiles[0] ?? null;
    sanitizedPatch.modelProfiles = mergedProfiles;
    sanitizedPatch.activeModelProfileId = activeProfile?.id ?? '';
    if (activeProfile) {
      sanitizedPatch.upstreamBaseUrl = activeProfile.baseUrl;
      sanitizedPatch.upstreamApiKey = activeProfile.apiKey;
      sanitizedPatch.defaultModelId = activeProfile.defaultModelId;
    } else {
      sanitizedPatch.upstreamBaseUrl = '';
      sanitizedPatch.upstreamApiKey = '';
      sanitizedPatch.defaultModelId = '';
    }
  } else if (typeof patch.upstreamBaseUrl === 'string') {
    const prevOrigin = extractValidProfileOrigin(current.upstreamBaseUrl || defaults.defaultUpstreamBaseUrl);
    const nextOrigin = extractValidProfileOrigin(stripCredentialCrLf(patch.upstreamBaseUrl));
    const hasExplicitKey = typeof patch.upstreamApiKey === 'string' && stripCredentialCrLf(patch.upstreamApiKey).length > 0;
    if (!nextOrigin || (prevOrigin !== nextOrigin && !hasExplicitKey)) {
      sanitizedPatch.upstreamApiKey = '';
    }
  }

  if (!hasProfileUpdate && (typeof patch.upstreamBaseUrl === 'string' || typeof patch.upstreamApiKey === 'string' || typeof patch.defaultModelId === 'string')) {
    const synced = syncLegacySingleEndpointIntoProfiles(
      currentProfiles.modelProfiles,
      currentProfiles.activeModelProfileId,
      {
        upstreamBaseUrl: typeof sanitizedPatch.upstreamBaseUrl === 'string' ? stripCredentialCrLf(sanitizedPatch.upstreamBaseUrl) : current.upstreamBaseUrl,
        upstreamApiKey: typeof sanitizedPatch.upstreamApiKey === 'string' ? stripCredentialCrLf(sanitizedPatch.upstreamApiKey) : current.upstreamApiKey,
        defaultModelId: typeof sanitizedPatch.defaultModelId === 'string' ? stripCredentialCrLf(sanitizedPatch.defaultModelId) : current.defaultModelId,
      },
    );
    sanitizedPatch.modelProfiles = synced.modelProfiles;
    sanitizedPatch.activeModelProfileId = synced.activeModelProfileId;
    sanitizedPatch.upstreamBaseUrl = synced.upstreamBaseUrl;
    sanitizedPatch.upstreamApiKey = synced.upstreamApiKey;
    sanitizedPatch.defaultModelId = synced.defaultModelId;
  }

  if (typeof patch.agentHubBaseUrl === 'string') {
    const prevHubOrigin = extractNormalizedOrigin(current.agentHubBaseUrl || defaults.defaultAgentHubBaseUrl);
    const nextHubUrl = stripCredentialCrLf(patch.agentHubBaseUrl);
    const nextHubOrigin = extractNormalizedOrigin(nextHubUrl || defaults.defaultAgentHubBaseUrl);
    if (prevHubOrigin !== nextHubOrigin) {
      if (!(typeof patch.agentHubToken === 'string' && stripCredentialCrLf(patch.agentHubToken).length > 0)) {
        sanitizedPatch.agentHubToken = '';
      }
      if (!(typeof patch.agentHubCookie === 'string' && stripCredentialCrLf(patch.agentHubCookie).length > 0)) {
        sanitizedPatch.agentHubCookie = '';
      }
      if (!(typeof patch.agentHubCfClientSecret === 'string' && stripCredentialCrLf(patch.agentHubCfClientSecret).length > 0)) {
        sanitizedPatch.agentHubCfClientSecret = '';
      }
    }
  }

  const nextToken = typeof sanitizedPatch.agentHubToken === 'string' ? stripCredentialCrLf(sanitizedPatch.agentHubToken) : '';
  const nextCookie = typeof sanitizedPatch.agentHubCookie === 'string' ? stripCredentialCrLf(sanitizedPatch.agentHubCookie) : '';
  if (nextToken) sanitizedPatch.agentHubCookie = '';
  else if (nextCookie) sanitizedPatch.agentHubToken = '';

  return normalizeProductSettings(current, sanitizedPatch);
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
  return {
    sessionId,
    title: input.title?.trim() || '新建对话',
    pinned: Boolean(input.pinned),
    archived: Boolean(input.archived),
    workspaceLabel: derivedLabel,
    ...(cleanWsPath ? { workspacePath: resolve(cleanWsPath) } : {}),
    agentId: input.agentId?.trim() || 'osmat',
    strengthProfile: input.strengthProfile && VALID_STRENGTH_PROFILES.has(input.strengthProfile) ? input.strengthProfile : 'auto',
    effort: isReasoningEffort(input.effort) ? input.effort : '',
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
      hot.workspaceLabel = meta.workspaceLabel;
      if (meta.workspacePath) hot.workspacePath = meta.workspacePath;
      else delete hot.workspacePath;
      hot.agentId = meta.agentId; hot.strengthProfile = meta.strengthProfile; hot.effort = meta.effort;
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
  if (session.todos.length > 0) {
    lines.push('## Checklist', '');
    for (const item of session.todos) {
      lines.push(`- [${item.status === 'completed' ? 'x' : item.status === 'in_progress' ? '-' : ' '}] ${item.title}`);
    }
    lines.push('');
  }
  lines.push('## Transcript', '');
  for (const entry of session.entries) {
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
