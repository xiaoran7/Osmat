/**
 * Osmat v2.0.0 Real-Time SSE Run Streamer & Standalone Browser Fallback (`productSseClient.ts`).
 * Author: Tanner
 */
import { classifyModel } from '@osmat/plugins/model-catalog';
import { registerPlatformTenantCacheResetHook } from '../lib/platformCacheReset';
import { readStoredUiPrefs } from './uiPreferences';
import {
  DEFAULT_AUTO_APPROVE_SETTINGS, composeEffectiveSystemInstruction, hasTodoWriteEntries, isHarnessMode,
  normalizeAssistantPersonas, normalizeAutoApproveSettings, normalizePromptSnippets,
  normalizeSessionGroups, parseContextPolicy, resolveBranchTodos, truncateSessionTreeEntries,
} from '@osmat/protocol';
import type { DeclarativeMemoryStore, SessionPromptCache, SkillsRegistry } from '@osmat/harness';
import type {
  CompactionPayload, CompiledSystemPrompt, ContextEditPayload, DagNodeState, DeclarativeMemoryState, ExecutionPlane, FileCheckpointRecord,
  HarnessMode, MemoryMutationResult, MemoryTargetFile, ModelDescriptor, ModelGenerationParams, ModelStrengthProfile,
  PermissionPolicy, PersistentChatSession, ProductHostCapabilities, RunStreamSseEvent, SessionTreeEntry,
  SkillCategory, SkillDocument, TodoChecklistItem, TodoChecklistStatus, WebSearchMode, WireDocumentAttachment, WireImageAttachment, WireTokenUsage,
} from '@osmat/protocol';
import type { ConnectionRuntimeMode, MainPageId, ProductEffortLevel, ProductSettingsState } from '../types/product';
import { getSessionActiveBranchEntries } from './productSessionTree';
import { resolveStandaloneHarnessMode } from './androidToolCatalog';
import { resolveUnifiedWebEndpointAndProfiles, sanitizeProfilesForStorage } from './modelProviderProfiles';
import { DEFAULT_PUBLIC_WEB_SEARCH_SETTINGS, normalizePublicWebSearchSettings, sanitizeWebSearchForStorage } from './webSearchSettings';
import {
  buildAttachEventsHeaders, fetchWithHeaderTimeout, fetchWithLoopbackTokenRetry, runAttachActiveRunLoop,
  type OnReplayGapCallback, type ReplayGapInfo,
} from './productSseReplayRecovery';
import { normalizeSseChunk, parseSseBlock } from './productSseFraming';
import { normalizeWireTokenUsage } from './productSseUsage';
import {
  LS_PRODUCT_KEYS, type AndroidSessionOverlay,
  getAndroidLoopbackToken, getDesktopHubToken, isAndroidLoopbackHostRuntime,
  isAndroidLoopbackRequestUrl, isDefaultSessionTitle, isDesktopLocalHubRequestUrl, mapAndroidRecordToSession,
  normalizeSessionsList, patchAndroidSessionOverlay, readLocalJson, removeAndroidSessionOverlay,
  resetAndroidLoopbackTokenCacheForTest, setDesktopHubToken, sliceEntriesByTruncateOpts,
  syncAndroidSessionOverlay, truncateAndroidSessionOverlay, withAndroidLoopbackAuth, writeLocalJson,
} from './productAndroidBridge';

export {
  LS_PRODUCT_KEYS, type AndroidSessionOverlay,
  getAndroidLoopbackToken, getDesktopHubToken, isAndroidLoopbackHostRuntime,
  isAndroidLoopbackRequestUrl, isDesktopLocalHubRequestUrl, mapAndroidRecordToSession,
  patchAndroidSessionOverlay, readLocalJson, removeAndroidSessionOverlay,
  resetAndroidLoopbackTokenCacheForTest, setDesktopHubToken, sliceEntriesByTruncateOpts,
  syncAndroidSessionOverlay, truncateAndroidSessionOverlay, withAndroidLoopbackAuth, writeLocalJson,
};

export const EMPTY_DECLARATIVE_MEMORY: DeclarativeMemoryState = {
  memoryEntries: [], userEntries: [], memoryChars: 0, memoryLimit: 2200,
  userChars: 0, userLimit: 1375, updatedAt: '',
};

let harnessPromise: Promise<typeof import('@osmat/harness')> | null = null;
function loadHarness() {
  return harnessPromise ??= import('@osmat/harness').catch((err) => {
    harnessPromise = null;
    throw err;
  });
}

const VALID_PAGES = new Set<MainPageId>(['chat', 'terminal', 'prompts', 'devices']);
const VALID_PLANES = new Set<ExecutionPlane>(['phone-direct-api', 'cloud-hub', 'workstation-remote', 'hybrid-auto']);

export const DEFAULT_PRODUCT_SETTINGS: ProductSettingsState = {
  startInstruction: '', defaultModelId: '', defaultHarnessMode: 'pi-sovereign',
  defaultExecutionPlane: 'hybrid-auto', upstreamBaseUrl: '', upstreamApiKey: '',
  hasUpstreamApiKey: false, upstreamApiKeyMasked: '', modelProfiles: [], activeModelProfileId: '',
  sidebarPages: ['chat', 'terminal', 'prompts', 'devices'],
  smartPcActiveMute: true, fcmEnabled: true, notificationsEnabled: true,
  autoApprove: { ...DEFAULT_AUTO_APPROVE_SETTINGS }, promptSnippets: [], sessionGroups: [], assistantPersonas: [],
  webSearch: { ...DEFAULT_PUBLIC_WEB_SEARCH_SETTINGS },
};

export type NormalizedRunStreamEvent = (
  | RunStreamSseEvent
  | { type: 'mention_warning'; sessionId: string; notices: string[] }
) & { runId?: string; finalText?: string };

