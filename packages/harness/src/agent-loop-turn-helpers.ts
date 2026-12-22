import type {
  DeclarativeMemoryStorePort,
  ExtendedHostToolHandlers,
  HarnessDecision,
  LiveAgentLoopOptions,
  PermissionPolicy,
  SessionTreeEntry,
  SkillsRegistryPort,
  TodoChecklistItem,
  WireConversationMessage,
  WireToolCall,
  WireToolSchema,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  evaluateToolApprovalRequirement,
  resolveEffectiveLeafId,
  validateToolCallArguments,
} from './agent-loop-helpers.js';
import { buildHarnessToolSchemas, dispatchWorkspaceOrCodemodeTool, stableJson } from './agent-tools.js';
import { verifyClaimReceipt } from './omo-guards.js';
import { buildPiSystemDelta, projectSessionBranch, sessionBranch } from './pi-sovereign.js';
import { buildToolSearchSchema } from './production-tool-schemas.js';

/**
 * Osmat Agent Loop Turn Helpers (`agent-loop-turn-helpers.ts`).
 * Extracted from `agent-loop.ts` for strict single-file hygiene:
 * - Concurrent read-only tool prefetch segment planner
 * - Post-turn completion guards (`claim-receipt-verifier`, `boulder-todo-continuation`)
 * Author: Tanner
 */

export const CONCURRENT_READONLY_TOOLS = new Set([
  'read_file', 'glob_files', 'grep_search', 'code_outline', 'symbol_search',
  'list_files', 'web_fetch', 'web_search', 'skill_view', 'desktop_inspect',
]);

export type PrefetchedToolOutcome =
  | { ok: true; outcome: Awaited<ReturnType<typeof dispatchWorkspaceOrCodemodeTool>> }
  | { ok: false; error: unknown };

export interface PrefetchedToolEntry {
  startedMs: number;
  stagedReadTokens: Map<string, string>;
  stagedLastKnown: Map<string, string>;
  promise: Promise<PrefetchedToolOutcome>;
}

export type PrefetchedToolMap = Map<number, PrefetchedToolEntry>;

