import type {
  CodemodeExecutionResult,
  CodemodeSandboxRunner,
  DeclarativeMemoryStorePort,
  ExtendedHostToolHandlers,
  FileCheckpointRecord,
  HarnessDecision,
  SkillsRegistryPort,
  WireToolCall,
  WireToolSchema,
  WorkspaceEditHunk,
  WorkspaceOperations,
} from '@osmat/protocol';
import { PI_STRONG_CORE_TOOLS } from './adaptive-router.js';
import { DeclarativeMemoryStore, SkillsRegistry } from './memory-and-skills.js';
import { checkNoSleepPollingCommand, formatHashlinesText } from './omo-guards.js';
import {
  PRODUCTION_CODEMODE_DTS,
  buildExtendedDeviceAndStateSchemas,
  buildSearchToolSchemas,
  buildToolSearchSchema,
  buildUnifiedDiffPatch,
  dispatchExtendedProductionTool,
  type ToolDispatchOutcome,
} from './production-tools.js';

import { normalizeWorkspacePath } from './workspace-path.js';

export type { ToolDispatchOutcome } from './production-tools.js';
export { normalizeWorkspacePath } from './workspace-path.js';

/**
 * Browser-safe 19-tool (+ `context_checkpoint`) schema builder and workspace/codemode dispatcher.
 * Author: Tanner
 */

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const pairs: string[] = [];
  for (const key of keys) {
    if (record[key] !== undefined) pairs.push(`${JSON.stringify(key)}:${stableJson(record[key])}`);
  }
  return `{${pairs.join(',')}}`;
}

export interface BuildToolSchemaOptions {
  /** When true, filters tools strictly by Pi (Strong) vs OMO (Weak) tier architecture. */
  tiered?: boolean;
  surface?: 'desktop' | 'android' | 'web';
  /** When true on desktop/hybrid plane, keeps phone/ADB actuation tools enabled for strong models. */
  adbConnected?: boolean;
  /** Child subagent nesting depth (>= 1 disables recursive delegate_subagent). */
  subagentDepth?: number;
  /** When true, exposes only read-only tools (used by readonly delegated subagents). */
  readonlyOnly?: boolean;
}

export const READONLY_SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  'list_files',
  'glob_files',
  'grep_search',
  'code_outline',
  'symbol_search',
  'read_file',
  'web_fetch',
  'web_search',
  'skill_view',
  'desktop_inspect',
  'phone_screen_observe',
]);

/** Tools of a conversation that directs an agent team without doing the work itself. */
export const LEAD_TOOLS: ReadonlySet<string> = new Set([...READONLY_SUBAGENT_TOOLS, 'todo_write', 'memory_manage', 'context_checkpoint', 'team']);

const PHONE_ONLY_TOOLS = new Set([
  'termux_exec',
  'phone_screen_launch',
  'phone_screen_observe',
  'phone_screen_act',
  'android_media_control',
]);

const DESKTOP_ONLY_TOOLS = new Set([
  'desktop_inspect',
  'desktop_act',
]);

const HARNESS_TOOL_SCHEMA_CACHE = new Map<string, WireToolSchema[]>();