export interface StreamProductRunParams {
  connectionMode: ConnectionRuntimeMode; streamUrl: string; runId: string; sessionId: string;
  prompt: string; images?: WireImageAttachment[]; documents?: WireDocumentAttachment[]; modelId: string; persistModel?: boolean; agentId?: string; workspacePath?: string;
  assistantId?: string; assistantInstruction?: string;
  strengthProfile?: ModelStrengthProfile; harnessMode: HarnessMode; permissionPolicy?: PermissionPolicy; webSearchMode?: WebSearchMode;
  truncateBeforeEntryId?: string; branchParentId?: string | null; executionPlane: ExecutionPlane;
  effort: ProductEffortLevel; generationParams?: ModelGenerationParams; settings: ProductSettingsState; hostCapabilities: ProductHostCapabilities;
  models: ModelDescriptor[]; signal: AbortSignal; onEvent: (event: NormalizedRunStreamEvent) => void;
  onReplayGap?: OnReplayGapCallback; idleTimeoutMs?: number;
}
export type { OnReplayGapCallback, ReplayGapInfo };

let localPromptCache: SessionPromptCache | null = null;
let localMemoryStore: DeclarativeMemoryStore | null = null;
let localSkillsRegistry: SkillsRegistry | null = null;

export function clearStandaloneMemoryStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(LS_PRODUCT_KEYS.memory);
  } catch { /* ignore storage restrictions */ }
}

export function resetStandaloneMemoryStore(): void {
  localMemoryStore = null;
  clearStandaloneMemoryStorage();
}

export async function getStandaloneMemoryStore(seed?: { memoryRaw?: string; userRaw?: string }): Promise<DeclarativeMemoryStore> {
  const { DeclarativeMemoryStore: StoreCtor } = await loadHarness();
  if (seed) { localMemoryStore = new StoreCtor(seed); return localMemoryStore; }
  if (!localMemoryStore) localMemoryStore = new StoreCtor(readLocalJson(LS_PRODUCT_KEYS.memory, {}));
  return localMemoryStore;
}

export function finishStandaloneMemoryWrite(expected: DeclarativeMemoryStore, saved?: DeclarativeMemoryStore) {
  if (saved && localMemoryStore === expected) {
    localMemoryStore = saved;
    clearStandaloneMemoryStorage();
  }
  return localMemoryStore;
}

export async function mutateStandaloneMemory(
  params: {
    action: 'add' | 'patch' | 'remove'; target: MemoryTargetFile; content?: string; oldText?: string;
  },
  mode: ConnectionRuntimeMode = 'browser-local',
): Promise<{ result: MemoryMutationResult; memoryMd: string; userMd: string }> {
  const store = await getStandaloneMemoryStore();
  const result = store.mutate(params);
  const memoryMd = store.serialize('MEMORY.md');
  const userMd = store.serialize('USER.md');
  if (result.ok) {
    if (mode === 'browser-local') writeLocalJson(LS_PRODUCT_KEYS.memory, { memoryRaw: memoryMd, userRaw: userMd });
    else clearStandaloneMemoryStorage();
  }
  return { result, memoryMd, userMd };
}

export async function getStandaloneSkillsRegistry(): Promise<SkillsRegistry> {
  if (!localSkillsRegistry) {
    const { SkillsRegistry: RegistryCtor, getBuiltinSkills } = await loadHarness();
    const saved = readLocalJson<SkillDocument[] | null>(LS_PRODUCT_KEYS.skills, null);
    const byId = new Map(getBuiltinSkills().map((b) => [b.id, b]));
    if (Array.isArray(saved)) {
      for (const s of saved) {
        if (!s?.id) continue;
        const base = byId.get(s.id);
        if (base?.builtin) byId.set(s.id, { ...base, enabled: Boolean(s.enabled), autoLoad: Boolean(s.autoLoad) });
        else if (!s.builtin) byId.set(s.id, s);
      }
    }
    localSkillsRegistry = new RegistryCtor(Array.from(byId.values()));
  }
  return localSkillsRegistry;
}

export async function mutateStandaloneSkills(
  op:
    | { kind: 'toggle'; id: string; enabled: boolean }
    | { kind: 'create'; input: { name: string; category: SkillCategory; summary: string; content: string; autoLoad?: boolean } }
    | { kind: 'patch'; id: string; patch: Partial<SkillDocument> }
    | { kind: 'delete'; id: string },
): Promise<{ ok: boolean; skills: SkillDocument[]; error?: string }> {
  const reg = await getStandaloneSkillsRegistry();
  const res = op.kind === 'toggle' ? reg.toggle(op.id, op.enabled)
    : op.kind === 'create' ? reg.create(op.input)
    : op.kind === 'patch' ? reg.patch(op.id, op.patch)
    : reg.delete(op.id);
  const skills = reg.list();
  if (res.ok) writeLocalJson(LS_PRODUCT_KEYS.skills, skills);
  return { ok: res.ok, skills, ...(res.error ? { error: res.error } : {}) };
}

