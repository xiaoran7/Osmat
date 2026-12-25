/**
 * Osmat v2.0.0 Real-Time SSE Run Streamer & Standalone Browser Fallback (`productSseClient.ts`).
 * Author: Tanner
 */
import { DEFAULT_DIY_PROFILE, classifyMagpieModel } from '@osmat/plugins';
import { readStoredUiPrefs } from './uiPreferences';
import { DEFAULT_AUTO_APPROVE_SETTINGS, isHarnessMode, normalizeAutoApproveSettings, parseContextPolicy, truncateSessionTreeEntries } from '@osmat/protocol';
import type {
  DeclarativeMemoryStore, SessionPromptCache, SkillsRegistry,
} from '@osmat/harness';
import type {
  CompactionPayload, CompiledSystemPrompt, ContextEditPayload, DagNodeState, DeclarativeMemoryState, ExecutionPlane, FileCheckpointRecord,
  HarnessMode, MemoryMutationResult, MemoryTargetFile, ModelDescriptor, ModelStrengthProfile,
  PermissionPolicy, PersistentChatSession, ProductHostCapabilities, RunStreamSseEvent, SessionTreeEntry,
  SkillCategory, SkillDocument, TodoChecklistItem, TodoChecklistStatus, WireImageAttachment, WireTokenUsage,
} from '@osmat/protocol';
import type { ConnectionRuntimeMode, MainPageId, ProductEffortLevel, ProductSettingsState } from '../types/product';
import { getSessionActiveBranchEntries } from './productSessionTree';
import { resolveUnifiedWebEndpointAndProfiles, sanitizeProfilesForStorage } from './modelProviderProfiles';
import {
  LS_PRODUCT_KEYS, type AndroidSessionOverlay,
  getAndroidLoopbackToken, getDesktopHubToken, isAndroidLoopbackHostRuntime,
  isAndroidLoopbackRequestUrl, isDesktopLocalHubRequestUrl, mapAndroidRecordToSession,
  patchAndroidSessionOverlay, readLocalJson, removeAndroidSessionOverlay,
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
  memoryEntries: [],
  userEntries: [],
  memoryChars: 0,
  memoryLimit: 2200,
  userChars: 0,
  userLimit: 1375,
  updatedAt: '',
};

type HarnessModule = typeof import('@osmat/harness');
let harnessPromise: Promise<HarnessModule> | null = null;
function loadHarness(): Promise<HarnessModule> {
  if (!harnessPromise) {
    harnessPromise = import('@osmat/harness').catch((err) => {
      harnessPromise = null;
      throw err;
    });
  }
  return harnessPromise;
}

const VALID_PAGES = new Set<MainPageId>(['chat', 'terminal', 'prompts', 'devices']);
const VALID_PLANES = new Set<ExecutionPlane>(['phone-direct-api', 'cloud-hub', 'workstation-remote', 'hybrid-auto']);

export const DEFAULT_PRODUCT_SETTINGS: ProductSettingsState = {
  startInstruction: '', defaultModelId: '', defaultHarnessMode: 'pi-sovereign',
  defaultExecutionPlane: 'hybrid-auto', upstreamBaseUrl: '', upstreamApiKey: '',
  hasUpstreamApiKey: false, upstreamApiKeyMasked: '', modelProfiles: [], activeModelProfileId: '',
  sidebarPages: ['chat', 'terminal', 'prompts', 'devices'],
  smartPcActiveMute: true, fcmEnabled: true, notificationsEnabled: true,
  autoApprove: { ...DEFAULT_AUTO_APPROVE_SETTINGS },
};

export type NormalizedRunStreamEvent = RunStreamSseEvent & { runId?: string; finalText?: string };