export function planConcurrentReadonlyPrefetch(params: {
  callIdx: number;
  toolCalls: readonly WireToolCall[];
  prefetchedByIndex: PrefetchedToolMap;
  hasCatchAllExtraExecutor: boolean;
  extraToolNames: ReadonlySet<string>;
  toolSchemaMap: ReadonlyMap<string, WireToolSchema>;
  lastCallName: string;
  lastCallSig: string | null;
  lastCallInput: unknown;
  consecutiveRepeats: number;
  decision: HarnessDecision;
  workspace: WorkspaceOperations;
  codemodeRunner: LiveAgentLoopOptions['codemodeRunner'];
  readTokensByPath: Map<string, string>;
  lastKnownContentByPath: Map<string, string>;
  sessionId: string;
  nextCheckpointId: () => string;
  hostHandlers: ExtendedHostToolHandlers;
  memoryStore: DeclarativeMemoryStorePort;
  skillsRegistry: SkillsRegistryPort;
  signal?: AbortSignal;
}): void {
  const { callIdx, toolCalls, prefetchedByIndex, hasCatchAllExtraExecutor, extraToolNames, toolSchemaMap } = params;
  const call = toolCalls[callIdx];
  if (
    !call ||
    prefetchedByIndex.has(callIdx) ||
    hasCatchAllExtraExecutor ||
    extraToolNames.has(call.name) ||
    !toolSchemaMap.has(call.name) ||
    call.parseError ||
    !CONCURRENT_READONLY_TOOLS.has(call.name) ||
    validateToolCallArguments(call, toolSchemaMap.get(call.name))
  ) {
    return;
  }

  let simLastName = params.lastCallName;
  let simLastSig = params.lastCallSig ?? (simLastName ? `${simLastName}:${stableJson(params.lastCallInput)}` : null);
  let simRepeats = params.consecutiveRepeats;
  let segEnd = callIdx;
  while (segEnd < toolCalls.length) {
    const cand = toolCalls[segEnd]!;
    if (
      cand.parseError ||
      extraToolNames.has(cand.name) ||
      !toolSchemaMap.has(cand.name) ||
      !CONCURRENT_READONLY_TOOLS.has(cand.name) ||
      validateToolCallArguments(cand, toolSchemaMap.get(cand.name))
    ) {
      break;
    }
    const candSig = `${cand.name}:${stableJson(cand.input)}`;
    const nextRep = cand.name === simLastName && candSig === simLastSig ? simRepeats + 1 : 1;
    if (nextRep >= 3 && params.decision.enabledGuards.includes('repeat-call-circuit-breaker')) break;
    simLastName = cand.name;
    simLastSig = candSig;
    simRepeats = nextRep;
    segEnd += 1;
  }

  if (segEnd - callIdx >= 2) {
    for (let k = callIdx; k < segEnd; k += 1) {
      const batchCall = toolCalls[k]!;
      const stagedReadTokens = new Map<string, string>();
      const stagedLastKnown = new Map<string, string>();
      prefetchedByIndex.set(k, {
        startedMs: Date.now(),
        stagedReadTokens,
        stagedLastKnown,
        promise: dispatchWorkspaceOrCodemodeTool({
          call: batchCall,
          decision: params.decision,
          workspace: params.workspace,
          codemodeRunner: params.codemodeRunner,
          readTokensByPath: stagedReadTokens,
          lastKnownContentByPath: stagedLastKnown,
          sessionId: params.sessionId,
          nextCheckpointId: params.nextCheckpointId,
          hostHandlers: params.hostHandlers,
          memoryStore: params.memoryStore,
          skillsRegistry: params.skillsRegistry,
          signal: params.signal,
        }).then(
          (outcome): PrefetchedToolOutcome => ({ ok: true, outcome }),
          (error): PrefetchedToolOutcome => ({ ok: false, error }),
        ),
      });
    }
  }
}

export interface PostTurnGuardState {
  receiptNudgeSent: boolean;
  activeRunTodosUpdated: boolean;
  todoContinuationNudgesUsed: number;
  lastIncompleteTodoCount: number;
}

export function evaluatePostTurnCompletionGuards(params: {
  decision: HarnessDecision;
  turn: number;
  maxTurns: number;
  turnText: string;
  entries: SessionTreeEntry[];
  activeLeafId?: string | null;
  assistantEntry: SessionTreeEntry;
  workspaceFilesModified: string[];
  todos: TodoChecklistItem[];
  state: PostTurnGuardState;
  recordGuard: (guardId: string) => void;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  messages: WireConversationMessage[];
}): boolean {
  const { decision, turn, maxTurns, turnText, entries, activeLeafId, assistantEntry, workspaceFilesModified, todos, state, recordGuard, appendEntry, messages } = params;

  if (decision.enabledGuards.includes('claim-receipt-verifier')) {
    const leafId = resolveEffectiveLeafId(entries, activeLeafId);
    const branchEntries = leafId === null ? [] : projectSessionBranch(entries, leafId).activeEntries;
    const receipt = verifyClaimReceipt(turnText, branchEntries);
    assistantEntry.receiptCheck = receipt;
    if (!state.receiptNudgeSent && receipt.claimDetected && !receipt.passed && turn < maxTurns) {
      state.receiptNudgeSent = true;
      recordGuard('claim-receipt-verifier');
      const nudge = workspaceFilesModified.length > 0
        ? `[GUARD:claim-receipt-verifier] Files were modified (${workspaceFilesModified.join(', ')}), but no verification command or readback ran after the last edit. Run a quick verification check before concluding.`
        : `[GUARD:claim-receipt-verifier] ${receipt.message} Run an actual verification command before claiming tests or checks passed.`;
      appendEntry({ kind: 'user', title: 'Claim-Receipt Verification Gate', content: nudge, toolStatus: 'blocked', receiptCheck: receipt });
      messages.push({ role: 'user', content: nudge });
      return true;
    }
  }

  if (decision.enabledGuards.includes('boulder-todo-continuation') && turn < maxTurns) {
    const remaining = todos.filter((t) => t.status === 'pending' || t.status === 'in_progress');
    const hasActiveScope = state.activeRunTodosUpdated || remaining.some((t) => t.status === 'in_progress');
    const madeProgress = state.lastIncompleteTodoCount >= 0 && remaining.length < state.lastIncompleteTodoCount;
    if (madeProgress) state.todoContinuationNudgesUsed = 0;
    if (hasActiveScope && remaining.length > 0 && state.todoContinuationNudgesUsed < 2) {
      state.todoContinuationNudgesUsed += 1;
      state.lastIncompleteTodoCount = remaining.length;
      recordGuard('boulder-todo-continuation');
      const nudge = `[GUARD:boulder-todo-continuation] Unfinished checklist items remain (${remaining.map((t) => `${t.id}: ${t.title}`).join('; ')}). Complete them and update todo_write, or clearly explain any blocker.`;
      appendEntry({ kind: 'user', title: 'Todo Continuation Gate', content: nudge, toolStatus: 'blocked' });
      messages.push({ role: 'user', content: nudge });
      return true;
    }
  }

  return false;
}

