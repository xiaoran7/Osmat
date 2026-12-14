import type {
  CompiledPromptLayer,
  CompiledSystemPrompt,
  DeclarativeMemoryState,
  HarnessDecision,
  ModelDescriptor,
  ModelStrengthProfile,
  OsmatDiyProfile,
  ProductHostCapabilities,
  PromptCachePort,
  PromptTierArchitecture,
  SkillDocument,
  TieredArchitectureSummary,
} from '@osmat/protocol';
import { PRODUCTION_CODEMODE_DTS } from './production-tool-schemas.js';

/**
 * 3-Tier Session-Frozen System Prompt Engine (`stable` + `context` + `volatile`)
 * and `SessionPromptCache` for KV-Cache prefix preservation across turns and compactions.
 * Browser & Node isomorphic TypeScript (zero `node:*` imports).
 * Author: Tanner
 */

export const AGENTS_MD_MAX_CHARS = 24_000;

export interface CompileSystemPromptParams {
  model: ModelDescriptor;
  decision: HarnessDecision;
  diy?: Pick<OsmatDiyProfile, 'customSystemPreamble'>;
  capabilities?: ProductHostCapabilities;
  agentsMdContent?: string;
  skills?: SkillDocument[];
  memory?: Partial<DeclarativeMemoryState>;
  startInstruction?: string;
  activeToolNames?: string[];
  strengthProfile?: ModelStrengthProfile;
  conversationDate?: string;
  previousStablePrefixHash?: string;
  compiledAt?: string;
}

export const PI_STRONG_CORE_TOOLS = [
  'read_file',
  'write_file',
  'edit_file',
  'exec_shell',
  'glob_files',
  'grep_search',
  'codemode',
  'context_checkpoint',
  'memory_manage',
  'skill_view',
  'web_fetch',
] as const;

export const OMO_WEAK_GUARDED_TOOLS = [
  'list_files',
  'glob_files',
  'grep_search',
  'read_file',
  'write_file',
  'edit_file',
  'exec_shell',
  'todo_write',
  'memory_manage',
  'skill_view',
  'skill_manage',
  'web_fetch',
] as const;

export function resolvePromptTierArchitecture(
  decision: HarnessDecision,
  strengthProfile: ModelStrengthProfile = 'auto',
): PromptTierArchitecture {
  if (strengthProfile === 'strong-pi') return 'pi-strong';
  if (strengthProfile === 'weak-omo') return 'omo-weak';
  return decision.resolvedMode === 'pi-sovereign' ? 'pi-strong' : 'omo-weak';
}

export function estimatePromptTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Deterministic 64-bit dual-FNV-1a hex digest for cache prefix verification.
 */
export function computeDeterministicPrefixHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + ((i & 0xff) << 1);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  h1 ^= h1 >>> 16;
  h2 ^= h2 >>> 13;
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `pfx-${hex1}${hex2}`;
}

export function formatShanghaiDate(date: Date = new Date()): string {
  const shanghaiMs = date.getTime() + 8 * 60 * 60 * 1000;
  const shifted = new Date(shanghaiMs);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Truncates oversized project `AGENTS.md` files (> 24,000 chars) keeping
 * head 70% + tail 20% and listing omitted Markdown `#` headings from the middle.
 */
export function truncateAgentsMdSmart(
  rawContent: string,
  maxChars: number = AGENTS_MD_MAX_CHARS,
): { text: string; truncated: boolean; omittedHeadings: string[] } {
  const normalized = (rawContent.indexOf('\r') === -1
    ? rawContent
    : rawContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n')).trim();
  if (normalized.length <= maxChars) {
    return { text: normalized, truncated: false, omittedHeadings: [] };
  }

  const headLen = Math.floor(maxChars * 0.7);
  const tailLen = Math.floor(maxChars * 0.2);
  const head = normalized.slice(0, headLen);
  const middle = normalized.slice(headLen, normalized.length - tailLen);
  const tail = normalized.slice(normalized.length - tailLen);

  const headingRe = /^#{1,6}\s+.+$/gm;
  const omittedHeadings: string[] = [];
  const seenHeadings = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = headingRe.exec(middle)) !== null) {
    const clean = m[0].trim();
    if (clean && !seenHeadings.has(clean)) {
      seenHeadings.add(clean);
      omittedHeadings.push(clean);
      if (omittedHeadings.length >= 24) break;
    }
  }

  const headingSummary =
    omittedHeadings.length > 0
      ? `Omitted headings: ${omittedHeadings.join(' | ')}`
      : 'No Markdown headings detected in omitted middle span.';

  const notice = [
    '',
    `<!-- [AGENTS.md smart-truncated: omitted ${middle.length} chars between head 70% (${headLen}) and tail 20% (${tailLen}). ${headingSummary}. Call read_file("AGENTS.md", { offsetLine, limitLines }) if needed.] -->`,
    '',
  ].join('\n');

  return {
    text: `${head}${notice}${tail}`,
    truncated: true,
    omittedHeadings,
  };
}