export interface StreamProductRunParams {
  connectionMode: ConnectionRuntimeMode; streamUrl: string; runId: string; sessionId: string;
  prompt: string; images?: WireImageAttachment[]; modelId: string; agentId?: string; workspacePath?: string;
  strengthProfile?: ModelStrengthProfile; harnessMode: HarnessMode; permissionPolicy?: PermissionPolicy;
  truncateBeforeEntryId?: string; branchParentId?: string | null; executionPlane: ExecutionPlane;
  effort: ProductEffortLevel; settings: ProductSettingsState; hostCapabilities: ProductHostCapabilities;
  models: ModelDescriptor[]; signal: AbortSignal; onEvent: (event: NormalizedRunStreamEvent) => void;
  idleTimeoutMs?: number;
}

let localPromptCache: SessionPromptCache | null = null;
let localMemoryStore: DeclarativeMemoryStore | null = null;
let localSkillsRegistry: SkillsRegistry | null = null;

export async function getStandaloneMemoryStore(seed?: { memoryRaw?: string; userRaw?: string }): Promise<DeclarativeMemoryStore> {
  const { DeclarativeMemoryStore: StoreCtor } = await loadHarness();
  if (seed) { localMemoryStore = new StoreCtor(seed); return localMemoryStore; }
  if (!localMemoryStore) localMemoryStore = new StoreCtor(readLocalJson(LS_PRODUCT_KEYS.memory, {}));
  return localMemoryStore;
}

export async function mutateStandaloneMemory(params: {
  action: 'add' | 'patch' | 'remove'; target: MemoryTargetFile; content?: string; oldText?: string;
}): Promise<{ result: MemoryMutationResult; memoryMd: string; userMd: string }> {
  const store = await getStandaloneMemoryStore();
  const result = store.mutate(params);
  const memoryMd = store.serialize('MEMORY.md');
  const userMd = store.serialize('USER.md');
  if (result.ok) writeLocalJson(LS_PRODUCT_KEYS.memory, { memoryRaw: memoryMd, userRaw: userMd });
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
  return { ...settings, upstreamApiKey: '', agentHubToken: '', modelProfiles: sanitizeProfilesForStorage(settings.modelProfiles) };
}

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function normalizeProductSettings(raw: Record<string, unknown> | Partial<ProductSettingsState> | null | undefined): ProductSettingsState {
  const src: Record<string, unknown> = isPlainRecord(raw) ? raw : {};
  const savedRaw = readLocalJson<Partial<ProductSettingsState>>(LS_PRODUCT_KEYS.settings, DEFAULT_PRODUCT_SETTINGS);
  const saved: Record<string, unknown> = isPlainRecord(savedRaw) ? savedRaw : {};
  const rawPages = Array.isArray(src.sidebarPages)
    ? src.sidebarPages
    : Array.isArray(saved.sidebarPages)
      ? saved.sidebarPages
      : [];
  const pages = rawPages.map((p) => String(p) as MainPageId).filter((p) => VALID_PAGES.has(p));
  const pickExactStr = (a: unknown, b: unknown, fb: string): string => {
    if (typeof a === 'string') return a.trim();
    if (typeof b === 'string') return b.trim();
    return fb;
  };
  const savedStr = (value: unknown, fb: string): string => (typeof value === 'string' ? value : fb);
  const upstreamApiKey = typeof src.upstreamApiKey === 'string' ? src.upstreamApiKey : '';
  const hasKeyFromSrc =
    typeof src.hasUpstreamApiKey === 'boolean'
      ? src.hasUpstreamApiKey
      : typeof src.hasApiKey === 'boolean'
        ? src.hasApiKey
        : upstreamApiKey.trim().length > 0
          ? true
          : saved.hasUpstreamApiKey === true;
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
    overlay[sessionId] = { ...cur, ...(autoTitle && !cur.title ? { title: autoTitle } : {}), entries: merge(cur.entries ?? []), ...(todos ? { todos } : {}) };
    writeLocalJson(LS_PRODUCT_KEYS.androidOverlay, overlay);
    return null;
  }
  const sessions = readLocalJson<PersistentChatSession[]>(LS_PRODUCT_KEYS.sessions, []);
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
    ...cur, title: (!cur.title || cur.title === 'New Session') && autoTitle ? autoTitle : cur.title,
    ...(lastIncomingId ? { activeLeafId: lastIncomingId } : {}),
    entries: merge(cur.entries), todos: todos ?? cur.todos, updatedAt: now,
  };
  sessions[idx] = updated;
  writeLocalJson(LS_PRODUCT_KEYS.sessions, sessions);
  return updated;
}