export function initializeLoopToolSurface(params: {
  options: LiveAgentLoopOptions;
  decision: HarnessDecision;
  surface: 'desktop' | 'android';
  adbConnected: boolean;
  subagentDepth: number;
  readonlySubagent: boolean;
}): {
  activeTools: WireToolSchema[];
  deferredToolPool: WireToolSchema[];
  toolSchemaMap: Map<string, WireToolSchema>;
  extraToolNames: Set<string>;
  hasCatchAllExtraExecutor: boolean;
} {
  const { options, decision, surface, adbConnected, subagentDepth, readonlySubagent } = params;
  const tiered = options.tieredTools ?? decision.resolvedMode === 'pi-sovereign';
  const baseTools = buildHarnessToolSchemas(decision, {
    tiered, surface, adbConnected, subagentDepth, readonlyOnly: readonlySubagent,
  });
  const rawFullSurfaceTools = tiered && !readonlySubagent
    ? buildHarnessToolSchemas(decision, { surface, adbConnected, subagentDepth })
    : [];
  const fullSurfaceTools = surface === 'android'
    ? rawFullSurfaceTools.filter((s) => s.name !== 'desktop_inspect' && s.name !== 'desktop_act')
    : rawFullSurfaceTools;
  const deferredToolPool: WireToolSchema[] = fullSurfaceTools.filter(
    (s) => !baseTools.some((bt) => bt.name === s.name),
  );
  const builtInNames = new Set([...baseTools, ...deferredToolPool].map(tool => tool.name));
  const extraFiltered = options.extraTools?.length && !readonlySubagent
    ? options.extraTools.filter(tool => !builtInNames.has(tool.name))
    : [];
  const activeTools: WireToolSchema[] = [...baseTools];
  if (tiered && decision.resolvedMode === 'pi-sovereign') deferredToolPool.push(...extraFiltered);
  else activeTools.push(...extraFiltered);
  if (deferredToolPool.length > 0 && !activeTools.some((t) => t.name === 'tool_search')) {
    activeTools.push(buildToolSearchSchema());
  }
  const toolSchemaMap = new Map<string, WireToolSchema>(activeTools.map((t) => [t.name, t]));
  // The session cache can point at a sibling branch. Replay the actual discoveries, even before a checkpoint.
  if (options.priorEntries?.length && deferredToolPool.length && decision.resolvedMode === 'pi-sovereign') {
    const available = new Map(deferredToolPool.map(tool => [tool.name, tool]));
    const restore = (name: string) => {
      const schema = available.get(name);
      if (!schema || toolSchemaMap.has(name)) return;
      activeTools.push(schema);
      toolSchemaMap.set(name, schema);
    };
    const leaf = resolveEffectiveLeafId(options.priorEntries, options.activeLeafId);
    for (const entry of sessionBranch(options.priorEntries, leaf)) {
      if (entry.kind !== 'tool_result' || entry.harnessMode !== 'pi-sovereign' || !entry.toolName || entry.toolStatus === 'blocked') continue;
      if (entry.toolName !== 'tool_search') {
        restore(entry.toolName);
        continue;
      }
      if (entry.isError || !entry.content) continue;
      try {
        const result = JSON.parse(entry.content);
        if (Array.isArray(result?.activated)) for (const tool of result.activated) restore(tool?.name);
      } catch { /* A truncated result cannot establish which tools were found. */ }
    }
  }
  const extraToolNames = new Set(extraFiltered.map(t => t.name));
  const hasCatchAllExtraExecutor = Boolean(options.extraToolExecutor && !options.extraTools?.length && !readonlySubagent);
  return { activeTools, deferredToolPool, toolSchemaMap, extraToolNames, hasCatchAllExtraExecutor };
}