export function buildHarnessToolSchemas(
  decision: HarnessDecision,
  options?: BuildToolSchemaOptions,
): WireToolSchema[] {
  const tiered = Boolean(options?.tiered);
  const hostFilterActive =
    options?.surface !== undefined ||
    options?.adbConnected !== undefined ||
    options?.tiered !== undefined ||
    options?.readonlyOnly !== undefined;
  const isPiStrong = decision.resolvedMode === 'pi-sovereign';
  const onAndroid = options?.surface === 'android' || decision.executionPlane === 'phone-direct-api';
  const keepPhoneTools = onAndroid || options?.adbConnected === true;
  const subDepth = options?.subagentDepth ?? 0;
  const readonlyOnly = Boolean(options?.readonlyOnly);
  const cacheKey = `${decision.hashlineEnabled ? 1 : 0}|${decision.selfCompactionEnabled ? 1 : 0}|${tiered ? 1 : 0}|${hostFilterActive ? 1 : 0}|${decision.resolvedMode}|${onAndroid ? 1 : 0}|${keepPhoneTools ? 1 : 0}|${subDepth > 0 ? 1 : 0}|${readonlyOnly ? 1 : 0}`;
  const cached = HARNESS_TOOL_SCHEMA_CACHE.get(cacheKey);
  // Return stable frozen reference so downstream wire-client WeakMap caches hit across runs!
  if (cached) return cached;

  const extSchemas = buildExtendedDeviceAndStateSchemas();
  const editSchema: WireToolSchema = decision.hashlineEnabled
    ? {
        name: 'edit_file',
        description: 'Edit an already-read file using content-addressed LINE#HASH anchors (e.g. "2#KP") or exact/multi-hunk edits.',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative workspace file path (must read_file first).' },
            startAnchor: { type: 'string', description: '1-indexed LINE#HASH start anchor, e.g. "2#KP".' },
            endAnchor: { type: 'string', description: 'Optional inclusive LINE#HASH end anchor, e.g. "4#TR".' },
            newText: { type: 'string', description: 'Replacement lines without LINE#HASH| prefixes.' },
            oldText: { type: 'string', description: 'Optional exact substring fallback when anchors are omitted.' },
            replaceAll: { type: 'boolean', description: 'Replace all exact occurrences of oldText when true.' },
            edits: {
              type: 'array',
              description: 'Optional atomic batch of { oldText, newText, replaceAll? } edits applied in order.',
              items: {
                type: 'object',
                properties: { oldText: { type: 'string' }, newText: { type: 'string' }, replaceAll: { type: 'boolean' } },
                required: ['oldText', 'newText'],
              },
            },
          },
          required: ['path'],
        },
      }
    : {
        name: 'edit_file',
        description: 'Replace an exact (or whitespace/indent-normalized) text span (oldText -> newText) or apply atomic multi-hunk edits[] inside a workspace file.',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative workspace file path.' },
            oldText: { type: 'string', description: 'Existing substring to replace (unique unless replaceAll=true).' },
            newText: { type: 'string', description: 'Replacement text.' },
            replaceAll: { type: 'boolean', description: 'Replace all occurrences of oldText when true.' },
            edits: {
              type: 'array',
              description: 'Optional atomic batch of { oldText, newText, replaceAll? } edits applied sequentially in one call.',
              items: {
                type: 'object',
                properties: { oldText: { type: 'string' }, newText: { type: 'string' }, replaceAll: { type: 'boolean' } },
                required: ['oldText', 'newText'],
              },
            },
          },
          required: ['path'],
        },
      };

  const schemas: WireToolSchema[] = [
    {
      name: 'list_files',
      description: 'List files inside the jailed workspace directory.',
      inputSchema: { type: 'object', properties: { subPath: { type: 'string', description: 'Optional relative subdirectory path.' } } },
    },
    ...buildSearchToolSchemas(),
    {
      name: 'read_file',
      description: decision.hashlineEnabled
        ? 'Read a workspace file slice with LINE#HASH| anchors and acquire a read-before-write token.'
        : 'Read a workspace file slice with optional 1-indexed line pagination.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative workspace file path.' },
          offsetLine: { type: 'number', description: 'Optional 1-indexed starting line.' },
          offsetByte: { type: 'number', description: 'For a split line, resume at the returned zero-based UTF-8 byte offset within offsetLine.' },
          limitLines: { type: 'number', description: 'Optional maximum number of lines.' },
        },
        required: ['path'],
      },
    },
    {
      name: 'write_file',
      description: 'Create or overwrite a workspace file with UTF-8 content and save a rollback checkpoint.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative workspace file path.' },
          content: { type: 'string', description: 'Full text content to write.' },
        },
        required: ['path', 'content'],
      },
    },
    editSchema,
    {
      name: 'delete_file',
      description: 'Delete a workspace file safely inside the jailed root and save a rollback checkpoint.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative workspace file path to delete.' },
        },
        required: ['path'],
      },
    },
    {
      name: 'exec_shell',
      description: 'Execute a bounded shell command inside the workspace (UTF-8 output, optional cwd).',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command string to execute.' },
          cwd: { type: 'string', description: 'Optional relative subdirectory inside the workspace.' },
          timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds (default 30000, max 600000).' },
        },
        required: ['command'],
      },
    },
    extSchemas[0]!, // termux_exec (#8)
    {
      name: 'codemode',
      description: `Execute a batch async JS script in QuickJS WASM using \`await tools.*\` and \`return\`.\nAvailable tools:\n${PRODUCTION_CODEMODE_DTS}`,
      inputSchema: {
        type: 'object',
        properties: { code: { type: 'string', description: 'Async JS script body using `tools.*`, `console.log`, and `return`.' } },
        required: ['code'],
      },
    },
    ...extSchemas.slice(1),
  ];

  if (decision.selfCompactionEnabled) {
    schemas.push({
      name: 'context_checkpoint',
      description: 'Inspect context and cache usage, recall original messages by keyword, fold old outputs, or hand off earlier turns with your own summary. Changes apply after the tool batch.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['inspect', 'recall', 'fold_outputs', 'handoff_phase'] },
          query: { type: 'string', description: 'Text to locate in this branch for recall.' },
          keepRecentTurns: { type: 'integer', minimum: 1, maximum: 20, description: 'Recent turns to keep in full.' },
          summary: { type: 'string', description: 'Findings and state to preserve when compacting.' },
          goal: { type: 'string', description: 'Optional restated or updated goal.' },
          keyDecisions: { type: 'array', items: { type: 'string' }, description: 'Optional key architectural or execution decisions to preserve.' },
          nextSteps: { type: 'array', items: { type: 'string' }, description: 'Optional list of next actions.' },
        },
        required: ['action'],
      },
    });
  }

  // A parent's CodeMode host closes over its live memory and tool handlers.
  const baseList = schemas.filter((s) => {
    if (subDepth > 0 && (s.name === 'delegate_subagent' || s.name === 'codemode')) return false;
    if (!hostFilterActive) return true;
    if (!keepPhoneTools && PHONE_ONLY_TOOLS.has(s.name)) return false;
    if (onAndroid && DESKTOP_ONLY_TOOLS.has(s.name)) return false;
    if (decision.resolvedMode === 'omo-guarded' && s.name === 'codemode') return false;
    return true;
  });
  if (readonlyOnly) {
    const ro = Object.freeze(
      baseList.filter((s) => READONLY_SUBAGENT_TOOLS.has(s.name)),
    ) as unknown as WireToolSchema[];
    HARNESS_TOOL_SCHEMA_CACHE.set(cacheKey, ro);
    return ro;
  }

  if (!tiered) {
    const frozen = Object.freeze(baseList) as unknown as WireToolSchema[];
    HARNESS_TOOL_SCHEMA_CACHE.set(cacheKey, frozen);
    return frozen;
  }

  let filtered: WireToolSchema[];
  if (isPiStrong) {
    const core = new Set<string>(PI_STRONG_CORE_TOOLS);
    if (keepPhoneTools) {
      core.add('phone_screen_observe');
      core.add('phone_screen_act');
    }
    filtered = baseList.filter(schema => core.has(schema.name));
    filtered.push(buildToolSearchSchema());
  } else {
    filtered = baseList;
  }
  const frozenFiltered = Object.freeze(filtered) as unknown as WireToolSchema[];
  HARNESS_TOOL_SCHEMA_CACHE.set(cacheKey, frozenFiltered);
  return frozenFiltered;
}