export function sanitizeSettingsForStorage(settings: ProductSettingsState): ProductSettingsState {
  return {
    ...settings, upstreamApiKey: '', agentHubToken: '',
    modelProfiles: sanitizeProfilesForStorage(settings.modelProfiles),
    webSearch: sanitizeWebSearchForStorage(settings.webSearch),
  };
}

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function normalizeProductSettings(raw: Record<string, unknown> | Partial<ProductSettingsState> | null | undefined): ProductSettingsState {
  const src: Record<string, unknown> = isPlainRecord(raw) ? raw : {};
  const savedRaw = readLocalJson<Partial<ProductSettingsState>>(LS_PRODUCT_KEYS.settings, DEFAULT_PRODUCT_SETTINGS);
  const saved: Record<string, unknown> = isPlainRecord(savedRaw) ? savedRaw : {};
  const rawPages = Array.isArray(src.sidebarPages) ? src.sidebarPages : Array.isArray(saved.sidebarPages) ? saved.sidebarPages : [];
  const pages = rawPages.map((p) => String(p) as MainPageId).filter((p) => VALID_PAGES.has(p));
  const pickExactStr = (a: unknown, b: unknown, fb: string): string => (typeof a === 'string' ? a.trim() : typeof b === 'string' ? b.trim() : fb);
  const savedStr = (value: unknown, fb: string): string => (typeof value === 'string' ? value : fb);
  const upstreamApiKey = typeof src.upstreamApiKey === 'string' ? src.upstreamApiKey : '';
  const hasKeyFromSrc = typeof src.hasUpstreamApiKey === 'boolean' ? src.hasUpstreamApiKey
    : typeof src.hasApiKey === 'boolean' ? src.hasApiKey
    : upstreamApiKey.trim().length > 0 ? true : saved.hasUpstreamApiKey === true;
  const maskedFromSrc =
    typeof src.upstreamApiKeyMasked === 'string'
      ? src.upstreamApiKeyMasked
      : typeof src.apiKeyMasked === 'string'
        ? src.apiKeyMasked
        : hasKeyFromSrc
          ? savedStr(saved.upstreamApiKeyMasked, '')
          : '';
  const agentHubToken = typeof src.agentHubToken === 'string' ? src.agentHubToken : '';
  const hasAgentHubAuth =
    typeof src.hasAgentHubAuth === 'boolean'
      ? src.hasAgentHubAuth
      : agentHubToken.trim().length > 0
        ? true
        : saved.hasAgentHubAuth === true;
  const agentHubTokenMasked =
    typeof src.agentHubTokenMasked === 'string'
      ? src.agentHubTokenMasked
      : hasAgentHubAuth
        ? savedStr(saved.agentHubTokenMasked, '')
        : '';
  const agentHubAuthFingerprint =
    typeof src.agentHubAuthFingerprint === 'string'
      ? src.agentHubAuthFingerprint
      : typeof src.agentHubTokenMasked === 'string'
        ? ''
        : hasAgentHubAuth
          ? savedStr(saved.agentHubAuthFingerprint, '')
          : '';
  const upstreamBaseUrl = pickExactStr(src.upstreamBaseUrl, src.apiBaseUrl, savedStr(saved.upstreamBaseUrl, DEFAULT_PRODUCT_SETTINGS.upstreamBaseUrl));
  const defaultModelId = pickExactStr(src.defaultModelId, src.defaultModel, savedStr(saved.defaultModelId, DEFAULT_PRODUCT_SETTINGS.defaultModelId));
  const hasExplicitTopEndpoint =
    !Array.isArray(src.modelProfiles) && typeof src.activeModelProfileId !== 'string' &&
    (typeof src.upstreamBaseUrl === 'string' || typeof src.apiBaseUrl === 'string' || typeof src.upstreamApiKey === 'string' ||
      typeof src.apiKey === 'string' || typeof src.hasUpstreamApiKey === 'boolean' || typeof src.hasApiKey === 'boolean' ||
      typeof src.defaultModelId === 'string' || typeof src.defaultModel === 'string');
  const unified = resolveUnifiedWebEndpointAndProfiles({
    rawProfiles: src.modelProfiles, rawActiveId: src.activeModelProfileId,
    savedProfiles: hasExplicitTopEndpoint ? undefined : saved.modelProfiles,
    savedActiveId: hasExplicitTopEndpoint ? undefined : saved.activeModelProfileId,
    fallback: { upstreamBaseUrl, upstreamApiKey, hasUpstreamApiKey: hasKeyFromSrc, upstreamApiKeyMasked: maskedFromSrc, defaultModelId },
  });
  return {
    startInstruction: typeof src.startInstruction === 'string' ? src.startInstruction : savedStr(saved.startInstruction, DEFAULT_PRODUCT_SETTINGS.startInstruction),
    defaultModelId: unified.defaultModelId,
    defaultHarnessMode: isHarnessMode(src.defaultHarnessMode) ? src.defaultHarnessMode
      : isHarnessMode(saved.defaultHarnessMode) ? saved.defaultHarnessMode : DEFAULT_PRODUCT_SETTINGS.defaultHarnessMode,
    defaultExecutionPlane: typeof src.defaultExecutionPlane === 'string' && VALID_PLANES.has(src.defaultExecutionPlane as ExecutionPlane)
      ? (src.defaultExecutionPlane as ExecutionPlane)
      : typeof saved.defaultExecutionPlane === 'string' && VALID_PLANES.has(saved.defaultExecutionPlane as ExecutionPlane)
        ? (saved.defaultExecutionPlane as ExecutionPlane) : DEFAULT_PRODUCT_SETTINGS.defaultExecutionPlane,
    upstreamBaseUrl: unified.upstreamBaseUrl, upstreamApiKey: unified.upstreamApiKey,
    hasUpstreamApiKey: unified.hasUpstreamApiKey, upstreamApiKeyMasked: unified.upstreamApiKeyMasked,
    modelProfiles: unified.modelProfiles, activeModelProfileId: unified.activeModelProfileId,
    agentHubBaseUrl: pickExactStr(src.agentHubBaseUrl, undefined, savedStr(saved.agentHubBaseUrl, '')),
    agentHubToken, hasAgentHubAuth, agentHubTokenMasked, agentHubAuthFingerprint,
    sidebarPages: pages.length > 0 ? pages : [...DEFAULT_PRODUCT_SETTINGS.sidebarPages],
    smartPcActiveMute: typeof src.smartPcActiveMute === 'boolean' ? src.smartPcActiveMute : (typeof saved.smartPcActiveMute === 'boolean' ? saved.smartPcActiveMute : true),
    fcmEnabled: typeof src.fcmEnabled === 'boolean' ? src.fcmEnabled : (typeof saved.fcmEnabled === 'boolean' ? saved.fcmEnabled : true),
    notificationsEnabled: typeof src.notificationsEnabled === 'boolean' ? src.notificationsEnabled : (typeof saved.notificationsEnabled === 'boolean' ? saved.notificationsEnabled : true),
    autoApprove: normalizeAutoApproveSettings(src.autoApprove, normalizeAutoApproveSettings(saved.autoApprove)),
    sessionGroups: src.sessionGroups !== undefined
      ? normalizeSessionGroups(src.sessionGroups)
      : normalizeSessionGroups(saved.sessionGroups),
    promptSnippets: Array.isArray(src.promptSnippets)
      ? normalizePromptSnippets(src.promptSnippets)
      : normalizePromptSnippets(saved.promptSnippets),
    webSearch: normalizePublicWebSearchSettings(src.webSearch, normalizePublicWebSearchSettings(saved.webSearch)),
    assistantPersonas: Array.isArray(src.assistantPersonas)
      ? normalizeAssistantPersonas(src.assistantPersonas)
      : normalizeAssistantPersonas(saved.assistantPersonas),
  };
}