export const DEFAULT_TOOL_SEARCH_LIMIT = 5;

const TOOL_SEARCH_STOPWORDS = new Set([
  'a', 'an', 'the', 'to', 'for', 'of', 'in', 'on', 'by', 'with', 'and', 'or', 'is', 'be', 'from', 'into', 'at',
]);

const TOOL_SEARCH_ALIASES = new Map<string, string>([
  ['webpage', 'web'], ['website', 'web'], ['page', 'web'], ['http', 'web'], ['https', 'web'],
  ['internet', 'web'], ['online', 'web'], ['browser', 'web'], ['browse', 'web'],
  ['link', 'url'], ['download', 'fetch'], ['get', 'fetch'], ['scrape', 'fetch'], ['curl', 'fetch'],
  ['documentation', 'doc'], ['docs', 'doc'],
  ['find', 'search'], ['lookup', 'search'], ['query', 'search'], ['locate', 'search'], ['scan', 'search'],
  ['rg', 'grep'], ['ripgrep', 'grep'], ['regex', 'grep'],
  ['inspect', 'view'], ['show', 'view'], ['open', 'view'], ['load', 'view'], ['read', 'view'],
  ['observe', 'view'], ['see', 'view'], ['check', 'view'],
  ['remove', 'delete'], ['rm', 'delete'], ['unlink', 'delete'], ['erase', 'delete'],
  ['dir', 'list'], ['directory', 'list'], ['folder', 'list'], ['ls', 'list'],
  ['pattern', 'glob'], ['wildcard', 'glob'],
  ['ast', 'outline'], ['structure', 'outline'],
  ['definition', 'symbol'], ['declaration', 'symbol'], ['function', 'symbol'], ['class', 'symbol'],
  ['win', 'desktop'], ['win32', 'desktop'], ['gui', 'desktop'], ['hwnd', 'window'], ['uia', 'desktop'],
  ['click', 'act'], ['tap', 'act'], ['type', 'act'], ['hotkey', 'act'], ['keyboard', 'act'], ['mouse', 'act'],
  ['screenshot', 'capture'],
  ['mobile', 'phone'], ['device', 'phone'], ['start', 'launch'],
  ['music', 'media'], ['audio', 'media'], ['playback', 'media'], ['volume', 'media'],
  ['pause', 'media'], ['play', 'media'], ['song', 'media'],
  ['checklist', 'todo'], ['plan', 'todo'],
  ['playbook', 'skill'], ['workflow', 'skill'],
  ['spawn', 'delegate'], ['child', 'delegate'], ['worker', 'delegate'], ['agent', 'subagent'],
  ['bash', 'shell'], ['terminal', 'shell'], ['cmd', 'command'], ['exec', 'execute'], ['run', 'execute'],
  ['script', 'codemode'], ['sandbox', 'codemode'], ['js', 'codemode'], ['javascript', 'codemode'],
  ['note', 'memory'], ['remember', 'memory'], ['fact', 'memory'],
]);