export async function compileStandalonePrompt(params: {
  sessionId?: string; modelId: string; strengthProfile?: ModelStrengthProfile; harnessMode: HarnessMode; executionPlane: ExecutionPlane;
  startInstruction: string; memory: DeclarativeMemoryState; skills: SkillDocument[];
  hostCapabilities: ProductHostCapabilities; models: ModelDescriptor[]; invalidate?: boolean;
}): Promise<CompiledSystemPrompt> {
  const {
    SessionPromptCache: CacheCtor,
    analyzeTaskPrompt,
    buildHarnessToolSchemas,
    compileThreeTierSystemPrompt,
    routeTaskAndModel,
  } = await loadHarness();
  if (!localPromptCache) localPromptCache = new CacheCtor();
  const effectiveModelId = params.modelId.trim() || params.models[0]?.id || 'default';
  const model = params.models.find((m) => m.id === effectiveModelId) ?? classifyMagpieModel({ id: effectiveModelId });
  const diy = { ...DEFAULT_DIY_PROFILE, defaultExecutionPlane: params.executionPlane };
  const surface = params.hostCapabilities.platform === 'android' ? 'android' : 'desktop';
  const effectiveMode: HarnessMode =
    params.strengthProfile === 'strong-pi' ? 'pi-sovereign'
      : params.strengthProfile === 'weak-omo' ? (params.harnessMode === 'omo-dag' ? 'omo-dag' : 'omo-guarded')
      : params.harnessMode;
  const decision = routeTaskAndModel(model, analyzeTaskPrompt('Inspect workspace and execute task.', surface), diy, effectiveMode);
  const activeTools = buildHarnessToolSchemas(decision, { tiered: true, surface });
  const args = {
    model, decision, diy, strengthProfile: params.strengthProfile, capabilities: params.hostCapabilities, skills: params.skills,
    memory: params.memory, startInstruction: params.startInstruction,
    activeToolNames: activeTools.map((t) => t.name), toolSchemas: activeTools,
  };
  if (params.sessionId) {
    if (params.invalidate) localPromptCache.invalidate(params.sessionId);
    return localPromptCache.getOrCompile(params.sessionId, args).prompt;
  }
  return compileThreeTierSystemPrompt(args);
}

