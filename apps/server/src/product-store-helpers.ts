/**
 * Osmat v2.5.0 Pure ProductStore Helpers, Types, Cloning, Settings Normalization & Markdown Export.
 * Extracted from `product-store.ts` to keep every source module clean and below 800 lines.
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { isReasoningEffort } from '@osmat/protocol';
import type {
  BranchSiblingInfo, DeclarativeMemoryState, ExecutionPlane, FileCheckpointRecord, HarnessMode, ModelStrengthProfile,
  PersistentChatSession, RunStreamSseEvent, SessionTreeEntry, SkillDocument, ToolApprovalDecision, WireUserMessage,
} from '@osmat/protocol';
import { getBuiltinSkills } from '@osmat/harness';
import type { SessionSummaryRow } from './product-sqlite.js';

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
  agentHubBaseUrl: string;
  agentHubToken: string;
  agentHubCookie: string;
  agentHubCfClientId: string;
  agentHubCfClientSecret: string;
  sidebarPages: string[];
}

export interface PublicProductSettings extends Omit<ProductSettings, 'upstreamApiKey' | 'agentHubToken' | 'agentHubCookie' | 'agentHubCfClientSecret'> {
  upstreamApiKey: '';
  hasUpstreamApiKey: boolean;
  upstreamApiKeyMasked: string;
  agentHubToken: '';
  agentHubCookie: '';
  agentHubCfClientSecret: '';
  hasAgentHubAuth: boolean;
  agentHubTokenMasked: string;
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

export function mergeSeedSkills(persisted: SkillDocument[] | null): SkillDocument[] {
  const builtins = getBuiltinSkills();
  if (!persisted || !Array.isArray(persisted) || persisted.length === 0) return builtins;
  const byId = new Map(builtins.map((b) => [b.id, b]));
  for (const item of persisted) {
    if (!item || typeof item.id !== 'string') continue;
    const existingBuiltin = byId.get(item.id);
    if (existingBuiltin?.builtin) {
      byId.set(item.id, {
        ...existingBuiltin,
        enabled: typeof item.enabled === 'boolean' ? item.enabled : existingBuiltin.enabled,
        autoLoad: typeof item.autoLoad === 'boolean' ? item.autoLoad : existingBuiltin.autoLoad,
      });
    } else if (!item.builtin) {
      byId.set(item.id, item);
    }
  }
  return Array.from(byId.values());
}

export function stripCheckpointBlobs(cp: FileCheckpointRecord): FileCheckpointRecord {
  if (!cp.beforeContent && !cp.afterContent) return { ...cp };
  return { ...cp, beforeContent: '', afterContent: '' };
}

export function estimateTextTokens(text: string | undefined): number {
  if (!text) return 0;
  let cjk = 0;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
  }
  const nonCjk = len - cjk;
  return Math.ceil(cjk * 0.72 + nonCjk / 3.8);
}

export function summarizeCheckpointForBootstrap(cp: FileCheckpointRecord): FileCheckpointRecord {
  return { ...cp, beforeContent: '', afterContent: '', diffPatch: '' };
}

export function summarizeSkillForBootstrap(skill: SkillDocument): SkillDocument {
  return {
    ...skill,
    content: '',
    contentTokenEstimate: estimateTextTokens(skill.content),
  };
}

export function summarizeMemoryForBootstrap(memory: DeclarativeMemoryState): DeclarativeMemoryState {
  return {
    ...memory,
    memoryEntries: [],
    userEntries: [],
  };
}

export function buildActiveSiblingBranchesRecord(
  allEntries: readonly SessionTreeEntry[],
  activeEntries: readonly SessionTreeEntry[],
): Record<string, BranchSiblingInfo> {
  const result: Record<string, BranchSiblingInfo> = {};
  if (allEntries.length < 2 || (!allEntries.some((entry) => entry.parentId) && allEntries.some((entry) => entry.kind !== 'user'))) {
    return result;
  }
  const activeIds = new Set(activeEntries.map((entry) => entry.id));
  if (activeIds.size === 0) return result;
  const lastChild = new Map<string, string>();
  const groups = new Map<string, string[]>();
  for (const entry of allEntries) {
    if (entry.parentId) lastChild.set(entry.parentId, entry.id);
    if (entry.kind !== 'user' && entry.kind !== 'assistant') continue;
    const key = `${entry.kind}:${entry.parentId ?? ''}`;
    const group = groups.get(key);
    if (group) group.push(entry.id);
    else groups.set(key, [entry.id]);
  }
  const leaves = new Map<string, string>();
  const resolveDeepestLeafId = (startId: string): string => {
    let current = startId;
    const seen = new Set<string>();
    while (!leaves.has(current) && lastChild.has(current)) {
      seen.add(current);
      const next = lastChild.get(current)!;
      if (seen.has(next)) return current;
      current = next;
    }
    const leaf = leaves.get(current) ?? current;
    for (const ancestor of seen) leaves.set(ancestor, leaf);
    return leaf;
  };
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const siblings = group.map((entryId) => ({ entryId, leafId: resolveDeepestLeafId(entryId) }));
    siblings.forEach(({ entryId }, position) => {
      if (!activeIds.has(entryId)) return;
      result[entryId] = {
        index: position,
        total: siblings.length,
        siblings,
        prevLeafId: siblings[position - 1]?.leafId ?? null,
        nextLeafId: siblings[position + 1]?.leafId ?? null,
      };
    });
  }
  return result;
}

export function normalizeProductSettings(base: ProductSettings, patch: Partial<ProductSettings>): ProductSettings {
  const mode = patch.defaultHarnessMode && VALID_MODES.has(patch.defaultHarnessMode) ? patch.defaultHarnessMode : base.defaultHarnessMode;
  const plane = patch.defaultExecutionPlane && VALID_PLANES.has(patch.defaultExecutionPlane) ? patch.defaultExecutionPlane : base.defaultExecutionPlane;
  const pages = Array.isArray(patch.sidebarPages) && patch.sidebarPages.length > 0
    ? patch.sidebarPages.map((p) => String(p).trim()).filter(Boolean)
    : [...base.sidebarPages];
  return {
    startInstruction: typeof patch.startInstruction === 'string' ? toPureLf(patch.startInstruction) : base.startInstruction,
    defaultModelId: typeof patch.defaultModelId === 'string' ? stripCredentialCrLf(patch.defaultModelId) : base.defaultModelId,
    defaultHarnessMode: mode,
    defaultExecutionPlane: plane,
    upstreamBaseUrl: typeof patch.upstreamBaseUrl === 'string' ? stripCredentialCrLf(patch.upstreamBaseUrl) : base.upstreamBaseUrl,
    upstreamApiKey: typeof patch.upstreamApiKey === 'string' ? stripCredentialCrLf(patch.upstreamApiKey) : base.upstreamApiKey,
    agentHubBaseUrl: typeof patch.agentHubBaseUrl === 'string' ? stripCredentialCrLf(patch.agentHubBaseUrl) : base.agentHubBaseUrl,
    agentHubToken: typeof patch.agentHubToken === 'string' ? stripCredentialCrLf(patch.agentHubToken) : base.agentHubToken,
    agentHubCookie: typeof patch.agentHubCookie === 'string' ? stripCredentialCrLf(patch.agentHubCookie) : base.agentHubCookie,
    agentHubCfClientId: typeof patch.agentHubCfClientId === 'string' ? stripCredentialCrLf(patch.agentHubCfClientId) : base.agentHubCfClientId,
    agentHubCfClientSecret: typeof patch.agentHubCfClientSecret === 'string' ? stripCredentialCrLf(patch.agentHubCfClientSecret) : base.agentHubCfClientSecret,
    sidebarPages: pages,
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
      upstreamApiKey: stripCredentialCrLf(process.env.MAGPIE_API_KEY ?? ''),
      agentHubBaseUrl: defaultAgentHubBaseUrl,
      agentHubToken: stripCredentialCrLf(process.env.OSMAT_AGENTHUB_TOKEN || process.env.AGENTHUB_TOKEN || ''),
      agentHubCookie: '',
      agentHubCfClientId: stripCredentialCrLf(process.env.AGENTHUB_CF_CLIENT_ID || ''),
      agentHubCfClientSecret: stripCredentialCrLf(process.env.AGENTHUB_CF_CLIENT_SECRET || ''),
      sidebarPages: [...DEFAULT_SIDEBAR_PAGES],
    },
  };
}

export function toPublicProductSettings(settings: ProductSettings): PublicProductSettings {
  const { upstreamApiKey, agentHubToken, agentHubCookie, agentHubCfClientSecret, ...rest } = settings;
  return {
    ...rest,
    sidebarPages: [...rest.sidebarPages],
    upstreamApiKey: '',
    hasUpstreamApiKey: upstreamApiKey.trim().length > 0,
    upstreamApiKeyMasked: maskSecretKey(upstreamApiKey),
    agentHubToken: '',
    agentHubCookie: '',
    agentHubCfClientSecret: '',
    hasAgentHubAuth: agentHubToken.trim().length > 0 || agentHubCookie.trim().length > 0,
    agentHubTokenMasked: maskSecretKey(agentHubToken || agentHubCookie),
    hasAgentHubCfSecret: agentHubCfClientSecret.trim().length > 0,
  };
}

export function applyOriginSafeSettingsPatch(
  current: ProductSettings,
  patch: Partial<ProductSettings>,
  defaults: { defaultUpstreamBaseUrl: string; defaultAgentHubBaseUrl: string },
): ProductSettings {
  const sanitizedPatch: Partial<ProductSettings> = { ...patch };

  if (typeof patch.upstreamBaseUrl === 'string') {
    const prevOrigin = extractNormalizedOrigin(current.upstreamBaseUrl || defaults.defaultUpstreamBaseUrl);
    const nextUrl = stripCredentialCrLf(patch.upstreamBaseUrl);
    const nextOrigin = extractNormalizedOrigin(nextUrl || defaults.defaultUpstreamBaseUrl);
    const hasExplicitKey = typeof patch.upstreamApiKey === 'string' && stripCredentialCrLf(patch.upstreamApiKey).length > 0;
    if (prevOrigin !== nextOrigin && !hasExplicitKey) {
      sanitizedPatch.upstreamApiKey = '';
    }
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
    entries: (input.entries ?? []).map(cloneEntry),
    todos: (input.todos ?? []).map((t) => ({ ...t })),
    ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
    ...(input.branchedFromEntryId ? { branchedFromEntryId: input.branchedFromEntryId } : {}),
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

export interface SessionExtRecord {
  activeLeafId?: string | null;
  allowedTools?: string[];
}

export function hydrateSessionExtFromRecord(
  extRecord: Record<string, SessionExtRecord> | null,
  extMap: Map<string, SessionExtRecord>,
  metas: readonly SessionSummaryRow[],
): void {
  if (extRecord) {
    for (const [sid, ext] of Object.entries(extRecord)) {
      if (ext && typeof ext === 'object') extMap.set(sid, ext);
    }
  }
  for (const meta of metas) {
    const ext = extMap.get(meta.sessionId);
    if (ext && ext.activeLeafId !== undefined) meta.activeLeafId = ext.activeLeafId;
    if (Array.isArray(ext?.allowedTools) && ext.allowedTools.length > 0) meta.allowedTools = [...ext.allowedTools];
  }
}

export function syncSessionExtMapEntry(
  extMap: Map<string, SessionExtRecord>,
  sessionId: string,
  meta: SessionSummaryRow,
): Record<string, SessionExtRecord> {
  const next: SessionExtRecord = {};
  if (meta.activeLeafId !== undefined) next.activeLeafId = meta.activeLeafId;
  if (meta.allowedTools && meta.allowedTools.length > 0) next.allowedTools = [...meta.allowedTools];
  if (next.activeLeafId !== undefined || next.allowedTools) extMap.set(sessionId, next);
  else extMap.delete(sessionId);
  return Object.fromEntries(extMap.entries());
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
