import type {
  CompiledPromptLayer,
  CompiledPromptToolDescriptor,
  CompiledSystemPrompt,
  DeclarativeMemoryState,
  FrozenMemorySnapshot,
  FrozenRuntimeSnapshot,
  HarnessDecision,
  ModelDescriptor,
  ModelStrengthProfile,
  OsmatDiyProfile,
  PermissionPolicy,
  ProductHostCapabilities,
  PromptCachePort,
  PromptTierArchitecture,
  SkillDocument,
  TieredArchitectureSummary,
  WireToolSchema,
} from '@osmat/protocol';
import { estimateToolSchemasTokens } from './agent-context.js';
import { computeDeterministicPrefixHash } from './prefix-hash.js';
import { PI_STRONG_CORE_TOOLS } from './adaptive-router.js';
import { buildPlanModeInstructionBlock } from './plan-mode-prompt.js';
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
  toolSchemas?: readonly WireToolSchema[];
  deferredToolNames?: string[];
  registeredTools?: CompiledPromptToolDescriptor[];
  strengthProfile?: ModelStrengthProfile;
  permissionPolicy?: PermissionPolicy;
  conversationDate?: string;
  previousStablePrefixHash?: string;
  compiledAt?: string;
  frozenRuntimeSnapshot?: FrozenRuntimeSnapshot;
}

export { PI_STRONG_CORE_TOOLS };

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

export { computeDeterministicPrefixHash };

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

  const prefix = `\n<!-- [AGENTS.md smart-truncated: omitted ${middle.length} chars between head 70% (${headLen}) and tail 20% (${tailLen}). `;
  const suffix = '. Call read_file("AGENTS.md", { offsetLine, limitLines }) if needed.] -->\n';
  const budget = maxChars - headLen - tailLen;
  const room = budget - prefix.length - suffix.length;
  const notice = room < 1
    ? '\n…\n'.slice(0, budget)
    : prefix + (headingSummary.length <= room ? headingSummary : headingSummary.slice(0, room - 1) + '…') + suffix;

  return {
    text: `${head}${notice}${tail}`,
    truncated: true,
    omittedHeadings,
  };
}