export function sliceEntriesForBranch(entries: SessionTreeEntry[], entryId: string): SessionTreeEntry[] | null {
  if (!entryId) return entries.map((e) => ({ ...e }));
  if (!entries.some((e) => e.id === entryId)) return null;
  return getSessionActiveBranchEntries(entries, entryId).map((e) => ({ ...e }));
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
    emit({ type: 'run_start', runId, sessionId, modelId: String(raw.modelId ?? fallbackModel), resolvedMode: (raw.resolvedMode as 'pi-sovereign' | 'omo-guarded' | 'omo-dag') ?? 'pi-sovereign', executionPlane: (raw.executionPlane as ExecutionPlane) ?? 'hybrid-auto', timestamp: String(raw.timestamp ?? new Date().toISOString()) });
  } else if (type === 'turn_start') {
    emit({ type: 'turn_start', runId, sessionId, turn });
  } else if (type === 'prompt_compiled' && raw.prompt) {
    emit({ type: 'prompt_compiled', runId, sessionId, prompt: raw.prompt as CompiledSystemPrompt, fromCache: Boolean(raw.fromCache) });
  } else if (type === 'thinking_delta' || type === 'text_delta') {
    emit({ type, runId, sessionId, turn, delta: String(raw.delta ?? '') });
  } else if (type === 'tool_start') {
    emit({ type: 'tool_start', runId, sessionId, turn, toolCallId: String(raw.toolCallId ?? `tc_${Date.now()}`), toolName: String(raw.toolName ?? raw.name ?? 'tool'), input: raw.input && typeof raw.input === 'object' ? (raw.input as Record<string, unknown>) : {} });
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
    const out = String(raw.outputPreview ?? raw.output ?? '');
    const cashier = out.includes('CASHIER_HARD_FENCE_BLOCKED');
    const blocked = cashier || out.includes('USER_UNLOCK_REQUIRED') || out.includes('SHIZUKU_DISARMED');
    const status: 'completed' | 'blocked' | 'failed' =
      raw.status === 'completed' || raw.status === 'blocked' || raw.status === 'failed'
        ? raw.status : blocked ? 'blocked' : raw.ok === false || raw.isError === true ? 'failed' : 'completed';
    emit({ type: 'tool_end', runId, sessionId, turn, toolCallId, toolName, status, isError: status !== 'completed', recoverable: typeof raw.recoverable === 'boolean' ? raw.recoverable : undefined, outputPreview: out.slice(0, 600), durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : 0 });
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
    emit({ type: 'steer_applied', runId, sessionId, turn, messages: Array.isArray(raw.messages) ? raw.messages.map(String) : [] });
  } else if (type === 'dag_update' && Array.isArray(raw.nodes)) {
    emit({ type: 'dag_update', runId, sessionId, nodes: raw.nodes as DagNodeState[] });
  } else if (type === 'run_done') {
    const normalizeUsage = (u: Partial<WireTokenUsage>, inferUnreported: boolean): WireTokenUsage => {
      const inferredUnreported =
        inferUnreported &&
        u.reported === undefined &&
        typeof u.inputTokens !== 'number' &&
        typeof u.outputTokens !== 'number' &&
        typeof u.totalInputTokens !== 'number' &&
        typeof u.cacheInputTokens !== 'number';
      const reported =
        typeof u.reported === 'boolean' ? u.reported : inferredUnreported ? false : undefined;
      return {
        inputTokens: u.inputTokens ?? 0,
        outputTokens: u.outputTokens ?? 0,
        ...(typeof u.totalInputTokens === 'number' ? { totalInputTokens: u.totalInputTokens } : {}),
        cacheInputTokens: u.cacheInputTokens,
        cacheReadTokens: u.cacheReadTokens ?? 0,
        cacheWriteTokens: u.cacheWriteTokens ?? 0,
        ...(reported !== undefined ? { reported } : {}),
      };
    };
    const rawUsage = (raw.usage ?? {}) as Partial<WireTokenUsage>;
    const rawLastTurn = raw.lastTurnUsage && typeof raw.lastTurnUsage === 'object'
      ? normalizeUsage(raw.lastTurnUsage as Partial<WireTokenUsage>, false) : undefined;
    emit({
      type: 'run_done', runId, sessionId, turnsExecuted: Number(raw.turnsExecuted ?? raw.turns ?? 1),
      resolvedModel: String(raw.resolvedModel ?? raw.modelId ?? fallbackModel),
      usage: normalizeUsage(rawUsage, true),
      ...(rawLastTurn ? { lastTurnUsage: rawLastTurn } : {}),
      finalText: typeof raw.text === 'string' ? raw.text : undefined,
    });
  } else if (type === 'run_error') {
    emit({
      type: 'run_error', runId, sessionId, turn, message: String(raw.message ?? raw.error ?? 'Run failed.'),
      ...(typeof raw.code === 'string' && raw.code.trim() ? { code: raw.code.trim() } : {}),
      ...(raw.aborted === true ? { aborted: true } : {}),
    });
  }
}

const RUN_SSE_IDLE_TIMEOUT_MS = 45_000;