function buildModeDisciplineBlock(
  model: ModelDescriptor,
  decision: HarnessDecision,
  tierArchitecture: PromptTierArchitecture,
): string {
  const isClaudeFamily = /claude/i.test(model.id) || /anthropic/i.test(model.provider);
  const familyLabel = isClaudeFamily ? 'claude-family' : model.provider || 'general';
  const effectiveMode =
    tierArchitecture === 'pi-strong'
      ? 'pi-sovereign'
      : decision.resolvedMode === 'omo-dag'
        ? 'omo-dag'
        : 'omo-guarded';

  if (effectiveMode === 'pi-sovereign') {
    return [
      `<pi_strong_model_profile model="${model.id}" family="${familyLabel}" tier="${model.tier}">`,
      '- Sovereign Minimalist Execution (Pi Architecture): Trust your own reasoning; skip ceremonial checklists unless coordinating >4 files.',
      '- Lean Core Tools: Use `glob_files`, `grep_search`, and paginated `read_file` in parallel; apply clean exact `oldText -> newText` edits with `edit_file` (no LINE#HASH overhead).',
      '- Batch & Fold: Collapse multi-step file/data pipelines into a single `codemode` JS execution (`await tools.*`), and call `context_checkpoint` proactively after noisy exploration.',
      '</pi_strong_model_profile>',
    ].join('\n');
  }

  if (effectiveMode === 'omo-guarded') {
    return [
      `<omo_weak_model_guardrails model="${model.id}" family="${familyLabel}" guards="${decision.enabledGuards.join(',') || 'standard'}">`,
      '1. Step Decomposition First: For any task with >= 2 steps, call `todo_write` (`pending` -> `in_progress` -> `completed`) BEFORE mutating files.',
      '2. Hard Read-Before-Edit Lock: ALWAYS call `read_file` on an existing file before calling `edit_file`; un-read edits are rejected.',
      decision.hashlineEnabled
        ? '3. Hashline Anchor Verification: Pass verified `LINE#HASH` anchors (`startAnchor` / `endAnchor`) returned by `read_file` into `edit_file`; NEVER include `LINE#HASH|` prefixes inside `newText`.'
        : '3. Exact Span Matching: Copy exact `oldText` spans verbatim from `read_file` into `edit_file`.',
      '4. Anti-Hang & Receipt Verification: NEVER run `sleep` polling loops; after `write_file` or `edit_file`, run `exec_shell` or `read_file` to verify before claiming success.',
      '</omo_weak_model_guardrails>',
    ].join('\n');
  }

  return [
    `<omo_dag_orchestration model="${model.id}" family="${familyLabel}" guards="${decision.enabledGuards.join(',') || 'dag-standard'}">`,
    '- Execute complex work in four explicit phases (`调研 -> 规划 -> 实装 -> 验证`), keeping the live checklist synchronized via `todo_write`.',
    '- Fan out independent `glob_files`, `grep_search`, and `read_file` calls in parallel during `调研` before mutating files in `实装`.',
    decision.hashlineEnabled
      ? '- Respect `read_file` -> `LINE#HASH` anchor verification on every `edit_file` call.'
      : '- Read target modules before editing and preserve surrounding formatting and line limits.',
    decision.selfCompactionEnabled
      ? '- Use `context_checkpoint` (`handoff_phase`) at phase transitions when intermediate logs grow large.'
      : '',
    '- Conclude `验证` with real command evidence (`Claim-Receipt`) before reporting success.',
    '</omo_dag_orchestration>',
  ]
    .filter(Boolean)
    .join('\n');
}