function buildModeDisciplineBlock(
  model: ModelDescriptor,
  decision: HarnessDecision,
): string {
  const isClaudeFamily = /claude/i.test(model.id) || /anthropic/i.test(model.provider);
  const familyLabel = isClaudeFamily ? 'claude-family' : model.provider || 'general';
  if (decision.resolvedMode !== 'omo-dag') {
    return [
      `<omo_weak_model_guardrails model="${model.id}" family="${familyLabel}">`,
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
    `<omo_dag_orchestration model="${model.id}" family="${familyLabel}">`,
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
  const content = tierArchitecture === 'pi-strong' ? [
    `<osmat model="${model.id}">`,
    'You are Osmat. You have a workspace, shell and local memory. tool_search exposes installed tools, including search, skills, device controls and delegation.',
    'context_checkpoint can inspect usage, recall original messages or compact completed work with a summary. Payment and credential screens require the owner.',
    '</osmat>',
  ].join('\n') : [
    '<osmat_soul>',
    'You are Osmat, a cross-platform engineering and device-actuation agent built by Tanner.',
    '- Sizing Rule: Match reply length to question weight. Answer narrow questions concisely in a few sentences; reserve detailed breakdowns for multi-file or architectural work.',
    '- Zero Filler: Never narrate obvious tool calls ("I am going to read the file now") or pad responses with boilerplate preambles.',
    '- Grounded Honesty: Report verified outcomes and surface blockers or missing permissions plainly. NEVER fabricate command outputs, test results, file contents, or mobile/desktop UI states.',
    '</osmat_soul>',
    '',
    '<parallel_and_mode_discipline>',
    '- Parallel Tooling: Emit independent read, search (`glob_files`, `grep_search`, `read_file`), and observation (`phone_screen_observe`, `desktop_inspect`) tool calls in parallel within the same turn.',
    buildModeDisciplineBlock(model, decision),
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
  const gitBranch = params.capabilities?.gitBranch;

  const sections: string[] = [
    '<workspace_context>',
    `workspaceRoot: ${workspaceRoot}`,
    ...(gitBranch ? [`gitSnapshot: branch=${gitBranch}`] : []),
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
  runtimeSnapshot: FrozenRuntimeSnapshot,
  caps?: ProductHostCapabilities,
): string {
  const isLegacySnapshot = runtimeSnapshot.platform === undefined;
  const platform = runtimeSnapshot.platform ?? caps?.platform ?? 'browser';
  const shizuku = isLegacySnapshot ? (runtimeSnapshot.shizuku ?? caps?.shizuku) : runtimeSnapshot.shizuku;
  const termux = isLegacySnapshot ? (runtimeSnapshot.termux ?? caps?.termux) : runtimeSnapshot.termux;
  const desktopDriverAvailable = isLegacySnapshot
    ? (runtimeSnapshot.desktopDriverAvailable ?? caps?.desktopDriverAvailable)
    : runtimeSnapshot.desktopDriverAvailable;
  const adbDevicesCount = isLegacySnapshot
    ? (runtimeSnapshot.adbDevicesCount ?? caps?.adbDevicesCount)
    : runtimeSnapshot.adbDevicesCount;

  const lines: string[] = [
    `platform=${platform}`,
    `executionPlane=${runtimeSnapshot.executionPlane}`,
    `activeGuards=${runtimeSnapshot.enabledGuards.join(',') || 'none'}`,
  ];
  if (typeof runtimeSnapshot.gitDirtyCount === 'number') {
    lines.push(`gitDirtyFiles=${runtimeSnapshot.gitDirtyCount}`);
  }
  if (shizuku) {
    lines.push(
      `shizuku: installed=${shizuku.installed}, binderAlive=${shizuku.binderAlive}, permissionGranted=${shizuku.permissionGranted}, armed=${shizuku.armed}, uid=${shizuku.uid}, displayMode=${shizuku.displayMode}`,
    );
  }
  if (termux) {
    lines.push(
      `termux: installed=${termux.installed}, runCommandGranted=${termux.runCommandGranted}, prefixAccessible=${termux.prefixAccessible}, builtinShellReady=${termux.builtinShellReady}`,
    );
  }
  if (typeof desktopDriverAvailable === 'boolean') {
    lines.push(`desktopDriverAvailable=${desktopDriverAvailable}`);
  }
  if (typeof adbDevicesCount === 'number') {
    lines.push(`adbDevicesCount=${adbDevicesCount}`);
  }
  lines.push(
    'This capability summary is a session-start snapshot; if the user says they enabled Shizuku, Termux, or connected a device mid-session, call the live tool directly instead of refusing from stale state.',
  );
  return `<runtime_capabilities>\n${lines.join('\n')}\n</runtime_capabilities>`;
}

function snapshotFrozenMemory(
  memory?: Partial<DeclarativeMemoryState> | FrozenMemorySnapshot,
): FrozenMemorySnapshot {
  return {
    memoryEntries: [...(memory?.memoryEntries ?? [])],
    userEntries: [...(memory?.userEntries ?? [])],
    memoryLimit: memory?.memoryLimit ?? 2200,
    userLimit: memory?.userLimit ?? 1375,
  };
}

function snapshotFrozenRuntime(
  decision: HarnessDecision,
  caps?: ProductHostCapabilities,
  existing?: FrozenRuntimeSnapshot,
): FrozenRuntimeSnapshot {
  if (existing) {
    return {
      ...(existing.platform !== undefined ? { platform: existing.platform } : {}),
      executionPlane: decision.executionPlane,
      enabledGuards: [...existing.enabledGuards],
      ...(typeof existing.gitDirtyCount === 'number' ? { gitDirtyCount: existing.gitDirtyCount } : {}),
      ...(existing.shizuku ? { shizuku: { ...existing.shizuku } } : {}),
      ...(existing.termux ? { termux: { ...existing.termux } } : {}),
      ...(typeof existing.desktopDriverAvailable === 'boolean' ? { desktopDriverAvailable: existing.desktopDriverAvailable } : {}),
      ...(typeof existing.adbDevicesCount === 'number' ? { adbDevicesCount: existing.adbDevicesCount } : {}),
    };
  }
  return {
    platform: caps?.platform ?? 'browser',
    executionPlane: decision.executionPlane,
    enabledGuards: [...decision.enabledGuards],
    ...(typeof caps?.gitDirtyCount === 'number' ? { gitDirtyCount: caps.gitDirtyCount } : {}),
    ...(caps?.shizuku ? { shizuku: { ...caps.shizuku } } : {}),
    ...(caps?.termux ? { termux: { ...caps.termux } } : {}),
    ...(typeof caps?.desktopDriverAvailable === 'boolean' ? { desktopDriverAvailable: caps.desktopDriverAvailable } : {}),
    ...(typeof caps?.adbDevicesCount === 'number' ? { adbDevicesCount: caps.adbDevicesCount } : {}),
  };
}

function buildVolatileLayer(
  params: CompileSystemPromptParams,
  frozenMemorySnapshot: FrozenMemorySnapshot,
  frozenRuntimeSnapshot: FrozenRuntimeSnapshot,
): {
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

  const { memoryEntries, userEntries, memoryLimit, userLimit } = frozenMemorySnapshot;
  const memoryJoined = memoryEntries.length > 0 ? memoryEntries.join('\n§\n') : '';
  const userJoined = userEntries.length > 0 ? userEntries.join('\n§\n') : '';
  const memoryBlock = [
    '<frozen_declarative_memory>',
    `[MEMORY.md (${memoryJoined.length}/${memoryLimit} chars)]`,
    memoryJoined.length > 0 ? memoryJoined : '(empty)',
    '',
    `[USER.md (${userJoined.length}/${userLimit} chars)]`,
    userJoined.length > 0 ? userJoined : '(empty)',
    '</frozen_declarative_memory>',
  ].join('\n');

  const blocks: string[] = [skillLines.join('\n'), memoryBlock];

  const startInst = params.startInstruction?.trim();
  if (startInst) {
    blocks.push(`<start_instruction>\n${startInst}\n</start_instruction>`);
  }

  const planModeBlock = buildPlanModeInstructionBlock(params.permissionPolicy);
  if (planModeBlock) blocks.push(planModeBlock);

  if (params.decision.resolvedMode !== 'pi-sovereign' && params.activeToolNames?.includes('codemode')) {
    blocks.push(`<codemode_runtime_api>\n${PRODUCTION_CODEMODE_DTS}\n</codemode_runtime_api>`);
  }

  blocks.push(buildCapabilitySnapshotBlock(frozenRuntimeSnapshot, params.capabilities));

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
const DEFAULT_MAX_BRANCHES_PER_SESSION = 16;
const DEFAULT_BRANCH_KEY = '__default__';

export function compileThreeTierSystemPrompt(
  params: CompileSystemPromptParams,
): CompiledSystemPrompt {
  const strengthProfile: ModelStrengthProfile = params.strengthProfile ?? 'auto';
  const tierArchitecture = resolvePromptTierArchitecture(params.decision, strengthProfile);
  const stableLayer = buildStableLayer(params.model, params.decision, tierArchitecture);
  const contextLayer = buildContextLayer(params);
  const frozenMemorySnapshot = snapshotFrozenMemory(params.memory);
  const frozenRuntimeSnapshot = snapshotFrozenRuntime(
    params.decision,
    params.capabilities,
    params.frozenRuntimeSnapshot,
  );
  const { layer: volatileLayer, activeSkillIds } = buildVolatileLayer(
    params,
    frozenMemorySnapshot,
    frozenRuntimeSnapshot,
  );

  const layers: CompiledPromptLayer[] = [stableLayer, contextLayer, volatileLayer];
  const systemBlocks = layers.map((l) => l.content).filter((text) => text.length > 0);
  const combinedText = systemBlocks.join('\n\n');
  const totalTokens = layers.reduce((acc, layer) => acc + layer.tokenEstimate, 0);
  const toolSchemaTokens = estimateToolSchemasTokens(params.toolSchemas);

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
    toolSchemaTokens,
    stablePrefixHash,
    cachePrefixPreserved,
    compiledAt: params.compiledAt ?? new Date().toISOString(),
    activeSkillIds,
    activeToolNames,
    ...(params.deferredToolNames ? { deferredToolNames: params.deferredToolNames } : {}),
    ...(params.registeredTools ? { registeredTools: params.registeredTools } : {}),
    tierArchitecture,
    tierSummary,
    frozenMemorySnapshot,
    frozenRuntimeSnapshot,
  };
}

function computeActiveSkillsFingerprint(skills?: readonly SkillDocument[]): string {
  if (!skills || skills.length === 0) return '';
  const active = skills
    .filter((skill) => skill.enabled && skill.scanStatus !== 'blocked')
    .map((skill) => [
      skill.id,
      skill.autoLoad ? 1 : 0,
      skill.updatedAt,
      computeDeterministicPrefixHash(`${skill.name}\n${skill.summary}\n${skill.content.trim()}`),
    ])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return computeDeterministicPrefixHash(JSON.stringify(active));
}

function computeToolSchemasFingerprint(
  toolSchemas?: readonly WireToolSchema[],
  registeredTools?: readonly CompiledPromptToolDescriptor[],
): string {
  const schemaEntries = toolSchemas?.length
    ? toolSchemas
        .map((tool) => {
          const props = tool.inputSchema?.properties;
          const enumEntries: Array<[string, string[]]> = [];
          if (props && typeof props === 'object') {
            const keys = Object.keys(props).sort();
            for (let i = 0; i < keys.length; i += 1) {
              const key = keys[i]!;
              const rawProp = props[key];
              if (rawProp && typeof rawProp === 'object' && !Array.isArray(rawProp)) {
                const rawEnum = (rawProp as Record<string, unknown>).enum;
                if (Array.isArray(rawEnum)) {
                  enumEntries.push([key, rawEnum.map(String)]);
                }
              }
            }
          }
          return [tool.name, tool.description.trim(), enumEntries] as const;
        })
        .sort((a, b) => a[0].localeCompare(b[0]))
    : [];
  const registeredEntries = registeredTools?.length
    ? registeredTools
        .map((tool) => [tool.name, tool.description.trim()] as const)
        .sort((a, b) => a[0].localeCompare(b[0]))
    : [];
  if (schemaEntries.length === 0 && registeredEntries.length === 0) return '';
  return computeDeterministicPrefixHash(JSON.stringify([schemaEntries, registeredEntries]));
}

export function computePromptConfigurationHash(params: CompileSystemPromptParams): string {
  const { model, decision, capabilities } = params;
  const activeSkillsFingerprint = computeActiveSkillsFingerprint(params.skills);
  const toolSchemasFingerprint = computeToolSchemasFingerprint(params.toolSchemas, params.registeredTools);
  return computeDeterministicPrefixHash(JSON.stringify([
    model.id, model.provider, decision.resolvedMode, decision.executionPlane, params.strengthProfile ?? 'auto',
    decision.hashlineEnabled, decision.selfCompactionEnabled,
    capabilities?.platform, capabilities?.workspaceRoot, capabilities?.gitBranch,
    params.agentsMdContent?.trim(), params.diy?.customSystemPreamble?.trim(), params.startInstruction?.trim(),
    params.activeToolNames ?? decision.activeTools, params.permissionPolicy === 'plan' ? 'plan' : '', params.conversationDate, activeSkillsFingerprint,
    toolSchemasFingerprint,
  ]));
}

export function peekSessionPromptCache(
  cache: PromptCachePort,
  sessionId: string,
  params: CompileSystemPromptParams,
  branchKey?: string,
): { configurationHash: string; prompt?: CompiledSystemPrompt; fromCache: boolean } {
  const configurationHash = computePromptConfigurationHash(params);
  const cached = cache.get(sessionId, branchKey);
  if (cached?.configurationHash === configurationHash) {
    return { configurationHash, prompt: cached, fromCache: true };
  }
  return { configurationHash, fromCache: false };
}

function compileForSessionCache(
  cache: PromptCachePort,
  sessionId: string,
  params: CompileSystemPromptParams,
  configurationHash: string,
  branchKey?: string,
): CompiledSystemPrompt {
  const cached = cache.get(sessionId, branchKey);
  const memory = cached?.frozenMemorySnapshot
    ? snapshotFrozenMemory(cached.frozenMemorySnapshot)
    : params.memory;
  const frozenRuntimeSnapshot = cached?.frozenRuntimeSnapshot
    ? snapshotFrozenRuntime(params.decision, params.capabilities, cached.frozenRuntimeSnapshot)
    : params.frozenRuntimeSnapshot;
  const prompt = compileThreeTierSystemPrompt({
    ...params,
    registeredTools: undefined,
    memory,
    frozenRuntimeSnapshot,
    previousStablePrefixHash: params.previousStablePrefixHash ?? cache.getLastPrefixHash?.(sessionId, branchKey),
  });
  prompt.configurationHash = configurationHash;
  return prompt;
}

export function previewSessionPrompt(
  cache: PromptCachePort,
  sessionId: string,
  params: CompileSystemPromptParams,
  branchKey?: string,
  options?: { forceRecompile?: boolean },
): { prompt: CompiledSystemPrompt; fromCache: boolean } {
  const peeked = peekSessionPromptCache(cache, sessionId, params, branchKey);
  if (!options?.forceRecompile && peeked.fromCache && peeked.prompt) return { prompt: peeked.prompt, fromCache: true };
  const prompt = compileForSessionCache(cache, sessionId, params, peeked.configurationHash, branchKey);
  return { prompt, fromCache: false };
}

// Memory and runtime snapshot stay session-frozen until compaction or explicit refresh; active skills & branch are hashed.
export function getOrCompileSessionPrompt(
  cache: PromptCachePort,
  sessionId: string,
  params: CompileSystemPromptParams,
  branchKey?: string,
) {
  const peeked = peekSessionPromptCache(cache, sessionId, params, branchKey);
  if (peeked.fromCache && peeked.prompt) return { prompt: peeked.prompt, fromCache: true };
  const prompt = compileForSessionCache(cache, sessionId, params, peeked.configurationHash, branchKey);
  cache.set(sessionId, prompt, branchKey);
  return { prompt, fromCache: false };
}

/**
 * Branch-lineage-aware session prompt cache ensuring mid-session `MEMORY.md` / `USER.md` or skill
 * mutations do NOT alter the live system prompt until compression or explicit reset, while keeping
 * sibling branches isolated in bounded per-session LRU slots.
 */
export class SessionPromptCache implements PromptCachePort {
  private readonly cache = new Map<string, Map<string, CompiledSystemPrompt>>();
  private readonly lastPrefixHashes = new Map<string, Map<string, string>>();
  private readonly sessionLastPrefixHashes = new Map<string, string>();
  private readonly maxBranchesPerSession: number;

  constructor(options?: { maxBranchesPerSession?: number }) {
    const rawCap = options?.maxBranchesPerSession ?? DEFAULT_MAX_BRANCHES_PER_SESSION;
    this.maxBranchesPerSession = Math.max(1, Math.floor(Number.isFinite(rawCap) ? rawCap : DEFAULT_MAX_BRANCHES_PER_SESSION));
  }

  private normalizeBranchKey(branchKey?: string): string {
    const trimmed = branchKey?.trim();
    return trimmed ? trimmed : DEFAULT_BRANCH_KEY;
  }

  private touchSession(sessionId: string, branchMap: Map<string, CompiledSystemPrompt>): void {
    this.cache.delete(sessionId);
    this.cache.set(sessionId, branchMap);
  }

  private evictOverflowBranches(sessionId: string, branchMap: Map<string, CompiledSystemPrompt>): void {
    const prefixMap = this.lastPrefixHashes.get(sessionId);
    while (branchMap.size > this.maxBranchesPerSession) {
      const oldestKey = branchMap.keys().next().value;
      if (oldestKey === undefined) break;
      branchMap.delete(oldestKey);
      prefixMap?.delete(oldestKey);
    }
  }

  public get(sessionId: string, branchKey?: string): CompiledSystemPrompt | undefined {
    const branchMap = this.cache.get(sessionId);
    if (!branchMap || branchMap.size === 0) return undefined;
    if (branchKey !== undefined) {
      const key = this.normalizeBranchKey(branchKey);
      const found = branchMap.get(key);
      if (!found) return undefined;
      branchMap.delete(key);
      branchMap.set(key, found);
      this.touchSession(sessionId, branchMap);
      return found;
    }
    const defaultPrompt = branchMap.get(DEFAULT_BRANCH_KEY);
    if (defaultPrompt) return defaultPrompt;
    let latest: CompiledSystemPrompt | undefined;
    for (const prompt of branchMap.values()) latest = prompt;
    return latest;
  }

  public set(sessionId: string, prompt: CompiledSystemPrompt, branchKey?: string): void {
    let branchMap = this.cache.get(sessionId);
    if (!branchMap) {
      if (this.cache.size >= MAX_PROMPT_CACHE_SESSIONS) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) {
          this.cache.delete(oldest);
          this.lastPrefixHashes.delete(oldest);
          this.sessionLastPrefixHashes.delete(oldest);
        }
      }
      branchMap = new Map<string, CompiledSystemPrompt>();
      this.cache.set(sessionId, branchMap);
    } else {
      this.touchSession(sessionId, branchMap);
    }
    const key = this.normalizeBranchKey(branchKey);
    branchMap.delete(key);
    branchMap.set(key, prompt);
    let prefixMap = this.lastPrefixHashes.get(sessionId);
    if (!prefixMap) {
      prefixMap = new Map<string, string>();
      this.lastPrefixHashes.set(sessionId, prefixMap);
    }
    prefixMap.set(key, prompt.stablePrefixHash);
    this.sessionLastPrefixHashes.set(sessionId, prompt.stablePrefixHash);
    this.evictOverflowBranches(sessionId, branchMap);
  }

  public has(sessionId: string, branchKey?: string): boolean {
    const branchMap = this.cache.get(sessionId);
    if (!branchMap || branchMap.size === 0) return false;
    if (branchKey === undefined) return true;
    return branchMap.has(this.normalizeBranchKey(branchKey));
  }

  public getLastPrefixHash(sessionId: string, branchKey?: string): string | undefined {
    if (branchKey !== undefined) {
      const found = this.lastPrefixHashes.get(sessionId)?.get(this.normalizeBranchKey(branchKey));
      if (found !== undefined) return found;
    }
    return this.sessionLastPrefixHashes.get(sessionId);
  }

  public advanceBranchKey(
    sessionId: string,
    fromBranchKey: string,
    toBranchKey: string,
    opts?: { keepFrom?: boolean },
  ): boolean {
    const fromKey = this.normalizeBranchKey(fromBranchKey);
    const toKey = this.normalizeBranchKey(toBranchKey);
    if (fromKey === toKey) return false;
    const branchMap = this.cache.get(sessionId);
    const existing = branchMap?.get(fromKey);
    if (!branchMap || !existing) return false;
    branchMap.delete(toKey);
    branchMap.set(toKey, existing);
    const prefixMap = this.lastPrefixHashes.get(sessionId);
    const existingPrefix = prefixMap?.get(fromKey) ?? existing.stablePrefixHash;
    if (prefixMap) prefixMap.set(toKey, existingPrefix);
    if (!opts?.keepFrom) {
      branchMap.delete(fromKey);
      prefixMap?.delete(fromKey);
    }
    this.touchSession(sessionId, branchMap);
    this.evictOverflowBranches(sessionId, branchMap);
    return true;
  }

  public invalidate(sessionId: string, branchKey?: string): boolean {
    const branchMap = this.cache.get(sessionId);
    if (!branchMap) return false;
    if (branchKey === undefined) {
      return this.cache.delete(sessionId);
    }
    const deleted = branchMap.delete(this.normalizeBranchKey(branchKey));
    if (branchMap.size === 0) this.cache.delete(sessionId);
    return deleted;
  }

  public invalidateAll(): void {
    this.cache.clear();
  }

  public clear(): void {
    this.cache.clear();
    this.lastPrefixHashes.clear();
    this.sessionLastPrefixHashes.clear();
  }

  public peek(
    sessionId: string,
    params: CompileSystemPromptParams,
    branchKey?: string,
  ): { configurationHash: string; prompt?: CompiledSystemPrompt; fromCache: boolean } {
    return peekSessionPromptCache(this, sessionId, params, branchKey);
  }

  public getOrCompile(
    sessionId: string,
    params: CompileSystemPromptParams,
    branchKey?: string,
  ): { prompt: CompiledSystemPrompt; fromCache: boolean } {
    return getOrCompileSessionPrompt(this, sessionId, params, branchKey);
  }
}