function stemSearchToken(token: string): string {
  const len = token.length;
  if (len <= 3) return token;
  const last = token.charCodeAt(len - 1);
  if (last === 115) { // 's'
    if (len > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
    if (len > 4 && token.endsWith('sses')) return token.slice(0, -2);
    if (len > 5 && (token.endsWith('ches') || token.endsWith('shes') || token.endsWith('xes'))) {
      return token.slice(0, -2);
    }
    const prev = token.charCodeAt(len - 2);
    if (prev !== 115 && prev !== 117 && prev !== 105) return token.slice(0, -1); // not ss, us, is
    return token;
  }
  if (last === 103 && len > 5 && token.endsWith('ing')) return token.slice(0, -3); // 'g'
  if (last === 100 && len > 4 && token.endsWith('ed')) return token.slice(0, -2); // 'd'
  return token;
}

function normalizeSearchToken(rawToken: string): string {
  const direct = TOOL_SEARCH_ALIASES.get(rawToken);
  if (direct !== undefined) return direct;
  const stemmed = stemSearchToken(rawToken);
  if (stemmed === rawToken) return rawToken;
  return TOOL_SEARCH_ALIASES.get(stemmed) ?? stemmed;
}

function isSearchTokenChar(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || (code >= 0x4e00 && code <= 0x9fff);
}

function splitSearchTokens(text: string): string[] {
  const out: string[] = [];
  const len = text.length;
  let start = -1;
  let hasUpper = false;
  for (let i = 0; i <= len; i += 1) {
    const code = i < len ? text.charCodeAt(i) : 0;
    if (i < len && isSearchTokenChar(code)) {
      const upper = code >= 65 && code <= 90;
      if (start === -1) {
        start = i;
        hasUpper = upper;
      } else if (upper && !hasUpper) {
        out.push(text.slice(start, i));
        start = i;
        hasUpper = true;
      } else if (upper) {
        const prev = text.charCodeAt(i - 1);
        if ((prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57)) {
          out.push(text.slice(start, i).toLowerCase());
          start = i;
        }
      }
    } else if (start !== -1) {
      const slice = text.slice(start, i);
      out.push(hasUpper ? slice.toLowerCase() : slice);
      start = -1;
      hasUpper = false;
    }
  }
  return out;
}

interface IndexedToolTokens {
  nameLower: string;
  descLower: string;
  nameRaw: ReadonlySet<string>;
  nameNorm: ReadonlySet<string>;
  descRaw: ReadonlySet<string>;
  descNorm: ReadonlySet<string>;
}

const TOOL_TOKEN_INDEX_CACHE = new WeakMap<WireToolSchema, IndexedToolTokens>();

function indexToolSchema(schema: WireToolSchema): IndexedToolTokens {
  const cached = TOOL_TOKEN_INDEX_CACHE.get(schema);
  if (cached) return cached;

  const nameRawTokens = splitSearchTokens(schema.name);
  const descRawTokens = splitSearchTokens(schema.description);
  const nameRaw = new Set(nameRawTokens);
  const nameNorm = new Set<string>();
  for (let i = 0; i < nameRawTokens.length; i += 1) {
    nameNorm.add(normalizeSearchToken(nameRawTokens[i]!));
  }
  const descRaw = new Set(descRawTokens);
  const descNorm = new Set<string>();
  for (let i = 0; i < descRawTokens.length; i += 1) {
    descNorm.add(normalizeSearchToken(descRawTokens[i]!));
  }

  const indexed: IndexedToolTokens = {
    nameLower: schema.name.toLowerCase(),
    descLower: schema.description.toLowerCase(),
    nameRaw,
    nameNorm,
    descRaw,
    descNorm,
  };
  TOOL_TOKEN_INDEX_CACHE.set(schema, indexed);
  return indexed;
}

function scoreDeferredToolSchema(
  schema: WireToolSchema,
  rawQuery: string,
  queryPairs: ReadonlyArray<{ raw: string; norm: string }>,
): number {
  const idx = indexToolSchema(schema);
  let score = 0;
  let hasSubstringHit = false;

  if (idx.nameLower === rawQuery) {
    score += 1000;
    hasSubstringHit = true;
  } else if (idx.nameLower.startsWith(rawQuery)) {
    score += 120;
    hasSubstringHit = true;
  }
  if (rawQuery.length >= 2 && idx.nameLower.includes(rawQuery)) {
    score += 80;
    hasSubstringHit = true;
  }
  if (rawQuery.length >= 3 && idx.descLower.includes(rawQuery)) {
    score += 20;
    hasSubstringHit = true;
  }

  const qLen = queryPairs.length;
  if (qLen === 0) return hasSubstringHit ? score : 0;

  let matchedTokens = 0;
  for (let j = 0; j < qLen; j += 1) {
    const { raw, norm } = queryPairs[j]!;
    let tokenMatched = false;

    if (idx.nameRaw.has(raw)) {
      score += 40;
      tokenMatched = true;
    } else if (idx.nameNorm.has(norm)) {
      score += 30;
      tokenMatched = true;
    } else if (raw.length >= 2) {
      let prefixHit = false;
      for (const nt of idx.nameRaw) {
        if (nt.startsWith(raw)) {
          score += 18;
          tokenMatched = true;
          prefixHit = true;
          break;
        }
      }
      if (!prefixHit && norm.length >= 2) {
        for (const nt of idx.nameNorm) {
          if (nt.startsWith(norm)) {
            score += 15;
            tokenMatched = true;
            break;
          }
        }
      }
    }

    if (idx.descRaw.has(raw)) {
      score += 14;
      tokenMatched = true;
    } else if (idx.descNorm.has(norm)) {
      score += 10;
      tokenMatched = true;
    } else if (raw.length >= 3) {
      for (const dt of idx.descRaw) {
        if (dt.startsWith(raw)) {
          score += 5;
          tokenMatched = true;
          break;
        }
      }
    }

    if (tokenMatched) matchedTokens += 1;
  }

  if (matchedTokens === 0 && !hasSubstringHit) return 0;

  if (qLen > 1 && matchedTokens > 0) {
    score += Math.round((matchedTokens / qLen) * 30);
    if (matchedTokens === qLen) score += 25;
  }

  return score;
}

export function executeProgressiveToolSearch(params: {
  call: WireToolCall;
  deferredToolPool: readonly WireToolSchema[];
  activeTools: WireToolSchema[];
  toolSchemaMap: Map<string, WireToolSchema>;
  nextSections: Record<string, string>;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  limit?: number;
}): string {
  const { call, deferredToolPool, activeTools, toolSchemaMap, nextSections, appendEntry } = params;
  const q = String(call.input.query ?? '').trim().toLowerCase();
  const prevNames = activeTools.map((t) => t.name);
  const topK =
    typeof params.limit === 'number' && Number.isFinite(params.limit) && params.limit > 0
      ? Math.trunc(params.limit)
      : DEFAULT_TOOL_SEARCH_LIMIT;

  let matched: WireToolSchema[];
  if (!q || q === '*' || q === 'all') {
    matched = deferredToolPool.filter((s) => !toolSchemaMap.has(s.name));
  } else {
    const rawTokens = splitSearchTokens(q);
    const filteredTokens = rawTokens.filter((tok) => !TOOL_SEARCH_STOPWORDS.has(tok));
    const effectiveTokens = filteredTokens.length > 0 ? filteredTokens : rawTokens;
    const seenNorm = new Set<string>();
    const queryPairs: Array<{ raw: string; norm: string }> = [];
    for (let i = 0; i < effectiveTokens.length; i += 1) {
      const raw = effectiveTokens[i]!;
      const norm = normalizeSearchToken(raw);
      const dedupeKey = `${raw}|${norm}`;
      if (!seenNorm.has(dedupeKey)) {
        seenNorm.add(dedupeKey);
        queryPairs.push({ raw, norm });
      }
    }

    const scored: Array<{ schema: WireToolSchema; score: number; index: number }> = [];
    for (let i = 0; i < deferredToolPool.length; i += 1) {
      const schema = deferredToolPool[i]!;
      if (toolSchemaMap.has(schema.name)) continue;
      const score = scoreDeferredToolSchema(schema, q, queryPairs);
      if (score > 0) scored.push({ schema, score, index: i });
    }
    scored.sort((a, b) => b.score - a.score || a.index - b.index);
    matched = scored.slice(0, topK).map((entry) => entry.schema);
  }

  for (const schema of matched) {
    activeTools.push(schema);
    toolSchemaMap.set(schema.name, schema);
  }
  const addedNames = matched.map((s) => s.name);
  if (addedNames.length > 0) {
    appendEntry({
      kind: 'system_delta',
      title: `Activated Deferred Tools (${addedNames.join(', ')})`,
      systemDelta: buildPiSystemDelta(nextSections, nextSections, prevNames, activeTools.map((t) => t.name)),
      content: `Progressively activated tools: ${addedNames.join(', ')}`,
    });
  }
  return JSON.stringify({
    ok: true,
    query: q,
    activated: matched.map((s) => ({ name: s.name, description: s.description.slice(0, 140) })),
    remainingDeferred: deferredToolPool.filter((s) => !toolSchemaMap.has(s.name)).map((s) => s.name),
  });
}

export function maybeAutoActivateDeferredTool(params: {
  callName: string;
  toolSchemaMap: Map<string, WireToolSchema>;
  deferredToolPool: readonly WireToolSchema[];
  activeTools: WireToolSchema[];
  nextSections: Record<string, string>;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
}): void {
  if (params.toolSchemaMap.has(params.callName) || params.deferredToolPool.length === 0) return;
  const deferredSchema = params.deferredToolPool.find((s) => s.name === params.callName);
  if (!deferredSchema) return;
  const prevNames = params.activeTools.map((t) => t.name);
  params.activeTools.push(deferredSchema);
  params.toolSchemaMap.set(deferredSchema.name, deferredSchema);
  params.appendEntry({
    kind: 'system_delta',
    title: `Auto-Activated Deferred Tool (${deferredSchema.name})`,
    systemDelta: buildPiSystemDelta(params.nextSections, params.nextSections, prevNames, params.activeTools.map((t) => t.name)),
    content: `Auto-activated deferred tool on direct call: ${deferredSchema.name}`,
  });
}

export async function enforcePreToolApprovalGate(params: {
  call: WireToolCall;
  options: LiveAgentLoopOptions;
  permissionPolicy: PermissionPolicy;
  sessionAllowedTools: Set<string>;
  signal?: AbortSignal;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  emitToolExchange: (call: WireToolCall, status: 'completed' | 'blocked' | 'failed', content: string, isError: boolean) => void;
  emitToolEnd: (call: WireToolCall, status: 'completed' | 'blocked' | 'failed', isError: boolean, content: string) => void;
}): Promise<'proceed' | 'blocked' | 'aborted'> {
  if (!params.options.awaitToolApproval) return 'proceed';
  const approvalReq = evaluateToolApprovalRequirement({
    call: params.call,
    policy: params.permissionPolicy,
    sessionAllowedTools: params.sessionAllowedTools,
  });
  if (!approvalReq) return 'proceed';
  const decisionRes = await params.options.awaitToolApproval({
    toolCallId: params.call.id,
    toolName: params.call.name,
    input: params.call.input,
    ...approvalReq,
  });
  if (params.signal?.aborted) return 'aborted';
  if (!decisionRes.approved) {
    const deniedMsg = `[USER_DENIED_APPROVAL] ${decisionRes.reason || `User declined "${params.call.name}". Adjust your approach or ask the user how to proceed.`}`;
    params.appendEntry({
      kind: 'approval_gate',
      title: `Approval Denied (${params.call.name})`,
      toolCallId: params.call.id,
      toolName: params.call.name,
      toolStatus: 'blocked',
      content: deniedMsg,
    });
    params.emitToolExchange(params.call, 'blocked', deniedMsg, true);
    params.emitToolEnd(params.call, 'blocked', true, deniedMsg);
    return 'blocked';
  }
  if (decisionRes.allowInSession) {
    params.sessionAllowedTools.add(params.call.name);
    params.options.onAllowToolInSession?.(params.call.name);
  }
  return 'proceed';
}

export async function executeExtraToolSafely(params: {
  call: WireToolCall;
  executor: NonNullable<LiveAgentLoopOptions['extraToolExecutor']>;
  emitToolExchange: (call: WireToolCall, status: 'completed' | 'failed', content: string, isError: boolean) => void;
  emitToolEnd: (call: WireToolCall, status: 'completed' | 'failed', isError: boolean, content: string) => void;
}): Promise<boolean> {
  try {
    const extraRes = await params.executor(params.call);
    if (extraRes !== null) {
      const st: 'completed' | 'failed' = extraRes.ok ? 'completed' : 'failed';
      params.emitToolExchange(params.call, st, extraRes.content, extraRes.isError ?? !extraRes.ok);
      params.emitToolEnd(params.call, st, extraRes.isError ?? !extraRes.ok, extraRes.content);
      return true;
    }
    const errText = `Extra tool "${params.call.name}" returned no handler result.`;
    params.emitToolExchange(params.call, 'failed', errText, true);
    params.emitToolEnd(params.call, 'failed', true, errText);
    return false;
  } catch (extraErr) {
    const errText = `Extra tool execution error (${params.call.name}): ${extraErr instanceof Error ? extraErr.message : String(extraErr)}`;
    params.emitToolExchange(params.call, 'failed', errText, true);
    params.emitToolEnd(params.call, 'failed', true, errText);
    return false;
  }
}

export async function handlePostToolApprovalPause(params: {
  pauseForApproval: { code: string; reason: string };
  call: WireToolCall;
  turn: number;
  sessionId: string;
  turnsExecuted: number;
  resolvedModel: string;
  totalUsage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
  options: LiveAgentLoopOptions;
  signal?: AbortSignal;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  deferredPostToolNotes: string[];
}): Promise<'aborted' | 'paused' | 'resumed'> {
  const { pauseForApproval, call, turn, sessionId, options, signal } = params;
  params.appendEntry({
    kind: 'approval_gate',
    title: `Approval Gate (${pauseForApproval.code})`,
    toolCallId: call.id,
    toolName: call.name,
    toolStatus: 'blocked',
    content: pauseForApproval.reason,
  });
  // CashierHardFence is a non-bypassable hard stop: always hand off to the physical display immediately.
  if (options.awaitToolApproval && !pauseForApproval.code.includes('CASHIER')) {
    const decisionRes = await options.awaitToolApproval({
      toolCallId: call.id, toolName: call.name, input: call.input,
      code: pauseForApproval.code, reason: pauseForApproval.reason, risk: 'critical',
    });
    if (signal?.aborted) return 'aborted';
    if (!decisionRes.approved) {
      options.onLoopEvent?.({ type: 'run_done', sessionId, turnsExecuted: params.turnsExecuted, resolvedModel: params.resolvedModel, usage: params.totalUsage });
      return 'paused';
    }
    params.deferredPostToolNotes.push(`[APPROVAL_GRANTED] Owner confirmed "${pauseForApproval.code}". Continue safely.`);
    return 'resumed';
  }
  options.onLoopEvent?.({
    type: 'approval_needed', sessionId, turn, toolCallId: call.id, toolName: call.name,
    code: pauseForApproval.code, reason: pauseForApproval.reason,
  });
  options.onLoopEvent?.({ type: 'run_done', sessionId, turnsExecuted: params.turnsExecuted, resolvedModel: params.resolvedModel, usage: params.totalUsage });
  return 'paused';
}