export function saveStandaloneSessionTurn(
  mode: ConnectionRuntimeMode, sessionId: string, incoming: SessionTreeEntry[], todos?: TodoChecklistItem[], autoTitle?: string,
): PersistentChatSession | null {
  const merge = (base: SessionTreeEntry[]) => {
    const next = [...base];
    for (const e of incoming) { const i = next.findIndex((x) => x.id === e.id); if (i >= 0) next[i] = e; else next.push(e); }
    return next;
  };
  const lastIncomingId = incoming.at(-1)?.id;
  if (mode === 'android-standalone') {
    const overlay = readLocalJson<Record<string, AndroidSessionOverlay>>(LS_PRODUCT_KEYS.androidOverlay, {});
    const cur = overlay[sessionId] ?? {};
    overlay[sessionId] = { ...cur, ...(autoTitle && isDefaultSessionTitle(cur.title) ? { title: autoTitle } : {}), entries: merge(Array.isArray(cur.entries) ? cur.entries : []), ...(todos ? { todos } : {}) };
    writeLocalJson(LS_PRODUCT_KEYS.androidOverlay, overlay, { activeSessionId: sessionId });
    return null;
  }
  const sessions = normalizeSessionsList(readLocalJson<PersistentChatSession[]>(LS_PRODUCT_KEYS.sessions, []));
  const now = new Date().toISOString();
  let idx = sessions.findIndex((s) => s.sessionId === sessionId);
  if (idx === -1) {
    const cfg = normalizeProductSettings(null);
    sessions.unshift({
      sessionId, title: autoTitle || '新建对话', pinned: false, archived: false, workspaceLabel: '',
      modelId: cfg.defaultModelId, harnessMode: cfg.defaultHarnessMode, executionPlane: cfg.defaultExecutionPlane,
      createdAt: now, updatedAt: now, entries: [], todos: [],
    });
    idx = 0;
  }
  const cur = sessions[idx]!;
  const updated: PersistentChatSession = {
    ...cur, title: isDefaultSessionTitle(cur.title) && autoTitle ? autoTitle : cur.title,
    ...(lastIncomingId ? { activeLeafId: lastIncomingId } : {}),
    entries: merge(cur.entries), todos: todos ?? cur.todos, updatedAt: now,
  };
  sessions[idx] = updated;
  writeLocalJson(LS_PRODUCT_KEYS.sessions, sessions, { activeSessionId: sessionId });
  return updated;
}

export async function compileStandalonePrompt(params: {
  sessionId?: string; modelId: string; strengthProfile?: ModelStrengthProfile; harnessMode: HarnessMode; permissionPolicy?: PermissionPolicy | null; executionPlane: ExecutionPlane;
  startInstruction: string; memory: DeclarativeMemoryState; skills: SkillDocument[];
  hostCapabilities: ProductHostCapabilities; models: ModelDescriptor[]; invalidate?: boolean;
}): Promise<CompiledSystemPrompt> {
  const [
    { SessionPromptCache: CacheCtor, analyzeTaskPrompt, routeTaskAndModel, compileThreeTierSystemPrompt, initializeLoopToolSurface },
    { DEFAULT_DIY_PROFILE },
  ] = await Promise.all([loadHarness(), import('@osmat/plugins/registry')]);
  if (!localPromptCache) localPromptCache = new CacheCtor();
  const effectiveModelId = params.modelId.trim() || params.models[0]?.id || 'default';
  const model = params.models.find((m) => m.id === effectiveModelId) ?? classifyModel({ id: effectiveModelId });
  const diy = { ...DEFAULT_DIY_PROFILE, defaultExecutionPlane: params.executionPlane };
  const surface = params.hostCapabilities.platform === 'android' ? 'android' : 'desktop';
  const effectiveMode = resolveStandaloneHarnessMode(params.harnessMode, params.strengthProfile);
  const permissionPolicy = params.permissionPolicy ?? undefined;
  const decision = routeTaskAndModel(model, analyzeTaskPrompt('Inspect workspace and execute task.', surface), diy, effectiveMode);
  const { activeTools } = initializeLoopToolSurface({
    decision, surface, adbConnected: false, subagentDepth: 0, readonlySubagent: false, permissionPolicy,
    options: { tieredTools: true },
  });
  const args = {
    model, decision, diy, strengthProfile: params.strengthProfile, permissionPolicy, capabilities: params.hostCapabilities, skills: params.skills,
    memory: params.memory, startInstruction: params.startInstruction,
    activeToolNames: activeTools.map((t) => t.name), toolSchemas: activeTools,
  };
  if (params.sessionId) {
    if (params.invalidate) localPromptCache.invalidate(params.sessionId);
    return localPromptCache.getOrCompile(params.sessionId, args).prompt;
  }
  return compileThreeTierSystemPrompt(args);
}

export function formatSessionMarkdown(session: PersistentChatSession): { markdown: string; filename: string } {
  const lines: string[] = [
    `# ${session.title}`, '', `- **Session ID**: \`${session.sessionId}\``, `- **Model**: \`${session.modelId}\``,
    `- **Harness Mode**: \`${session.harnessMode}\``, `- **Execution Plane**: \`${session.executionPlane}\``, `- **Updated At**: ${session.updatedAt}`, '',
  ];
  if (session.todos.length > 0) lines.push('## Checklist', '', ...session.todos.map((t) => `- [${t.status === 'completed' ? 'x' : t.status === 'in_progress' ? '-' : ' '}] ${t.title}`), '');
  lines.push('## Transcript', '');
  const branchEntries = getSessionActiveBranchEntries(session.entries, session.activeLeafId);
  for (const e of branchEntries) {
    if (e.kind === 'user') lines.push(`### User (${e.timestamp})`, '', e.content ?? '', '');
    else if (e.kind === 'assistant') {
      lines.push(`### Assistant — ${e.modelId ?? session.modelId} (${e.timestamp})`, '');
      if (e.thinking) lines.push('<details><summary>Thinking</summary>', '', e.thinking, '', '</details>', '');
      if (e.content) lines.push(e.content, '');
    } else if (e.kind === 'tool_call') lines.push(`#### Tool Call: \`${e.toolName ?? 'tool'}\``, '', '```json', JSON.stringify(e.toolInput ?? {}, null, 2), '```', '');
    else if (e.kind === 'tool_result') lines.push(`#### Tool Result: \`${e.toolName ?? 'tool'}\` [${e.toolStatus ?? 'completed'}]`, '', '```text', e.content ?? '', '```', '');
  }
  const slug = session.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'session';
  return { markdown: `${lines.join('\n').trimEnd()}\n`, filename: `osmat-${slug}-${session.sessionId.slice(-6)}.md` };
}