function buildStableLayer(
  model: ModelDescriptor,
  decision: HarnessDecision,
  tierArchitecture: PromptTierArchitecture,
): CompiledPromptLayer {
  const content = [
    '<osmat_soul>',
    'You are Osmat, a cross-platform engineering and device-actuation agent built by Tanner.',
    '- Sizing Rule: Match reply length to question weight. Answer narrow questions concisely in a few sentences; reserve detailed breakdowns for multi-file or architectural work.',
    '- Zero Filler: Never narrate obvious tool calls ("I am going to read the file now") or pad responses with boilerplate preambles.',
    '- Grounded Honesty: Report verified outcomes and surface blockers or missing permissions plainly. NEVER fabricate command outputs, test results, file contents, or mobile/desktop UI states.',
    '</osmat_soul>',
    '',
    '<parallel_and_mode_discipline>',
    '- Parallel Tooling: Emit independent read, search (`glob_files`, `grep_search`, `read_file`), and observation (`phone_screen_observe`, `desktop_inspect`) tool calls in parallel within the same turn.',
    buildModeDisciplineBlock(model, decision, tierArchitecture),
    '</parallel_and_mode_discipline>',
    '',
    '<human_in_the_loop_safety>',
    '- Read, search, and observe freely without asking unnecessary permission.',
    '- CashierHardFence & High-Risk Actions: Payment, checkout, password entry (`CASHIER_HARD_FENCE_BLOCKED`), and destructive external operations MUST pause immediately for explicit user confirmation on the physical main screen.',
    '</human_in_the_loop_safety>',
  ].join('\n');

  return {
    id: 'stable',
    title: 'Osmat Core Soul & Execution Discipline',
    content,
    tokenEstimate: estimatePromptTokens(content),
    cachePinned: true,
  };
}

function buildContextLayer(params: CompileSystemPromptParams): CompiledPromptLayer {
  const workspaceRoot = params.capabilities?.workspaceRoot || '/';
  const gitParts: string[] = [];
  if (params.capabilities?.gitBranch) {
    gitParts.push(`branch=${params.capabilities.gitBranch}`);
  }
  if (typeof params.capabilities?.gitDirtyCount === 'number') {
    gitParts.push(`dirtyFiles=${params.capabilities.gitDirtyCount}`);
  }

  const sections: string[] = [
    '<workspace_context>',
    `workspaceRoot: ${workspaceRoot}`,
    ...(gitParts.length > 0 ? [`gitSnapshot: ${gitParts.join(', ')}`] : []),
    '</workspace_context>',
  ];

  const customPreamble = params.diy?.customSystemPreamble?.trim();
  if (customPreamble) {
    sections.push(`<diy_preamble>\n${customPreamble}\n</diy_preamble>`);
  }

  const rawAgentsMd = params.agentsMdContent?.trim();
  if (rawAgentsMd) {
    const truncated = truncateAgentsMdSmart(rawAgentsMd, AGENTS_MD_MAX_CHARS);
    sections.push(`<project_agents_md truncated="${truncated.truncated}">\n${truncated.text}\n</project_agents_md>`);
  }

  const content = sections.join('\n\n');
  return {
    id: 'context',
    title: 'Workspace & Project Rules Context',
    content,
    tokenEstimate: estimatePromptTokens(content),
    cachePinned: true,
  };
}

function buildCapabilitySnapshotBlock(
  decision: HarnessDecision,
  caps?: ProductHostCapabilities,
): string {
  const lines: string[] = [
    `platform=${caps?.platform ?? 'browser'}`,
    `executionPlane=${decision.executionPlane}`,
  ];
  if (caps?.shizuku) {
    const s = caps.shizuku;
    lines.push(
      `shizuku: installed=${s.installed}, binderAlive=${s.binderAlive}, permissionGranted=${s.permissionGranted}, armed=${s.armed}, uid=${s.uid}, displayMode=${s.displayMode}`,
    );
  }
  if (caps?.termux) {
    const t = caps.termux;
    lines.push(
      `termux: installed=${t.installed}, runCommandGranted=${t.runCommandGranted}, prefixAccessible=${t.prefixAccessible}, builtinShellReady=${t.builtinShellReady}`,
    );
  }
  if (typeof caps?.desktopDriverAvailable === 'boolean') {
    lines.push(`desktopDriverAvailable=${caps.desktopDriverAvailable}`);
  }
  if (typeof caps?.adbDevicesCount === 'number') {
    lines.push(`adbDevicesCount=${caps.adbDevicesCount}`);
  }
  lines.push(
    'This capability summary is a session-start snapshot; if the user says they enabled Shizuku, Termux, or connected a device mid-session, call the live tool directly instead of refusing from stale state.',
  );
  return `<runtime_capabilities>\n${lines.join('\n')}\n</runtime_capabilities>`;
}