async function fetchWithHeaderTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new DOMException('SSE header timed out', 'TimeoutError')), timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, ctrl.signal]) : ctrl.signal;
  try {
    return await fetch(url, { ...init, signal });
  } finally {
    clearTimeout(timer);
  }
}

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
  const processBlock = (block: string): void => {
    const trimmed = block.trim();
    if (!trimmed || trimmed.startsWith(':')) return;
    let eventName = 'message';
    let pendingSeq = 0;
    const dataLines: string[] = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('id:')) {
        const rawId = line.slice(3).trim();
        if (/^\d+$/.test(rawId)) {
          const seq = Number(rawId);
          if (Number.isSafeInteger(seq) && seq > 0) pendingSeq = seq;
        }
      } else if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) return;
    try {
      const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
      if (pendingSeq > 0) onEventId?.(pendingSeq);
      normalizeIncomingFrame(eventName, parsed, fallbackSid, fallbackModel, emit);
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
    const decoded = decoder.decode(value, { stream: true });
    buffer += decoded.indexOf('\r') === -1 ? decoded : decoded.replace(/\r\n/g, '\n');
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
  if (tailDecoded) buffer += tailDecoded.indexOf('\r') === -1 ? tailDecoded : tailDecoded.replace(/\r\n/g, '\n');
  if (buffer) {
    for (const tail of buffer.split('\n\n')) processBlock(tail);
  }
}

export async function streamProductRun(params: StreamProductRunParams): Promise<void> {
  if (params.connectionMode === 'browser-local') {
    const [memStore, skillReg] = await Promise.all([getStandaloneMemoryStore(), getStandaloneSkillsRegistry()]);
    const promptObj = await compileStandalonePrompt({
      sessionId: params.sessionId, modelId: params.modelId, strengthProfile: params.strengthProfile, harnessMode: params.harnessMode,
      executionPlane: params.executionPlane, startInstruction: params.settings.startInstruction,
      memory: memStore.getState(), skills: skillReg.list(),
      hostCapabilities: params.hostCapabilities, models: params.models,
    });
    const resolvedMode = params.strengthProfile === 'strong-pi' ? 'pi-sovereign'
      : params.strengthProfile === 'weak-omo' ? 'omo-guarded'
      : params.harnessMode === 'auto' ? 'pi-sovereign' : params.harnessMode;
    params.onEvent({ type: 'run_start', runId: params.runId, sessionId: params.sessionId, modelId: params.modelId, resolvedMode, executionPlane: params.executionPlane, timestamp: new Date().toISOString() });
    params.onEvent({ type: 'prompt_compiled', runId: params.runId, sessionId: params.sessionId, prompt: promptObj, fromCache: false });
    if (params.signal.aborted) return;
    const tierLabel = promptObj.tierArchitecture === 'omo-weak' ? '弱模型 OMO 护栏分层' : '强模型 Pi 极简分层';
    const note = `当前处于离线预览模式，尚未连接到本机服务或手机本地引擎。\n\n已按 **${tierLabel}** 完成提示词与工具装配（共启用 \`${promptObj.activeToolNames.length}\` 项工具，缓存指纹 \`${promptObj.stablePrefixHash}\`）。启动本机服务或在设置中填写模型地址后即可开始完整执行。`;
    params.onEvent({ type: 'text_delta', runId: params.runId, sessionId: params.sessionId, turn: 1, delta: note });
    params.onEvent({ type: 'run_done', runId: params.runId, sessionId: params.sessionId, turnsExecuted: 0, resolvedModel: params.modelId, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, finalText: note });
    return;
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
  const reqInit = withAndroidLoopbackAuth(params.streamUrl, {
    method: 'POST', headers, signal: params.signal,
    body: JSON.stringify({
      runId: params.runId, sessionId: params.sessionId, prompt: params.prompt, modelId: params.modelId,
      ...(params.images && params.images.length > 0 ? { images: params.images } : {}),
      ...(params.agentId ? { agentId: params.agentId } : {}),
      ...(params.workspacePath ? { workspacePath: params.workspacePath } : {}),
      ...(params.strengthProfile ? { strengthProfile: params.strengthProfile } : {}),
      ...(params.permissionPolicy ? { permissionPolicy: params.permissionPolicy } : {}),
      ...(params.truncateBeforeEntryId ? { truncateBeforeEntryId: params.truncateBeforeEntryId } : {}),
      ...(params.branchParentId !== undefined ? { branchParentId: params.branchParentId } : {}),
      contextPolicy: parseContextPolicy(readStoredUiPrefs().chat.contextPolicy),
      enableApprovals: true,
      harnessMode: params.harnessMode, executionPlane: params.executionPlane, effort: params.effort ?? '',
      upstreamBaseUrl: params.settings.upstreamBaseUrl, apiBaseUrl: params.settings.upstreamBaseUrl,
      ...(params.settings.upstreamApiKey ? { upstreamApiKey: params.settings.upstreamApiKey, apiKey: params.settings.upstreamApiKey } : {}),
    }),
  });
  const res = await fetchWithHeaderTimeout(params.streamUrl, reqInit, 30_000);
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
    if (streamErr) throw streamErr;
    return;
  }
  const eventsUrl = params.streamUrl.replace(
    /\/v1\/runs\/stream(?:\?.*)?$/,
    `/v1/runs/${encodeURIComponent(effectiveRunId)}/events?after=${lastSeq}`,
  );
  await attachActiveProductRunStream({
    eventsUrl,
    sessionId: headerSid,
    modelId: params.modelId,
    signal: params.signal,
    onEvent: wrappedEmit,
    onEventId: (seq) => { if (seq > lastSeq) lastSeq = seq; },
    idleTimeoutMs: params.idleTimeoutMs,
    initialLastSeq: lastSeq,
  });
  if (sawTerminal || params.signal.aborted) return;
  throw streamErr ?? new Error('SSE stream ended before completion');
}