export function normalizeIncomingFrame(
  eventName: string, raw: Record<string, unknown>, fallbackSid: string, fallbackModel: string, emit: (ev: NormalizedRunStreamEvent) => void,
): void {
  const type = String(raw.type ?? eventName).trim();
  const sessionId = typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : fallbackSid;
  const runId = typeof raw.runId === 'string' && raw.runId ? raw.runId : undefined;
  const turn = typeof raw.turn === 'number' ? raw.turn : 1;

  if (type === 'run_start') {
    const userEntryId = typeof raw.userEntryId === 'string' && raw.userEntryId.trim() ? raw.userEntryId.trim() : undefined;
    emit({ type: 'run_start', runId, sessionId, ...(userEntryId ? { userEntryId } : {}), modelId: String(raw.modelId ?? fallbackModel), resolvedMode: (raw.resolvedMode as 'pi-sovereign' | 'omo-guarded' | 'omo-dag') ?? 'pi-sovereign', executionPlane: (raw.executionPlane as ExecutionPlane) ?? 'hybrid-auto', timestamp: String(raw.timestamp ?? new Date().toISOString()) });
  } else if (type === 'turn_start') {
    emit({ type: 'turn_start', runId, sessionId, turn });
  } else if (type === 'prompt_compiled' && raw.prompt) {
    emit({ type: 'prompt_compiled', runId, sessionId, prompt: raw.prompt as CompiledSystemPrompt, fromCache: Boolean(raw.fromCache) });
  } else if (type === 'thinking_delta' || type === 'text_delta') {
    emit({ type, runId, sessionId, turn, delta: String(raw.delta ?? '') });
  } else if (type === 'tool_start') {
    const entryId = typeof raw.entryId === 'string' && raw.entryId.trim() ? raw.entryId.trim() : undefined;
    emit({ type: 'tool_start', runId, sessionId, turn, ...(entryId ? { entryId } : {}), toolCallId: String(raw.toolCallId ?? `tc_${Date.now()}`), toolName: String(raw.toolName ?? raw.name ?? 'tool'), input: raw.input && typeof raw.input === 'object' ? (raw.input as Record<string, unknown>) : {} });
  } else if (type === 'tool_output_delta') {
    emit({
      type: 'tool_output_delta', runId, sessionId, turn,
      toolCallId: String(raw.toolCallId ?? ''),
      toolName: String(raw.toolName ?? raw.name ?? 'exec_shell'),
      stream: raw.stream === 'stderr' ? 'stderr' : 'stdout',
      delta: String(raw.delta ?? ''),
    });
  } else if (type === 'tool_end') {
    const toolCallId = String(raw.toolCallId ?? `tc_${Date.now()}`);
    const toolName = String(raw.toolName ?? raw.name ?? 'tool');
    const entryId = typeof raw.entryId === 'string' && raw.entryId.trim() ? raw.entryId.trim() : undefined;
    const tokenEstimate = typeof raw.tokenEstimate === 'number' && Number.isFinite(raw.tokenEstimate) && raw.tokenEstimate >= 0 ? raw.tokenEstimate : undefined;
    const out = String(raw.outputPreview ?? raw.output ?? '');
    const cashier = out.includes('CASHIER_HARD_FENCE_BLOCKED');
    const blocked = cashier || out.includes('USER_UNLOCK_REQUIRED') || out.includes('SHIZUKU_DISARMED');
    const status: 'completed' | 'blocked' | 'failed' =
      raw.status === 'completed' || raw.status === 'blocked' || raw.status === 'failed'
        ? raw.status : blocked ? 'blocked' : raw.ok === false || raw.isError === true ? 'failed' : 'completed';
    emit({ type: 'tool_end', runId, sessionId, turn, ...(entryId ? { entryId } : {}), ...(tokenEstimate !== undefined ? { tokenEstimate } : {}), toolCallId, toolName, status, isError: status !== 'completed', recoverable: typeof raw.recoverable === 'boolean' ? raw.recoverable : undefined, outputPreview: out.slice(0, 600), durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : 0 });
  } else if (type === 'todo_update' && Array.isArray(raw.todos)) {
    const todos: TodoChecklistItem[] = (raw.todos as Array<Record<string, unknown>>).map((item, i) => {
      const st = String(item.status ?? 'pending');
      const status: TodoChecklistStatus = st === 'completed' || st === 'in_progress' ? st : 'pending';
      return { id: String(item.id ?? `todo_${i + 1}`), title: String(item.title ?? item.content ?? ''), status };
    }).filter((t) => t.title.length > 0);
    emit({ type: 'todo_update', runId, sessionId, todos });
  } else if (type === 'checkpoint_created' && raw.checkpoint) {
    emit({ type: 'checkpoint_created', runId, sessionId, checkpoint: raw.checkpoint as FileCheckpointRecord });
  } else if (type === 'compaction_done') {
    emit({
      type: 'compaction_done', runId, sessionId,
      trigger: (raw.trigger as CompactionPayload['trigger']) ?? 'manual',
      tokensBefore: Number(raw.tokensBefore ?? 0),
      tokensAfter: Number(raw.tokensAfter ?? 0),
      summary: String(raw.summary ?? ''),
      ...(raw.compaction && typeof raw.compaction === 'object' ? { compaction: raw.compaction as CompactionPayload } : {}),
      ...(Array.isArray(raw.edits) ? { edits: raw.edits as ContextEditPayload[] } : {}),
    });
  } else if (type === 'approval_needed') {
    const riskRaw = raw.risk;
    const risk = riskRaw === 'medium' || riskRaw === 'high' || riskRaw === 'critical' ? riskRaw : undefined;
    emit({
      type: 'approval_needed', runId, sessionId, turn,
      ...(typeof raw.approvalId === 'string' && raw.approvalId ? { approvalId: raw.approvalId } : {}),
      toolCallId: String(raw.toolCallId ?? `appr_${Date.now()}`),
      toolName: String(raw.toolName ?? 'tool'),
      ...(raw.input && typeof raw.input === 'object' && !Array.isArray(raw.input) ? { input: raw.input as Record<string, unknown> } : {}),
      code: String(raw.code ?? 'APPROVAL_REQUIRED'),
      reason: String(raw.reason ?? 'High-risk operation requires confirmation.'),
      ...(risk ? { risk } : {}),
    });
  } else if (type === 'approval_resolved') {
    emit({
      type: 'approval_resolved', runId, sessionId, turn,
      ...(typeof raw.approvalId === 'string' && raw.approvalId ? { approvalId: raw.approvalId } : {}),
      toolCallId: String(raw.toolCallId ?? ''),
      toolName: String(raw.toolName ?? 'tool'),
      approved: Boolean(raw.approved),
    });
  } else if (type === 'steer_applied') {
    const steerIds = Array.isArray(raw.steerIds) ? raw.steerIds.filter((id): id is string => typeof id === 'string') : [];
    emit({ type: 'steer_applied', runId, sessionId, turn, steerIds, messages: Array.isArray(raw.messages) ? raw.messages.map(String) : [] });
  } else if (type === 'dag_update' && Array.isArray(raw.nodes)) {
    emit({ type: 'dag_update', runId, sessionId, nodes: raw.nodes as DagNodeState[] });
  } else if (type === 'run_done') {
    const rawUsage = (raw.usage ?? {}) as Partial<WireTokenUsage>;
    const rawLastTurn = raw.lastTurnUsage && typeof raw.lastTurnUsage === 'object'
      ? normalizeWireTokenUsage(raw.lastTurnUsage as Partial<WireTokenUsage>, false) : undefined;
    emit({
      type: 'run_done', runId, sessionId, turnsExecuted: Number(raw.turnsExecuted ?? raw.turns ?? 1),
      resolvedModel: String(raw.resolvedModel ?? raw.modelId ?? fallbackModel),
      usage: normalizeWireTokenUsage(rawUsage, true),
      ...(rawLastTurn ? { lastTurnUsage: rawLastTurn } : {}),
      finalText: typeof raw.text === 'string' ? raw.text : undefined,
    });
  } else if (type === 'run_error') {
    const usage = raw.usage && typeof raw.usage === 'object'
      ? normalizeWireTokenUsage(raw.usage as Partial<WireTokenUsage>, true) : undefined;
    const lastTurnUsage = raw.lastTurnUsage && typeof raw.lastTurnUsage === 'object'
      ? normalizeWireTokenUsage(raw.lastTurnUsage as Partial<WireTokenUsage>, false) : undefined;
    emit({
      type: 'run_error', runId, sessionId, turn, message: String(raw.message ?? raw.error ?? 'Run failed.'),
      ...(typeof raw.code === 'string' && raw.code.trim() ? { code: raw.code.trim() } : {}),
      ...(raw.aborted === true ? { aborted: true } : {}),
      ...(usage ? { usage } : {}),
      ...(lastTurnUsage ? { lastTurnUsage } : {}),
    });
  }
}