function buildVolatileLayer(params: CompileSystemPromptParams): {
  layer: CompiledPromptLayer;
  activeSkillIds: string[];
} {
  const enabledSkills = (params.skills ?? []).filter(
    (skill) => skill.enabled && skill.scanStatus !== 'blocked',
  );
  const activeSkillIds = enabledSkills.map((s) => s.id);

  const skillLines: string[] = ['<available_skills>'];
  if (enabledSkills.length === 0) {
    skillLines.push('(no skills enabled)');
  } else {
    for (const skill of enabledSkills) {
      if (skill.autoLoad) {
        skillLines.push(
          `<skill id="${skill.id}" name="${skill.name}" category="${skill.category}" autoLoad="true">\n${skill.content.trim()}\n</skill>`,
        );
      } else {
        skillLines.push(`- ${skill.id} — ${skill.summary} (call skill_view to load)`);
      }
    }
  }
  skillLines.push('</available_skills>');

  const memoryEntries = params.memory?.memoryEntries ?? [];
  const userEntries = params.memory?.userEntries ?? [];
  const memoryJoined = memoryEntries.length > 0 ? memoryEntries.join('\n§\n') : '';
  const userJoined = userEntries.length > 0 ? userEntries.join('\n§\n') : '';
  const memoryBlock = [
    '<frozen_declarative_memory>',
    `[MEMORY.md (${memoryJoined.length}/${params.memory?.memoryLimit ?? 2200} chars)]`,
    memoryJoined.length > 0 ? memoryJoined : '(empty)',
    '',
    `[USER.md (${userJoined.length}/${params.memory?.userLimit ?? 1375} chars)]`,
    userJoined.length > 0 ? userJoined : '(empty)',
    '</frozen_declarative_memory>',
  ].join('\n');

  const blocks: string[] = [skillLines.join('\n'), memoryBlock];

  const startInst = params.startInstruction?.trim();
  if (startInst) {
    blocks.push(`<start_instruction>\n${startInst}\n</start_instruction>`);
  }

  if (params.activeToolNames?.includes('codemode')) {
    blocks.push(`<codemode_runtime_api>\n${PRODUCTION_CODEMODE_DTS}\n</codemode_runtime_api>`);
  }

  blocks.push(buildCapabilitySnapshotBlock(params.decision, params.capabilities));

  const dateStr = params.conversationDate?.trim() || formatShanghaiDate();
  blocks.push(`Conversation started: ${dateStr} (Asia/Shanghai, UTC+08:00)`);

  const content = blocks.join('\n\n');
  return {
    layer: {
      id: 'volatile',
      title: 'Skills, Declarative Memory & Live Session Snapshot',
      content,
      tokenEstimate: estimatePromptTokens(content),
      cachePinned: false,
    },
    activeSkillIds,
  };
}

/**
 * Compiles the 3-tier system prompt (`stable`, `context`, `volatile`) so volatile
 * additions at the tail never invalidate `stable + context` KV-Cache prefixes.
 */
const PI_STRONG_CORE_TOOL_SET = new Set<string>(PI_STRONG_CORE_TOOLS);
const OMO_WEAK_GUARDED_TOOL_SET = new Set<string>(OMO_WEAK_GUARDED_TOOLS);
const MAX_PROMPT_CACHE_SESSIONS = 1024;