export async function steerActiveProductRun(baseUrl: string, mode: ConnectionRuntimeMode, runId: string, text: string, images?: WireImageAttachment[]): Promise<boolean> {
  if (mode !== 'server-hub' && mode !== 'android-standalone') return false;
  const url = `${baseUrl}/v1/runs/${encodeURIComponent(runId)}/steer`;
  try {
    const res = await fetch(url, withAndroidLoopbackAuth(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(18_000),
      body: JSON.stringify({ message: text, images }),
    }));
    return res.ok;
  } catch { return false; }
}

export async function abortActiveProductRun(baseUrl: string, mode: ConnectionRuntimeMode, runId: string): Promise<boolean> {
  if (mode !== 'server-hub' && mode !== 'android-standalone') return true;
  const url = `${baseUrl}/v1/runs/${encodeURIComponent(runId)}/abort`;
  try { return (await fetch(url, withAndroidLoopbackAuth(url, { method: 'POST', signal: AbortSignal.timeout(10_000) }))).ok; }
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
    const res = await fetch(url, withAndroidLoopbackAuth(url, { signal: AbortSignal.timeout(10_000) }));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { runs?: ActiveRunDescriptor[] };
    return Array.isArray(data.runs) ? data.runs : [];
  } catch (err) {
    if (throwOnError) throw err;
    return [];
  }
}