const RUN_SSE_IDLE_TIMEOUT_MS = 45_000;

async function consumeSseResponse(
  res: Response,
  fallbackSid: string,
  fallbackModel: string,
  emit: (ev: NormalizedRunStreamEvent) => void,
  idleTimeoutMs = RUN_SSE_IDLE_TIMEOUT_MS,
  onEventId?: (seq: number) => void,
): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let pendingCr = false;
  const processBlock = (block: string): void => {
    const frame = parseSseBlock(block);
    if (!frame) return;
    try {
      const parsed = JSON.parse(frame.data) as Record<string, unknown>;
      if (frame.seq > 0) onEventId?.(frame.seq);
      normalizeIncomingFrame(frame.eventName, parsed, fallbackSid, fallbackModel, emit);
    }
    catch { /* ignore malformed frame */ }
  };
  const readNext = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (idleTimeoutMs <= 0) return reader.read();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        void reader.cancel('SSE_IDLE_TIMEOUT').catch(() => {});
        reject(new Error('SSE_IDLE_TIMEOUT'));
      }, idleTimeoutMs);
      reader.read().then(
        (chunk) => { clearTimeout(timer); resolve(chunk); },
        (err) => { clearTimeout(timer); reject(err); },
      );
    });
  };
  while (true) {
    const { value, done } = await readNext();
    if (done) break;
    const normalized = normalizeSseChunk(decoder.decode(value, { stream: true }), pendingCr);
    pendingCr = normalized.pendingCr;
    buffer += normalized.text;
    let start = 0;
    let sep = buffer.indexOf('\n\n', start);
    while (sep !== -1) {
      processBlock(buffer.slice(start, sep));
      start = sep + 2;
      sep = buffer.indexOf('\n\n', start);
    }
    if (start > 0) buffer = start >= buffer.length ? '' : buffer.slice(start);
  }
  const tailDecoded = decoder.decode();
  if (tailDecoded) {
    buffer += normalizeSseChunk(tailDecoded, pendingCr).text;
  }
  if (buffer) {
    for (const tail of buffer.split('\n\n')) processBlock(tail);
  }
}