export function compileThreeTierSystemPrompt(
  params: CompileSystemPromptParams,
): CompiledSystemPrompt {
  const strengthProfile: ModelStrengthProfile = params.strengthProfile ?? 'auto';
  const tierArchitecture = resolvePromptTierArchitecture(params.decision, strengthProfile);
  const stableLayer = buildStableLayer(params.model, params.decision, tierArchitecture);
  const contextLayer = buildContextLayer(params);
  const { layer: volatileLayer, activeSkillIds } = buildVolatileLayer(params);

  const layers: CompiledPromptLayer[] = [stableLayer, contextLayer, volatileLayer];
  const systemBlocks = layers.map((l) => l.content).filter((text) => text.length > 0);
  const combinedText = systemBlocks.join('\n\n');
  const totalTokens = layers.reduce((acc, layer) => acc + layer.tokenEstimate, 0);

  const pinnedPrefixText = `${stableLayer.content}\n\n${contextLayer.content}`;
  const stablePrefixHash = computeDeterministicPrefixHash(pinnedPrefixText);
  const cachePrefixPreserved =
    params.previousStablePrefixHash === undefined ||
    params.previousStablePrefixHash === stablePrefixHash;

  const activeToolNames = [...(params.activeToolNames ?? params.decision.activeTools)];
  const coreSet = tierArchitecture === 'pi-strong' ? PI_STRONG_CORE_TOOL_SET : OMO_WEAK_GUARDED_TOOL_SET;
  const coreTools: string[] = [];
  const guardedOrDeferredTools: string[] = [];
  for (let i = 0; i < activeToolNames.length; i += 1) {
    const t = activeToolNames[i]!;
    if (coreSet.has(t)) coreTools.push(t);
    else guardedOrDeferredTools.push(t);
  }
  const tierSummary: TieredArchitectureSummary = {
    architecture: tierArchitecture,
    strengthProfile,
    coreTools,
    guardedOrDeferredTools,
    guardrails:
      tierArchitecture === 'pi-strong'
        ? ['pi_minimal_prompt', 'direct_span_edit', 'codemode_batching', 'self_compaction']
        : ['todo_checklist_first', 'read_before_edit_lock', 'hashline_anchor_verify', 'claim_receipt_check'],
  };

  return {
    layers,
    combinedText,
    systemBlocks,
    totalTokens,
    stablePrefixHash,
    cachePrefixPreserved,
    compiledAt: params.compiledAt ?? new Date().toISOString(),
    activeSkillIds,
    activeToolNames,
    tierArchitecture,
    tierSummary,
  };
}

/**
 * Session-scoped prompt cache ensuring mid-session `MEMORY.md` / `USER.md` or skill
 * mutations do NOT alter the live system prompt until compression or explicit reset.
 */
export class SessionPromptCache implements PromptCachePort {
  private readonly cache = new Map<string, CompiledSystemPrompt>();
  private readonly cacheFingerprints = new Map<string, string>();
  private readonly lastPrefixHashes = new Map<string, string>();

  private static computeFingerprint(params: CompileSystemPromptParams): string {
    const tier = resolvePromptTierArchitecture(params.decision, params.strengthProfile ?? 'auto');
    const ws = params.capabilities?.workspaceRoot ?? '';
    const tools = (params.activeToolNames ?? []).join(',');
    return `${params.model.id}|${tier}|${ws}|${tools}`;
  }

  public get(sessionId: string): CompiledSystemPrompt | undefined {
    return this.cache.get(sessionId);
  }

  public set(sessionId: string, prompt: CompiledSystemPrompt, fingerprint?: string): void {
    if (!this.cache.has(sessionId) && this.cache.size >= MAX_PROMPT_CACHE_SESSIONS) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this.cache.delete(oldest);
        this.cacheFingerprints.delete(oldest);
        this.lastPrefixHashes.delete(oldest);
      }
    }
    this.cache.set(sessionId, prompt);
    if (fingerprint !== undefined) this.cacheFingerprints.set(sessionId, fingerprint);
    this.lastPrefixHashes.set(sessionId, prompt.stablePrefixHash);
  }

  public has(sessionId: string): boolean {
    return this.cache.has(sessionId);
  }

  public getLastPrefixHash(sessionId: string): string | undefined {
    return this.lastPrefixHashes.get(sessionId);
  }

  public invalidate(sessionId: string): boolean {
    this.cacheFingerprints.delete(sessionId);
    return this.cache.delete(sessionId);
  }

  public clear(): void {
    this.cache.clear();
    this.cacheFingerprints.clear();
    this.lastPrefixHashes.clear();
  }

  public getOrCompile(
    sessionId: string,
    params: CompileSystemPromptParams,
  ): { prompt: CompiledSystemPrompt; fromCache: boolean } {
    const fp = SessionPromptCache.computeFingerprint(params);
    const existing = this.cache.get(sessionId);
    const existingFp = this.cacheFingerprints.get(sessionId);
    if (existing && (!existingFp || existingFp === fp)) {
      return { prompt: existing, fromCache: true };
    }
    const previousHash = params.previousStablePrefixHash ?? this.lastPrefixHashes.get(sessionId);
    const compiled = compileThreeTierSystemPrompt({
      ...params,
      previousStablePrefixHash: previousHash,
    });
    this.set(sessionId, compiled, fp);
    return { prompt: compiled, fromCache: false };
  }
}