export const MAX_CHECKPOINT_CACHE_CHARS = 8 * 1024 * 1024;

function createCheckpoint(params: {
  sessionId: string;
  turnId?: string;
  entryId?: string;
  nextCheckpointId?: () => string;
  filePath: string;
  existedBefore: boolean;
  existsAfter?: boolean;
  beforeContent: string;
  afterContent: string;
  overrideUnified?: { additions: number; deletions: number; patch: string };
  hostHandlers?: ExtendedHostToolHandlers;
}): { checkpoint: FileCheckpointRecord; unified: { additions: number; deletions: number; patch: string } } {
  const unified = params.overrideUnified ?? buildUnifiedDiffPatch(params.filePath, params.beforeContent, params.afterContent, params.existedBefore);
  const checkpoint: FileCheckpointRecord = {
    checkpointId: params.nextCheckpointId ? params.nextCheckpointId() : `${params.sessionId}-cp-${Date.now()}`,
    sessionId: params.sessionId,
    ...(params.turnId ? { turnId: params.turnId } : {}),
    ...(params.entryId ? { entryId: params.entryId } : {}),
    filePath: params.filePath,
    existedBefore: params.existedBefore,
    existsAfter: params.existsAfter ?? true,
    beforeContent: params.beforeContent,
    afterContent: params.afterContent,
    additions: unified.additions,
    deletions: unified.deletions,
    diffPatch: unified.patch,
    createdAt: new Date().toISOString(),
    rolledBack: false,
  };
  params.hostHandlers?.onCheckpointCreated?.(checkpoint);
  return { checkpoint, unified };
}