export async function streamProductRun(params: StreamProductRunParams): Promise<void> {
  if (params.connectionMode === 'browser-local') {
    const [memStore, skillReg] = await Promise.all([getStandaloneMemoryStore(), getStandaloneSkillsRegistry()]);
    const promptObj = await compileStandalonePrompt({
      sessionId: params.sessionId, modelId: params.modelId, strengthProfile: params.strengthProfile, harnessMode: params.harnessMode,
      permissionPolicy: params.permissionPolicy, executionPlane: params.executionPlane,
      startInstruction: composeEffectiveSystemInstruction({ assistantInstruction: params.assistantInstruction, startInstruction: params.settings.startInstruction }),
      memory: memStore.getState(), skills: skillReg.list(),
      hostCapabilities: params.hostCapabilities, models: params.models,
    });
    const effectiveMode = resolveStandaloneHarnessMode(params.harnessMode, params.strengthProfile);
    const resolvedMode = effectiveMode === 'auto' ? 'pi-sovereign' : effectiveMode;
    params.onEvent({ type: 'run_start', runId: params.runId, sessionId: params.sessionId, modelId: params.modelId, resolvedMode, executionPlane: params.executionPlane, timestamp: new Date().toISOString() });
    params.onEvent({ type: 'prompt_compiled', runId: params.runId, sessionId: params.sessionId, prompt: promptObj, fromCache: false });
    if (params.signal.aborted) return;
    const tierLabel = promptObj.tierArchitecture === 'omo-weak' ? '弱模型 OMO 护栏分层' : '强模型 Pi 极简分层';
    const note = `当前处于离线预览模式，尚未连接到本机服务或手机本地引擎。\n\n已按 **${tierLabel}** 完成提示词与工具装配（共启用 \`${promptObj.activeToolNames.length}\` 项工具，缓存指纹 \`${promptObj.stablePrefixHash}\`）。启动本机服务或在设置中填写模型地址后即可开始完整执行。`;
    params.onEvent({ type: 'text_delta', runId: params.runId, sessionId: params.sessionId, turn: 1, delta: note });
    params.onEvent({ type: 'run_done', runId: params.runId, sessionId: params.sessionId, turnsExecuted: 0, resolvedModel: params.modelId, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reported: false }, finalText: note });
    return;
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
  const baseInit: RequestInit = {
    method: 'POST', headers, signal: params.signal,
    body: JSON.stringify({
      runId: params.runId, sessionId: params.sessionId, prompt: params.prompt, modelId: params.modelId,
      ...(params.images && params.images.length > 0 ? { images: params.images } : {}),
      ...(params.documents && params.documents.length > 0 ? { documents: params.documents } : {}),
      ...(params.agentId ? { agentId: params.agentId } : {}),
      ...(params.assistantId ? { assistantId: params.assistantId } : {}),
      ...(params.assistantInstruction ? { assistantInstruction: params.assistantInstruction } : {}),
      ...(params.workspacePath ? { workspacePath: params.workspacePath } : {}),
      ...(params.strengthProfile ? { strengthProfile: params.strengthProfile } : {}),
      ...(params.permissionPolicy ? { permissionPolicy: params.permissionPolicy } : {}),
      ...(params.webSearchMode ? { webSearchMode: params.webSearchMode } : {}),
      ...(params.truncateBeforeEntryId ? { truncateBeforeEntryId: params.truncateBeforeEntryId } : {}),
      ...(params.branchParentId !== undefined ? { branchParentId: params.branchParentId } : {}),
      ...(params.persistModel !== undefined ? { persistModel: params.persistModel } : {}),
      contextPolicy: parseContextPolicy(readStoredUiPrefs().chat.contextPolicy),
      enableApprovals: true,
      suggestNextPrompt: params.agentId === 'osmat' || !params.agentId,
      harnessMode: params.harnessMode, executionPlane: params.executionPlane, effort: params.effort ?? '',
      ...(params.generationParams ? { generationParams: params.generationParams } : {}),
      upstreamBaseUrl: params.settings.upstreamBaseUrl, apiBaseUrl: params.settings.upstreamBaseUrl,
      ...(params.settings.upstreamApiKey ? { upstreamApiKey: params.settings.upstreamApiKey, apiKey: params.settings.upstreamApiKey } : {}),
    }),
  };
  const res = await fetchWithLoopbackTokenRetry(
    params.streamUrl,
    baseInit,
    (targetUrl, reqInit) => fetchWithHeaderTimeout(targetUrl, reqInit, 30_000),
  );
  const headerRunId = res.headers.get('x-osmat-run-id')?.trim() || '';
  const headerSid = res.headers.get('x-osmat-session-id')?.trim() || params.sessionId;
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try { const err = (await res.json()) as Record<string, unknown>; message = String(err.message ?? err.error ?? message); } catch { /* ignore */ }
    params.onEvent({ type: 'run_error', runId: headerRunId || params.runId, sessionId: headerSid, turn: 0, message });
    return;
  }
  let lastSeq = 0;
  let sawTerminal = false;
  let effectiveRunId = headerRunId;
  const wrappedEmit = (ev: NormalizedRunStreamEvent) => {
    if (ev.runId && !effectiveRunId) effectiveRunId = ev.runId;
    if (ev.type === 'run_done' || ev.type === 'run_error') sawTerminal = true;
    params.onEvent(ev);
  };
  let streamErr: unknown = null;
  try {
    await consumeSseResponse(
      res,
      headerSid,
      params.modelId,
      wrappedEmit,
      params.idleTimeoutMs ?? RUN_SSE_IDLE_TIMEOUT_MS,
      (seq) => { if (seq > lastSeq) lastSeq = seq; },
    );
  } catch (err) {
    streamErr = err;
  }
  if (sawTerminal || params.signal.aborted) return;
  const canResume =
    (params.connectionMode === 'server-hub' || params.connectionMode === 'android-standalone') &&
    Boolean(effectiveRunId) &&
    /\/v1\/runs\/stream(?:\?.*)?$/.test(params.streamUrl);
  if (!canResume) {
    throw streamErr ?? new Error('SSE stream ended before completion');
  }
  const eventsUrl = params.streamUrl.replace(
    /\/v1\/runs\/stream(?:\?.*)?$/,
    `/v1/runs/${encodeURIComponent(effectiveRunId)}/events?after=${lastSeq}`,
  );
  const attachedCompleted = await attachActiveProductRunStream({
    eventsUrl,
    sessionId: headerSid,
    modelId: params.modelId,
    signal: params.signal,
    onEvent: wrappedEmit,
    onEventId: (seq) => { if (seq > lastSeq) lastSeq = seq; },
    onReplayGap: params.onReplayGap,
    idleTimeoutMs: params.idleTimeoutMs,
    initialLastSeq: lastSeq,
  });
  if (attachedCompleted || sawTerminal || params.signal.aborted) return;
  throw streamErr ?? new Error('SSE stream ended before completion');
}