export async function attachActiveProductRunStream(params: {
  eventsUrl: string; sessionId: string; modelId: string; signal: AbortSignal;
  onEvent: (event: NormalizedRunStreamEvent) => void;
  onEventId?: (seq: number) => void;
  idleTimeoutMs?: number;
  initialLastSeq?: number;
}): Promise<boolean> {
  let lastSeq =
    typeof params.initialLastSeq === 'number' && Number.isSafeInteger(params.initialLastSeq) && params.initialLastSeq > 0
      ? params.initialLastSeq
      : 0;
  let sawTerminal = false;
  const wrappedEmit = (ev: NormalizedRunStreamEvent) => {
    if (ev.type === 'run_done' || ev.type === 'run_error') sawTerminal = true;
    params.onEvent(ev);
  };
  const waitRetry = (attempt: number) => new Promise<void>((resolve) => {
    if (params.signal.aborted) { resolve(); return; }
    const waitMs = Math.round(800 * 2 ** Math.min(attempt, 3) * (0.5 + Math.random() * 0.5));
    const onAbort = () => { clearTimeout(t); resolve(); };
    const t = setTimeout(() => { params.signal.removeEventListener('abort', onAbort); resolve(); }, waitMs);
    params.signal.addEventListener('abort', onAbort, { once: true });
  });
  let consecutiveFailures = 0;
  for (let totalAttempts = 0; totalAttempts < 8; totalAttempts += 1) {
    if (params.signal.aborted) return false;
    const url = lastSeq > 0
      ? (/([?&]after=)\d+/.test(params.eventsUrl)
        ? params.eventsUrl.replace(/([?&]after=)\d+/, `$1${lastSeq}`)
        : `${params.eventsUrl}${params.eventsUrl.includes('?') ? '&' : '?'}after=${lastSeq}`)
      : params.eventsUrl;
    const headers: Record<string, string> = { Accept: 'text/event-stream', ...(lastSeq > 0 ? { 'Last-Event-ID': String(lastSeq) } : {}) };
    const reqInit = withAndroidLoopbackAuth(url, { method: 'GET', headers, signal: params.signal });
    try {
      const res = await fetchWithHeaderTimeout(url, reqInit, 20_000);
      if (!res.ok) {
        if ((res.status === 429 || res.status >= 500) && consecutiveFailures < 2 && totalAttempts < 7) {
          consecutiveFailures += 1;
          await waitRetry(consecutiveFailures - 1);
          continue;
        }
        return false;
      }
      await consumeSseResponse(res, params.sessionId, params.modelId, wrappedEmit, params.idleTimeoutMs ?? RUN_SSE_IDLE_TIMEOUT_MS, (seq) => {
        if (seq > lastSeq) { lastSeq = seq; consecutiveFailures = 0; params.onEventId?.(seq); }
      });
      if (sawTerminal) return true;
      if (params.signal.aborted || consecutiveFailures >= 2 || totalAttempts >= 7) return false;
      consecutiveFailures += 1;
      await waitRetry(consecutiveFailures - 1);
    } catch (err) {
      if (params.signal.aborted) return false;
      if (sawTerminal || consecutiveFailures >= 2 || totalAttempts >= 7) throw err;
      consecutiveFailures += 1;
      await waitRetry(consecutiveFailures - 1);
    }
  }
  return false;
}

export async function truncateProductSessionEntries(
  baseUrl: string, mode: ConnectionRuntimeMode, sessionId: string,
  opts: { keepCount?: number; beforeEntryId?: string; afterEntryId?: string },
): Promise<PersistentChatSession | null> {
  if (mode === 'server-hub' || mode === 'android-standalone') {
    const url = `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/truncate`;
    try {
      const res = await fetch(
        url,
        withAndroidLoopbackAuth(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(opts),
          signal: AbortSignal.timeout(15_000),
        }),
      );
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
    const sessions = readLocalJson<PersistentChatSession[]>(LS_PRODUCT_KEYS.sessions, []);
    const idx = sessions.findIndex((s) => s.sessionId === sessionId);
    if (idx === -1) return null;
    const cur = sessions[idx]!;
    const pruned = truncateSessionTreeEntries(cur.entries, opts);
    if (!pruned) return null;
    const updated: PersistentChatSession = {
      ...cur,
      entries: pruned.entries,
      updatedAt: new Date().toISOString(),
    };
    if (pruned.activeLeafId !== undefined) updated.activeLeafId = pruned.activeLeafId;
    else delete updated.activeLeafId;
    sessions[idx] = updated;
    writeLocalJson(LS_PRODUCT_KEYS.sessions, sessions);
    return updated;
  }
  return null;
}