export async function dispatchWorkspaceOrCodemodeTool(params: {
  call: WireToolCall;
  decision: HarnessDecision;
  workspace: WorkspaceOperations;
  codemodeRunner?: CodemodeSandboxRunner;
  readTokensByPath: Map<string, string>;
  lastKnownContentByPath?: Map<string, string>;
  sessionId?: string;
  turnId?: string;
  entryId?: string;
  nextCheckpointId?: () => string;
  hostHandlers?: ExtendedHostToolHandlers;
  memoryStore?: DeclarativeMemoryStorePort;
  skillsRegistry?: SkillsRegistryPort;
  signal?: AbortSignal;
  onShellOutputDelta?: (stream: 'stdout' | 'stderr', delta: string) => void;
}): Promise<ToolDispatchOutcome> {
  const {
    call,
    decision,
    workspace,
    codemodeRunner,
    readTokensByPath,
    lastKnownContentByPath,
    sessionId = 'osmat-session',
    turnId, entryId,
    nextCheckpointId,
    hostHandlers,
    signal,
    onShellOutputDelta,
  } = params;
  const input = call.input;

  try {
    if (call.name === 'list_files') {
      const subPath = typeof input.subPath === 'string' && input.subPath.trim() ? input.subPath.trim() : undefined;
      const files = await workspace.listFiles(subPath, { includeLineCounts: false });
      return { toolStatus: 'completed', isError: false, content: JSON.stringify({ ok: true, count: files.length, files }) };
    }

    if (call.name === 'read_file') {
      const rawPath = String(input.path ?? '').trim();
      const normPath = normalizeWorkspacePath(rawPath);
      const res = await workspace.readFile({
        path: rawPath,
        offsetLine: typeof input.offsetLine === 'number' ? input.offsetLine : undefined,
        offsetByte: typeof input.offsetByte === 'number' ? input.offsetByte : undefined,
        limitLines: typeof input.limitLines === 'number' ? input.limitLines : undefined,
        withHashlines: decision.hashlineEnabled,
      });
      if (!res.ok) return { toolStatus: 'failed', isError: true, content: res.error ?? `Failed to read "${rawPath}".` };
      if (res.readToken) readTokensByPath.set(normPath, res.readToken);
      const partialLine = res.nextOffsetByte !== undefined || (typeof input.offsetByte === 'number' && input.offsetByte > 0);
      if (!partialLine && res.startLine === 1 && !res.truncated && res.content.length <= MAX_CHECKPOINT_CACHE_CHARS) {
        lastKnownContentByPath?.set(normPath, res.content);
      } else {
        // Invalidate cached full snapshot on partial/truncated/oversized slices so checkpoints never reuse stale content.
        lastKnownContentByPath?.delete(normPath);
      }
      const body = decision.hashlineEnabled && !partialLine
        ? (res.hashlineFormatted ?? formatHashlinesText(res.content))
        : res.content;
      const fragment = partialLine ? ` partial line at byte ${input.offsetByte ?? 0}` : '';
      const header = `[${res.path} lines ${res.startLine}-${res.endLine}/${res.totalLines} ${res.lineEnding}${fragment}]`;
      const footer = res.nextOffsetByte !== undefined
        ? `\n[Truncated: call read_file with offsetLine=${res.startLine}, offsetByte=${res.nextOffsetByte} to continue]`
        : res.truncated && res.nextOffsetLine !== undefined
          ? `\n[Truncated: call read_file with offsetLine=${res.nextOffsetLine} to continue]`
          : res.truncated ? '\n[Truncated]' : '';
      return { toolStatus: 'completed', isError: false, content: `${header}\n${body}${footer}`, readPath: normPath };
    }

    if (call.name === 'write_file') {
      const rawPath = String(input.path ?? '').trim();
      const normPath = normalizeWorkspacePath(rawPath);
      const afterContent = String(input.content ?? '');

      let existedBefore = false;
      let beforeContent = '';
      let preReadTruncated = false;
      let preReadUnavailable = false;
      if (lastKnownContentByPath?.has(normPath)) {
        existedBefore = true;
        beforeContent = lastKnownContentByPath.get(normPath) ?? '';
      } else {
        const preRead = await workspace.readFile({
          path: rawPath,
          offsetLine: 1,
          limitLines: 1_000_000,
          withHashlines: false,
          forCheckpoint: true,
        });
        const isNotFound = !preRead.ok && (preRead.notFound === true || /\bENOENT\b/.test(preRead.error ?? ''));
        existedBefore = !isNotFound;
        preReadTruncated = preRead.ok && preRead.truncated;
        preReadUnavailable = !preRead.ok && !isNotFound;
        beforeContent = preRead.ok && !preRead.truncated ? preRead.content : '';
      }

      if (existedBefore && decision.enabledGuards.includes('read-before-write-lock') && !readTokensByPath.has(normPath)) {
        return {
          toolStatus: 'blocked',
          isError: true,
          guardTriggered: 'read-before-write-lock',
          content: `[GUARD:read-before-write-lock] Must call read_file on existing file "${rawPath}" before overwriting it with write_file.`,
        };
      }

      const res = await workspace.writeFile({ path: rawPath, content: afterContent, readToken: readTokensByPath.get(normPath) });
      if (!res.ok) {
        lastKnownContentByPath?.delete(normPath);
        return { toolStatus: 'failed', isError: true, content: res.error ?? `Failed to write "${rawPath}".` };
      }
      if (res.nextReadToken) readTokensByPath.set(normPath, res.nextReadToken);
      if (afterContent.length <= MAX_CHECKPOINT_CACHE_CHARS) {
        lastKnownContentByPath?.set(normPath, afterContent);
      } else {
        lastKnownContentByPath?.delete(normPath);
      }

      if (preReadUnavailable || preReadTruncated || afterContent.length > MAX_CHECKPOINT_CACHE_CHARS) {
        const checkpointSkippedReason = preReadUnavailable
          ? 'pre_read_unavailable'
          : 'file_exceeds_8mib_checkpoint_limit';
        const content = JSON.stringify({
          ok: true,
          path: res.path,
          bytesWritten: res.bytesWritten,
          created: res.created,
          checkpointId: null,
          checkpointSkippedReason,
          diffStat: { additions: res.diffStat?.additions ?? 0, deletions: res.diffStat?.deletions ?? 0 },
        });
        return { toolStatus: 'completed', isError: false, diffStat: res.diffStat, modifiedPath: normPath, content };
      }

      const { checkpoint, unified } = createCheckpoint({ sessionId, turnId, entryId, nextCheckpointId, filePath: normPath, existedBefore, beforeContent, afterContent, hostHandlers });
      const content = JSON.stringify({
        ok: true,
        path: res.path,
        bytesWritten: res.bytesWritten,
        created: res.created,
        checkpointId: checkpoint.checkpointId,
        diffStat: { additions: unified.additions, deletions: unified.deletions },
      });
      return { toolStatus: 'completed', isError: false, diffStat: unified, checkpoint, modifiedPath: normPath, content };
    }

    if (call.name === 'edit_file') {
      const rawPath = String(input.path ?? '').trim();
      const normPath = normalizeWorkspacePath(rawPath);
      const existingToken = readTokensByPath.get(normPath);
      if (decision.enabledGuards.includes('read-before-write-lock') && !existingToken) {
        return { toolStatus: 'blocked', isError: true, guardTriggered: 'read-before-write-lock', content: `[GUARD:read-before-write-lock] Must call read_file on "${rawPath}" before editing it.` };
      }

      let existedBefore = true;
      let beforeContent = lastKnownContentByPath?.get(normPath) ?? '';
      let preReadTruncated = false;
      let preReadUnavailable = false;
      if (!lastKnownContentByPath?.has(normPath)) {
        const preRead = await workspace.readFile({
          path: rawPath,
          offsetLine: 1,
          limitLines: 1_000_000,
          withHashlines: false,
          forCheckpoint: true,
        });
        const isNotFound = !preRead.ok && (preRead.notFound === true || /\bENOENT\b/.test(preRead.error ?? ''));
        existedBefore = !isNotFound;
        preReadTruncated = preRead.ok && preRead.truncated;
        preReadUnavailable = !preRead.ok && !isNotFound;
        beforeContent = preRead.ok && !preRead.truncated ? preRead.content : '';
      }

      const rawEdits = Array.isArray(input.edits)
        ? (input.edits as Array<Record<string, unknown>>)
            .filter((e) => e && typeof e.oldText === 'string' && typeof e.newText === 'string')
            .map<WorkspaceEditHunk>((e) => ({
              oldText: String(e.oldText),
              newText: String(e.newText),
              ...(typeof e.replaceAll === 'boolean' ? { replaceAll: e.replaceAll } : {}),
            }))
        : undefined;
      const res = await workspace.editFile({
        path: rawPath,
        oldText: typeof input.oldText === 'string' ? input.oldText : undefined,
        newText: typeof input.newText === 'string' ? input.newText : '',
        replaceAll: typeof input.replaceAll === 'boolean' ? input.replaceAll : undefined,
        ...(rawEdits && rawEdits.length > 0 ? { edits: rawEdits } : {}),
        startAnchor: typeof input.startAnchor === 'string' ? input.startAnchor : undefined,
        endAnchor: typeof input.endAnchor === 'string' ? input.endAnchor : undefined,
        readToken: existingToken,
      });
      if (res.nextReadToken) readTokensByPath.set(normPath, res.nextReadToken);
      if (!res.ok) {
        lastKnownContentByPath?.delete(normPath);
        if (res.freshHashWindow) {
          return {
            toolStatus: 'failed',
            isError: true,
            guardTriggered: 'hashline-anchor-edit',
            content: `[GUARD:hashline-anchor-edit] ${res.error ?? 'Hashline anchor mismatch.'}\nFresh LINE#HASH window:\n${res.freshHashWindow}`,
          };
        }
        return { toolStatus: 'failed', isError: true, content: res.error ?? `Failed to edit "${rawPath}".` };
      }

      const postRead = await workspace.readFile({
        path: rawPath,
        offsetLine: 1,
        limitLines: 1_000_000,
        withHashlines: false,
        forCheckpoint: true,
      });
      const postTruncated = !postRead.ok || postRead.truncated;
      const afterContent = !postTruncated ? postRead.content : '';
      if (!postTruncated && afterContent.length <= MAX_CHECKPOINT_CACHE_CHARS) {
        lastKnownContentByPath?.set(normPath, afterContent);
      } else {
        lastKnownContentByPath?.delete(normPath);
      }

      if (preReadUnavailable || preReadTruncated || postTruncated || afterContent.length > MAX_CHECKPOINT_CACHE_CHARS) {
        const checkpointSkippedReason =
          preReadTruncated || (postRead.ok && postRead.truncated) || afterContent.length > MAX_CHECKPOINT_CACHE_CHARS
            ? 'file_exceeds_8mib_checkpoint_limit'
            : preReadUnavailable
              ? 'pre_read_unavailable'
              : 'post_read_unavailable';
        const content = JSON.stringify({
          ok: true,
          path: res.path,
          lineEndingPreserved: res.lineEndingPreserved,
          checkpointId: null,
          checkpointSkippedReason,
          diffStat: { additions: res.diffStat?.additions ?? 0, deletions: res.diffStat?.deletions ?? 0 },
          ...(res.syntaxWarning ? { syntaxWarning: res.syntaxWarning } : {}),
          ...(res.lineCountWarning ? { lineCountWarning: res.lineCountWarning } : {}),
        });
        return { toolStatus: 'completed', isError: false, diffStat: res.diffStat, modifiedPath: normPath, content };
      }

      const { checkpoint, unified } = createCheckpoint({
        sessionId, turnId, entryId, nextCheckpointId, filePath: normPath, existedBefore, beforeContent, afterContent, hostHandlers,
      });
      const content = JSON.stringify({
        ok: true,
        path: res.path,
        lineEndingPreserved: res.lineEndingPreserved,
        checkpointId: checkpoint.checkpointId,
        diffStat: { additions: unified.additions, deletions: unified.deletions },
        ...(res.syntaxWarning ? { syntaxWarning: res.syntaxWarning } : {}),
        ...(res.lineCountWarning ? { lineCountWarning: res.lineCountWarning } : {}),
      });
      return { toolStatus: 'completed', isError: false, diffStat: unified, checkpoint, modifiedPath: normPath, content };
    }

    if (call.name === 'delete_file') {
      const rawPath = String(input.path ?? '').trim();
      const normPath = normalizeWorkspacePath(rawPath);
      if (!workspace.deleteFile) {
        return { toolStatus: 'failed', isError: true, content: 'delete_file is not supported by this workspace host.' };
      }
      if (decision.enabledGuards.includes('read-before-write-lock') && !readTokensByPath.has(normPath)) {
        return {
          toolStatus: 'blocked',
          isError: true,
          guardTriggered: 'read-before-write-lock',
          content: `[GUARD:read-before-write-lock] Must call read_file on "${rawPath}" before deleting it.`,
        };
      }
      const res = await workspace.deleteFile({ path: rawPath, readToken: readTokensByPath.get(normPath) });
      if (!res.ok) {
        lastKnownContentByPath?.delete(normPath);
        return { toolStatus: 'failed', isError: true, content: res.error ?? `Failed to delete "${rawPath}".` };
      }
      readTokensByPath.delete(normPath);
      lastKnownContentByPath?.delete(normPath);
      if (res.existedBefore && !res.checkpointSkipped && res.beforeContent.length <= MAX_CHECKPOINT_CACHE_CHARS) {
        const { checkpoint, unified } = createCheckpoint({
          sessionId, turnId, entryId, nextCheckpointId, filePath: normPath, existedBefore: true, existsAfter: false, beforeContent: res.beforeContent, afterContent: '', hostHandlers,
        });
        return {
          toolStatus: 'completed',
          isError: false,
          diffStat: unified,
          checkpoint,
          modifiedPath: normPath,
          content: JSON.stringify({ ok: true, deleted: true, path: res.path, checkpointId: checkpoint.checkpointId }),
        };
      }
      return {
        toolStatus: 'completed',
        isError: false,
        modifiedPath: normPath,
        content: JSON.stringify({
          ok: true,
          deleted: true,
          path: res.path,
          checkpointId: null,
          ...(res.checkpointSkippedReason ? { checkpointSkippedReason: res.checkpointSkippedReason } : {}),
        }),
      };
    }

    if (call.name === 'exec_shell') {
      const command = String(input.command ?? '');
      const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : undefined;
      const sleepCheck = checkNoSleepPollingCommand(command);
      if (decision.enabledGuards.includes('no-sleep-polling-guard') && !sleepCheck.allowed) {
        return { toolStatus: 'blocked', isError: true, guardTriggered: 'no-sleep-polling-guard', content: `[GUARD:no-sleep-polling-guard] ${sleepCheck.reason ?? 'Sleep polling loops are prohibited.'}` };
      }
      let res: Awaited<ReturnType<WorkspaceOperations['execShell']>>;
      try {
        res = await workspace.execShell({
          command,
          cwd,
          timeoutMs: typeof input.timeoutMs === 'number' ? input.timeoutMs : undefined,
          signal,
          onOutputDelta: onShellOutputDelta,
        });
      } finally {
        // Shell commands can modify workspace files even if aborted or throwing; clear cached pre-read contents and read tokens.
        lastKnownContentByPath?.clear();
        readTokensByPath.clear();
      }
      const ok = res.ok && res.exitCode === 0 && !res.timedOut;
      const lines = [
        `exitCode=${res.exitCode} durationMs=${res.durationMs}${res.timedOut ? ' timedOut=true' : ''}${res.truncated ? ' truncated=true' : ''}`,
        res.stdout ? `stdout:\n${res.stdout}` : '',
        res.stderr ? `stderr:\n${res.stderr}` : '',
        res.error ? `error: ${res.error}` : '',
      ].filter(Boolean);
      return { toolStatus: ok ? 'completed' : 'failed', isError: !ok, content: lines.join('\n') };
    }

    if (call.name === 'codemode') {
      if (!codemodeRunner) {
        return {
          toolStatus: 'failed',
          isError: true,
          content: JSON.stringify({
            ok: false,
            error: 'Codemode execution requires an isolated sandbox runner (codemodeRunner); host-realm fallback is disabled.',
          }),
        };
      }
      const code = String(input.code ?? '');
      const updatedDuringCodemode = new Set<string>();
      const hasOwnSet = Object.prototype.hasOwnProperty.call(readTokensByPath, 'set');
      const hasOwnDelete = Object.prototype.hasOwnProperty.call(readTokensByPath, 'delete');
      const prevSet = readTokensByPath.set;
      const prevDelete = readTokensByPath.delete;
      const rawSet = prevSet.bind(readTokensByPath);
      const rawDelete = prevDelete.bind(readTokensByPath);
      readTokensByPath.set = (key, value) => {
        updatedDuringCodemode.add(key);
        return rawSet(key, value);
      };
      readTokensByPath.delete = (key) => {
        updatedDuringCodemode.delete(key);
        return rawDelete(key);
      };
      let cmRes: CodemodeExecutionResult;
      try {
        cmRes = await codemodeRunner(code, { signal, productionOnly: true, readTokensByPath });
      } finally {
        if (hasOwnSet) readTokensByPath.set = prevSet;
        else delete (readTokensByPath as Partial<Map<string, string>>).set;
        if (hasOwnDelete) readTokensByPath.delete = prevDelete;
        else delete (readTokensByPath as Partial<Map<string, string>>).delete;
        lastKnownContentByPath?.clear();
        for (const key of Array.from(readTokensByPath.keys())) {
          if (!updatedDuringCodemode.has(key)) readTokensByPath.delete(key);
        }
      }
      const modifiedPaths: string[] = [];
      const diffStat = { additions: 0, deletions: 0 };
      const memoryTargets: Array<'MEMORY.md' | 'USER.md'> = [];
      let memoryTainted = cmRes.memoryTainted === true;
      if (Array.isArray(cmRes.memoryTargets)) {
        for (const t of cmRes.memoryTargets) {
          if ((t === 'MEMORY.md' || t === 'USER.md') && !memoryTargets.includes(t)) {
            memoryTargets.push(t);
          }
        }
      }
      for (const j of cmRes.journal) {
        if (j.toolName === 'memory_read') {
          memoryTainted = true;
          try {
            const parsedArgs = JSON.parse(j.argsPreview) as { target?: unknown };
            const target: 'MEMORY.md' | 'USER.md' = parsedArgs.target === 'USER.md' ? 'USER.md' : 'MEMORY.md';
            if (!memoryTargets.includes(target)) memoryTargets.push(target);
          } catch {
            if (!memoryTargets.includes('MEMORY.md')) memoryTargets.push('MEMORY.md');
          }
          continue;
        }
        if (
          (j.toolName === 'write_file' ||
            j.toolName === 'edit_file' ||
            j.toolName === 'delete_file' ||
            j.toolName === 'workspace_write_file' ||
            j.toolName === 'workspace_edit_file') &&
          !j.resultPreview.includes('"ok":false')
        ) {
          if (j.diffStat) {
            diffStat.additions += j.diffStat.additions;
            diffStat.deletions += j.diffStat.deletions;
          }
          try {
            const parsedArgs = JSON.parse(j.argsPreview) as { path?: unknown };
            const p = typeof parsedArgs.path === 'string' ? normalizeWorkspacePath(parsedArgs.path) : '';
            if (p && !modifiedPaths.includes(p)) modifiedPaths.push(p);
          } catch {
            // ignore non-JSON argsPreview
          }
        }
      }
      const summary = {
        ok: cmRes.ok,
        engine: cmRes.engine ?? 'quickjs-wasi',
        ...(memoryTainted ? { memoryTainted: true, ...(memoryTargets.length > 0 ? { memoryTargets } : {}) } : {}),
        finalOutput: cmRes.finalOutput,
        consoleLogs: cmRes.consoleLogs ?? [],
        journalCount: cmRes.journal.length,
        ...(modifiedPaths.length > 0 ? { modifiedPaths } : {}),
        ...(cmRes.errorHint ? { errorHint: cmRes.errorHint } : {}),
      };
      return {
        toolStatus: cmRes.ok ? 'completed' : 'failed',
        isError: !cmRes.ok,
        ...(modifiedPaths.length > 0 ? { modifiedPaths, diffStat } : {}),
        ...(cmRes.checkpoints && cmRes.checkpoints.length > 0 ? { checkpoints: cmRes.checkpoints } : {}),
        content: JSON.stringify(summary),
      };
    }

    const needsMemory = call.name === 'memory_manage';
    const needsSkills = call.name === 'skill_view' || call.name === 'skill_manage';
    const invalidateFileCaches = () => {
      lastKnownContentByPath?.clear();
      readTokensByPath.clear();
    };
    const extOutcome = await dispatchExtendedProductionTool({
      call,
      decision,
      workspace,
      hostHandlers,
      memoryStore: params.memoryStore ?? (needsMemory ? new DeclarativeMemoryStore() : (undefined as unknown as DeclarativeMemoryStorePort)),
      skillsRegistry: params.skillsRegistry ?? (needsSkills ? new SkillsRegistry() : (undefined as unknown as SkillsRegistryPort)),
      signal,
      onInvalidateFileCaches: invalidateFileCaches,
    });
    if (extOutcome) {
      if (extOutcome.invalidateFileCaches) invalidateFileCaches();
      return extOutcome;
    }

    return { toolStatus: 'failed', isError: true, content: `Unknown tool "${call.name}".` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { toolStatus: 'failed', isError: true, content: `Tool execution error (${call.name}): ${message}` };
  }
}