export interface ExpectedSteerRunConfig {
  modelId?: string;
  effort?: ProductEffortLevel;
  harnessMode?: HarnessMode;
  permissionPolicy?: PermissionPolicy;
}

export interface SteerActiveProductRunOptions {
  expectedConfig?: ExpectedSteerRunConfig;
  onRejected?: (errorCode?: string) => void;
}

export async function steerActiveProductRun(
  baseUrl: string, mode: ConnectionRuntimeMode, runId: string, text: string, images?: WireImageAttachment[], steerId?: string, documents?: WireDocumentAttachment[],
  options?: SteerActiveProductRunOptions,
): Promise<boolean | undefined> {
  if (mode !== 'server-hub' && mode !== 'android-standalone') return false;
  const url = `${baseUrl}/v1/runs/${encodeURIComponent(runId)}/steer`;
  try {
    const res = await fetchWithLoopbackTokenRetry(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(18_000),
      body: JSON.stringify({
        message: text, images, ...(documents?.length ? { documents } : {}), steerId,
        ...(options?.expectedConfig ? { expectedConfig: options.expectedConfig } : {}),
      }),
    });
    if (res.status >= 500) return undefined;
    if (!res.ok) {
      if (options?.onRejected) {
        const data = await res.json().catch(() => null) as { error?: unknown } | null;
        options.onRejected(typeof data?.error === 'string' ? data.error : undefined);
      }
      return false;
    }
    return true;
  } catch { return undefined; } // Delivery is unknown. Wait for the stream receipt instead of retrying.
}

export async function abortActiveProductRun(baseUrl: string, mode: ConnectionRuntimeMode, runId: string): Promise<boolean> {
  if (mode !== 'server-hub' && mode !== 'android-standalone') return true;
  const url = `${baseUrl}/v1/runs/${encodeURIComponent(runId)}/abort`;
  try { return (await fetchWithLoopbackTokenRetry(url, { method: 'POST', signal: AbortSignal.timeout(10_000) })).ok; }
  catch { return false; }
}

export interface ActiveRunDescriptor {
  runId: string;
  sessionId: string;
  startedAt: string;
  finished: boolean;
  lastSeq: number;
  pendingApproval?: {
    approvalId: string;
    toolCallId: string;
    toolName: string;
    input?: Record<string, unknown>;
    code: string;
    reason: string;
    risk: string;
  } | null;
}

export async function fetchActiveProductRuns(baseUrl: string, sessionId?: string, throwOnError = false): Promise<ActiveRunDescriptor[]> {
  const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  const url = `${baseUrl}/v1/runs/active${qs}`;
  try {
    const res = await fetchWithLoopbackTokenRetry(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { runs?: ActiveRunDescriptor[] };
    return Array.isArray(data.runs) ? data.runs : [];
  } catch (err) {
    if (throwOnError) throw err;
    return [];
  }
}

export function attachActiveProductRunStream(params: {
  eventsUrl: string; sessionId: string; modelId: string; signal: AbortSignal;
  onEvent: (event: NormalizedRunStreamEvent) => void; onEventId?: (seq: number) => void;
  onReplayGap?: OnReplayGapCallback; idleTimeoutMs?: number; initialLastSeq?: number;
}): Promise<boolean> {
  return runAttachActiveRunLoop({
    ...params,
    defaultIdleTimeoutMs: RUN_SSE_IDLE_TIMEOUT_MS,
    buildRequestInit: (url, lastSeq, signal) => withAndroidLoopbackAuth(url, {
      method: 'GET',
      headers: buildAttachEventsHeaders(lastSeq),
      signal,
    }),
    fetchWithTimeout: fetchWithHeaderTimeout,
    consumeSse: consumeSseResponse,
  });
}

export async function truncateProductSessionEntries(
  baseUrl: string, mode: ConnectionRuntimeMode, sessionId: string,
  opts: { keepCount?: number; beforeEntryId?: string; afterEntryId?: string },
): Promise<PersistentChatSession | null> {
  if (mode === 'server-hub' || mode === 'android-standalone') {
    const url = `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/truncate`;
    try {
      const res = await fetchWithLoopbackTokenRetry(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(opts),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { session?: Record<string, unknown> };
      if (!data.session) return null;
      if (mode === 'android-standalone') {
        truncateAndroidSessionOverlay(sessionId, opts);
        const mapped = mapAndroidRecordToSession(data.session, readLocalJson(LS_PRODUCT_KEYS.androidOverlay, {}));
        syncAndroidSessionOverlay(mapped);
        return mapped;
      }
      return data.session as unknown as PersistentChatSession;
    } catch {
      return null;
    }
  }
  if (mode === 'browser-local') {
    const sessions = normalizeSessionsList(readLocalJson<PersistentChatSession[]>(LS_PRODUCT_KEYS.sessions, []));
    const idx = sessions.findIndex((s) => s.sessionId === sessionId);
    if (idx === -1) return null;
    const cur = sessions[idx]!;
    const hadTodoWrites = hasTodoWriteEntries(cur.entries);
    const pruned = truncateSessionTreeEntries(cur.entries, opts);
    if (!pruned) return null;
    const updated: PersistentChatSession & { entryCount: number } = {
      ...cur,
      entries: pruned.entries,
      entryCount: pruned.entries.length,
      todos: hadTodoWrites ? resolveBranchTodos(pruned.entries, pruned.activeLeafId, []) : cur.todos,
      updatedAt: new Date().toISOString(),
    };
    if (pruned.activeLeafId !== undefined) updated.activeLeafId = pruned.activeLeafId;
    else delete updated.activeLeafId;
    sessions[idx] = updated;
    writeLocalJson(LS_PRODUCT_KEYS.sessions, sessions, { activeSessionId: sessionId });
    return updated;
  }
  return null;
}

registerPlatformTenantCacheResetHook(resetStandaloneMemoryStore);
