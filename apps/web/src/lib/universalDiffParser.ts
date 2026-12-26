/**
 * Osmat v2.7.6 — Universal Multi-Agent Diff Extractor & Aggregator (`universalDiffParser.ts`).
 * Extracts accurate unified diffs across ALL agents:
 * - Claude Code (`Edit`, `MultiEdit`, `Write`, `NotebookEdit`, `structuredPatch`)
 * - Codex (`apply_patch` multi-file `*** Begin Patch`, `fileChange`, unified diffs)
 * - Antigravity (`edit_file` single & `Edits[]`, `write_file`, `replace_file_content`, `multi_replace_file_content`, `write_to_file`)
 * - Gemini CLI / OpenCode / Qwen / Kimi / Grok / Cursor / DeepSeek / ZCode / ACP (`replace`, `edit`, `str_replace`, `patch_file`, `create_file`, `delete_file`, `changes[]`, `<<<<<<< SEARCH`)
 * - Osmat Native (`edit_file`, `write_file`, `delete_file`, Myers `diffStat.patch`)
 * Author: Tanner
 */
import { buildUnifiedDiffPatch } from '@osmat/harness/unified-diff';
import {
  consumeHunkBudget,
  hasValidUnifiedDiff,
  isGitExtendedHeader,
  isOutsideHunkFileHeader,
  normalizeCodexPatchHunks,
  parseHunkHeader,
  stripLeadingUnifiedFileHeaders,
  type HunkBudget,
} from './unifiedDiffHunkHelpers';

export type DiffLineKind = 'add' | 'del' | 'hunk' | 'meta' | 'ctx';

export interface ParsedDiffLine {
  kind: DiffLineKind;
  text: string;
  oldLine?: number;
  newLine?: number;
}

export type ParsedDiffStatus = 'added' | 'modified' | 'deleted';

export interface ParsedDiffStats {
  added: number;
  removed: number;
  filePath: string;
  status: ParsedDiffStatus;
  patch: string;
  lines: ParsedDiffLine[];
}

export interface ExtractedToolDiffResult {
  diffs: ParsedDiffStats[];
  source: 'diff' | 'rawInput' | 'command' | 'output' | 'text';
}

export interface DiffableToolItem {
  kind?: string;
  title?: string;
  toolName?: string;
  command?: string;
  output?: string;
  outputText?: string;
  text?: string;
  diff?: string;
  rawInput?: Record<string, unknown>;
  diffStat?: { additions: number; deletions: number; patch?: string };
}

const REDACTED_RE = /\[local_path_redacted\]/gi;
const WRITE_TOOL_RE =
  /\b(?:write|write_file|write_to_file|create_file|create|new_file|save_file|overwrite_file|notebookedit|notebook_edit)\b/i;
const EDIT_TOOL_RE =
  /\b(?:edit|edit_file|multiedit|multi_edit|replace|replace_file_content|multi_replace_file_content|str_replace|str_replace_editor|patch|patch_file|apply_patch|apply_diff|search_replace|filechange|file_change|update_file|modify_file)\b|文件修改/i;
const DELETE_TOOL_RE = /\b(?:delete_file|remove_file|rm_file|unlink_file)\b/i;

function cleanFilePath(raw: string | undefined, fallback = ''): string {
  const s = (raw ?? '')
    .trim()
    .replace(/^['"`]|['"`]$/g, '')
    .replace(REDACTED_RE, '')
    .replace(/\\/g, '/')
    .replace(/^[ab]\//, '')
    .replace(/^\/+(?=[A-Za-z]:\/)/, '')
    .trim();
  if (s && s !== '/dev/null' && s !== 'dev/null') return s;
  const fb = fallback.trim();
  if (!fb) return 'file';
  const dotIdx = fb.indexOf('·');
  if (dotIdx >= 0) {
    const after = fb.slice(dotIdx + 1).trim();
    if (after && !REDACTED_RE.test(after)) return after.replace(/\\/g, '/');
  }
  const colonIdx = fb.indexOf(':');
  if (colonIdx >= 0) {
    const after = fb.slice(colonIdx + 1).trim();
    if (after && !REDACTED_RE.test(after)) return after.replace(/\\/g, '/');
  }
  return fb.replace(REDACTED_RE, '').trim() || 'file';
}

export function normalizePathKey(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  // Relative paths may belong to a case-sensitive remote filesystem. Only fold explicit Windows paths.
  return /^[A-Za-z]:\//.test(normalized) || /^\/\/[^/]+\/[^/]+(?:\/|$)/.test(normalized)
    ? normalized.toLowerCase()
    : normalized;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function pickString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string') return val;
  }
  return undefined;
}

function pickNonEmptyString(obj: Record<string, unknown>, keys: readonly string[], preserveWhitespace = false): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) return preserveWhitespace ? val : val.trim();
  }
  return undefined;
}

export function annotateUnifiedLines(
  rawLines: readonly string[],
  hunkBudgets?: ReadonlyMap<number, HunkBudget>,
): {
  lines: ParsedDiffLine[];
  added: number;
  removed: number;
} {
  let added = 0;
  let removed = 0;
  let oldNum: number | undefined;
  let newNum: number | undefined;
  const budget: HunkBudget = { oldRemaining: 0, newRemaining: 0 };
  const lines: ParsedDiffLine[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    if (line.startsWith('diff --git ')) {
      budget.oldRemaining = 0;
      budget.newRemaining = 0;
      oldNum = undefined;
      newNum = undefined;
      lines.push({ kind: 'meta', text: line });
      continue;
    }
    if (line.startsWith('@@')) {
      const h = parseHunkHeader(line);
      if (h) {
        oldNum = h.oldStart;
        newNum = h.newStart;
        budget.oldRemaining = h.oldCount;
        budget.newRemaining = h.newCount;
      } else {
        oldNum = undefined;
        newNum = undefined;
        const unnumberedBudget = hunkBudgets?.get(i);
        budget.oldRemaining = unnumberedBudget?.oldRemaining ?? 0;
        budget.newRemaining = unnumberedBudget?.newRemaining ?? 0;
      }
      lines.push({ kind: 'hunk', text: line });
      continue;
    }
    if (line.startsWith('\\ No newline') || line.startsWith('... (')) {
      lines.push({ kind: 'meta', text: line });
      continue;
    }

    const inHunk = budget.oldRemaining > 0 || budget.newRemaining > 0;
    if (!inHunk && (line.startsWith('index ') || isGitExtendedHeader(line) || isOutsideHunkFileHeader(rawLines, i))) {
      oldNum = undefined;
      newNum = undefined;
      lines.push({ kind: 'meta', text: line });
      continue;
    }
    if (line.startsWith('+')) {
      added += 1;
      lines.push({ kind: 'add', text: line, ...(newNum !== undefined ? { newLine: newNum } : {}) });
      if (newNum !== undefined) newNum += 1;
      consumeHunkBudget(budget, line);
      continue;
    }
    if (line.startsWith('-')) {
      removed += 1;
      lines.push({ kind: 'del', text: line, ...(oldNum !== undefined ? { oldLine: oldNum } : {}) });
      if (oldNum !== undefined) oldNum += 1;
      consumeHunkBudget(budget, line);
      continue;
    }
    lines.push({
      kind: 'ctx',
      text: line,
      ...(oldNum !== undefined ? { oldLine: oldNum } : {}),
      ...(newNum !== undefined ? { newLine: newNum } : {}),
    });
    if (oldNum !== undefined) oldNum += 1;
    if (newNum !== undefined) newNum += 1;
    consumeHunkBudget(budget, line);
  }

  return { lines, added, removed };
}

function extractDiffHeaderPath(headerLine: string): string {
  const raw = headerLine.slice(4);
  const tabIdx = raw.indexOf('\t');
  const pathPart = (tabIdx >= 0 ? raw.slice(0, tabIdx) : raw).trim();
  if (
    pathPart.length >= 2 &&
    ((pathPart.startsWith('"') && pathPart.endsWith('"')) ||
      (pathPart.startsWith("'") && pathPart.endsWith("'")) ||
      (pathPart.startsWith('`') && pathPart.endsWith('`')))
  ) {
    return pathPart.slice(1, -1).trim();
  }
  return pathPart;
}

function trimUnifiedPatch(raw: string): string {
  // Trailing spaces and tabs are hunk content; only remove terminal line delimiters.
  let end = raw.length;
  while (end > 0 && (raw[end - 1] === '\n' || raw[end - 1] === '\r')) end -= 1;
  return raw.slice(0, end).trimStart();
}

function buildParsedFromUnified(rawPatch: string, fallbackTitle = ''): ParsedDiffStats | null {
  const trimmed = trimUnifiedPatch(rawPatch);
  if (!trimmed) return null;
  const rawLines = trimmed.split(/\r?\n/);
  if (!hasValidUnifiedDiff(rawLines)) return null;

  let oldPath = '';
  let newPath = '';
  for (const line of rawLines) {
    if (line.startsWith('@@')) break;
    if (line.startsWith('--- ')) oldPath = extractDiffHeaderPath(line);
    else if (line.startsWith('+++ ')) newPath = extractDiffHeaderPath(line);
    if (oldPath && newPath) break;
  }
  const isOldNull = oldPath === '/dev/null' || oldPath === 'dev/null';
  const isNewNull = newPath === '/dev/null' || newPath === 'dev/null';
  const status: ParsedDiffStatus =
    isOldNull
      ? 'added'
      : isNewNull
        ? 'deleted'
        : 'modified';
  const filePath = cleanFilePath(!isNewNull && newPath ? newPath : oldPath, fallbackTitle);
  const { lines, added, removed } = annotateUnifiedLines(rawLines);
  if (lines.length === 0) return null;

  return {
    added,
    removed,
    filePath,
    status,
    patch: rawLines.join('\n'),
    lines,
  };
}

/**
 * Parses single-file OR multi-file standard unified diffs (`diff --git` or repeated `--- `/`+++ ` headers).
 */
export function parseAllUnifiedDiffs(raw: string | undefined, fallbackTitle = ''): ParsedDiffStats[] {
  const text = trimUnifiedPatch(raw ?? '');
  if (!text) return [];
  const rawLines = text.split(/\r?\n/);
  if (!hasValidUnifiedDiff(rawLines)) return [];

  const sections: string[][] = [];
  let current: string[] = [];
  const budget: HunkBudget = { oldRemaining: 0, newRemaining: 0 };

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    const isGitBoundary = line.startsWith('diff --git ');
    const isHeaderBoundary =
      budget.oldRemaining === 0 &&
      budget.newRemaining === 0 &&
      line.startsWith('--- ') &&
      i + 1 < rawLines.length &&
      rawLines[i + 1]!.startsWith('+++ ') &&
      current.some((l) => l.startsWith('@@') || l.startsWith('+++ '));

    if ((isGitBoundary || isHeaderBoundary) && current.length > 0) {
      sections.push(current);
      current = [];
    }
    if (isGitBoundary) {
      budget.oldRemaining = 0;
      budget.newRemaining = 0;
    }
    current.push(line);

    if (line.startsWith('@@')) {
      const h = parseHunkHeader(line);
      budget.oldRemaining = h ? h.oldCount : 0;
      budget.newRemaining = h ? h.newCount : 0;
    } else if (budget.oldRemaining > 0 || budget.newRemaining > 0) {
      consumeHunkBudget(budget, line);
    }
  }
  if (current.length > 0) sections.push(current);

  const results: ParsedDiffStats[] = [];
  for (const sec of sections) {
    const parsed = buildParsedFromUnified(sec.join('\n'), fallbackTitle);
    if (parsed) results.push(parsed);
  }
  return results;
}

/**
 * Parses Codex `apply_patch` (`*** Begin Patch` / `*** Update File:` / `*** Add File:` / `*** Delete File:`).
 * Supports multi-file patches inside a single tool call.
 */
export function parseCodexApplyPatch(raw: string | undefined, fallbackTitle = ''): ParsedDiffStats[] {
  const text = (raw ?? '').trim();
  if (!text || (!text.includes('*** Update File:') && !text.includes('*** Add File:') && !text.includes('*** Delete File:'))) {
    return [];
  }
  const rawLines = text.split(/\r?\n/);
  const out: ParsedDiffStats[] = [];

  let curPath = '';
  let curStatus: ParsedDiffStatus = 'modified';
  let curLines: string[] = [];

  const flush = () => {
    if (!curPath && curLines.length === 0) return;
    const filePath = cleanFilePath(curPath, fallbackTitle);
    const headerOld = curStatus === 'added' ? '--- /dev/null' : `--- a/${filePath}`;
    const headerNew = curStatus === 'deleted' ? '+++ /dev/null' : `+++ b/${filePath}`;
    const { lines: bodyLines, hunkBudgets } = normalizeCodexPatchHunks(curLines, curStatus);
    const rawPatchLines = [headerOld, headerNew, ...bodyLines];
    const shiftedBudgets =
      hunkBudgets.size > 0
        ? new Map(Array.from(hunkBudgets, ([idx, b]) => [idx + 2, b] as const))
        : undefined;
    const { lines, added, removed } = annotateUnifiedLines(rawPatchLines, shiftedBudgets);
    if (lines.length > 0) {
      out.push({
        added,
        removed,
        filePath,
        status: curStatus,
        patch: rawPatchLines.join('\n'),
        lines,
      });
    }
    curPath = '';
    curLines = [];
  };

  for (const line of rawLines) {
    if (line.startsWith('*** Begin Patch') || line.startsWith('*** End Patch') || line.startsWith('*** End of File')) {
      continue;
    }
    if (line.startsWith('*** Update File:')) {
      flush();
      curPath = line.slice('*** Update File:'.length).trim();
      curStatus = 'modified';
      continue;
    }
    if (line.startsWith('*** Add File:')) {
      flush();
      curPath = line.slice('*** Add File:'.length).trim();
      curStatus = 'added';
      continue;
    }
    if (line.startsWith('*** Delete File:')) {
      flush();
      curPath = line.slice('*** Delete File:'.length).trim();
      curStatus = 'deleted';
      continue;
    }
    if (line.startsWith('*** Move to:')) {
      const moved = line.slice('*** Move to:'.length).trim();
      if (moved) curPath = moved;
      continue;
    }
    if (curPath) {
      curLines.push(line);
    }
  }
  flush();
  return out;
}

/**
 * Parses `<<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE` blocks (Cursor / Qwen / Aider / OpenCode).
 */
export function parseSearchReplaceBlocks(raw: string | undefined, fallbackTitle = ''): ParsedDiffStats[] {
  const text = (raw ?? '').trim();
  if (!text || !text.includes('<<<<<<< SEARCH') || !text.includes('>>>>>>> REPLACE')) return [];
  const blockRe = /<<<<<<< SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>> REPLACE/g;
  const hunks: string[] = [];
  let totalAdd = 0;
  let totalDel = 0;
  const filePath = cleanFilePath('', fallbackTitle);
  let match: RegExpExecArray | null = blockRe.exec(text);
  while (match !== null) {
    const built = buildUnifiedDiffPatch(filePath, match[1] ?? '', match[2] ?? '', true, { maxPatchLines: 220 });
    totalAdd += built.additions;
    totalDel += built.deletions;
    const bodyLines = stripLeadingUnifiedFileHeaders(built.patch.split('\n'));
    hunks.push(...bodyLines);
    match = blockRe.exec(text);
  }
  if (hunks.length === 0) return [];
  const fullPatch = [`--- a/${filePath}`, `+++ b/${filePath}`, ...hunks].join('\n');
  const { lines } = annotateUnifiedLines(fullPatch.split('\n'));
  return [{ added: totalAdd, removed: totalDel, filePath, status: 'modified', patch: fullPatch, lines }];
}

function synthesizeReplacementDiff(
  filePath: string,
  pairs: ReadonlyArray<{ before: string; after: string }>,
): ParsedDiffStats | null {
  const valid = pairs.filter((p) => p.before !== p.after || p.before.length > 0 || p.after.length > 0);
  if (valid.length === 0) return null;

  const hunkLines: string[] = [];
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const pair of valid) {
    const built = buildUnifiedDiffPatch(filePath, pair.before, pair.after, true, {
      contextLines: 3,
      maxPatchLines: 240,
    });
    totalAdded += built.additions;
    totalRemoved += built.deletions;
    const body = stripLeadingUnifiedFileHeaders(built.patch.split('\n'));
    hunkLines.push(...body);
  }
  if (hunkLines.length === 0) return null;
  const fullPatch = [`--- a/${filePath}`, `+++ b/${filePath}`, ...hunkLines].join('\n');
  const { lines } = annotateUnifiedLines(fullPatch.split('\n'));
  return {
    added: totalAdded,
    removed: totalRemoved,
    filePath,
    status: 'modified',
    patch: fullPatch,
    lines,
  };
}

function synthesizeNewFileDiff(filePath: string, content: string): ParsedDiffStats {
  const built = buildUnifiedDiffPatch(filePath, '', content, false, { maxPatchLines: 240 });
  const { lines } = annotateUnifiedLines(built.patch.split('\n'));
  return {
    added: built.additions,
    removed: built.deletions,
    filePath,
    status: 'added',
    patch: built.patch,
    lines,
  };
}

function extractFilePathFromObject(obj: Record<string, unknown>, fallbackTitle = ''): string {
  const raw = pickNonEmptyString(obj, [
    'file_path',
    'filePath',
    'TargetFile',
    'target_file',
    'targetFile',
    'Path',
    'path',
    'notebook_path',
    'notebookPath',
    'filename',
    'file',
    'uri',
  ]);
  return cleanFilePath(raw, fallbackTitle);
}

function parseEditEntryObject(rec: Record<string, unknown>): { before: string; after: string } | null {
  const before = pickString(rec, [
    'old_string',
    'oldString',
    'oldText',
    'old_text',
    'old_str',
    'oldStr',
    'Target',
    'target',
    'TargetContent',
    'targetContent',
    'target_content',
    'search',
    'original',
    'before',
    'old',
  ]);
  const after = pickString(rec, [
    'new_string',
    'newString',
    'newText',
    'new_text',
    'new_str',
    'newStr',
    'Replacement',
    'replacement',
    'ReplacementContent',
    'replacementContent',
    'replacement_content',
    'replace',
    'after',
    'new',
  ]);
  if (before === undefined && after === undefined) return null;
  return { before: before ?? '', after: after ?? '' };
}

function parseStructuredPatchArray(filePath: string, rawArr: unknown): ParsedDiffStats | null {
  if (!Array.isArray(rawArr) || rawArr.length === 0) return null;
  const patchLines: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];
  let validHunks = 0;
  for (const hunk of rawArr) {
    const rec = asRecord(hunk);
    if (!rec || !Array.isArray(rec.lines)) continue;
    const oldStart = typeof rec.oldStart === 'number' ? rec.oldStart : 1;
    const oldLines = typeof rec.oldLines === 'number' ? rec.oldLines : 1;
    const newStart = typeof rec.newStart === 'number' ? rec.newStart : 1;
    const newLines = typeof rec.newLines === 'number' ? rec.newLines : 1;
    patchLines.push(`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`);
    for (const ln of rec.lines) {
      if (typeof ln === 'string') patchLines.push(ln);
    }
    validHunks += 1;
  }
  if (validHunks === 0) return null;
  return buildParsedFromUnified(patchLines.join('\n'), filePath);
}

function extractDiffsFromJsonObject(obj: Record<string, unknown>, toolTitle = ''): ParsedDiffStats[] {
  const results: ParsedDiffStats[] = [];
  const filePath = extractFilePathFromObject(obj, toolTitle);

  // 1. Embedded raw patch/diff string (Codex apply_patch JSON wrapper, ACP diff string, etc.)
  const embeddedPatch = pickNonEmptyString(obj, ['patch', 'diff', 'unified_diff', 'unifiedDiff', 'input'], true);
  if (embeddedPatch) {
    const codex = parseCodexApplyPatch(embeddedPatch, filePath);
    if (codex.length > 0) return codex;
    const unified = parseAllUnifiedDiffs(embeddedPatch, filePath);
    if (unified.length > 0) return unified;
    const sr = parseSearchReplaceBlocks(embeddedPatch, filePath);
    if (sr.length > 0) return sr;
  }

  // 2. Claude Code `structuredPatch`
  if (obj.structuredPatch) {
    const sp = parseStructuredPatchArray(filePath, obj.structuredPatch);
    if (sp) results.push(sp);
  }

  // 3. Multi-file `changes` / `files` array (Codex fileChange, ACP multi-file edit)
  const multiFiles = Array.isArray(obj.changes)
    ? obj.changes
    : Array.isArray(obj.files)
      ? obj.files
      : null;
  if (multiFiles && multiFiles.length > 0) {
    for (const entry of multiFiles) {
      const rec = asRecord(entry);
      if (!rec) continue;
      const subPath = extractFilePathFromObject(rec, filePath);
      const nested = extractDiffsFromJsonObject(rec, subPath);
      if (nested.length > 0) {
        results.push(...nested);
      }
    }
    if (results.length > 0) return results;
  }

  // 4. Multi-hunk array inside one file:
  //    Claude `MultiEdit` (`edits`), Antigravity `edit_file` (`Edits`),
  //    Antigravity `multi_replace_file_content` (`ReplacementChunks`), Osmat `edit_file` (`edits`), ACP (`chunks`/`hunks`)
  const editArray =
    (Array.isArray(obj.Edits) && obj.Edits) ||
    (Array.isArray(obj.edits) && obj.edits) ||
    (Array.isArray(obj.ReplacementChunks) && obj.ReplacementChunks) ||
    (Array.isArray(obj.replacement_chunks) && obj.replacement_chunks) ||
    (Array.isArray(obj.chunks) && obj.chunks) ||
    (Array.isArray(obj.replacements) && obj.replacements) ||
    null;
  if (editArray && editArray.length > 0) {
    const pairs: Array<{ before: string; after: string }> = [];
    for (const item of editArray) {
      const rec = asRecord(item);
      if (!rec) continue;
      const pair = parseEditEntryObject(rec);
      if (pair) pairs.push(pair);
    }
    const synth = synthesizeReplacementDiff(filePath, pairs);
    if (synth) return [synth];
  }

  // 5. Single replacement pair:
  //    Claude `Edit`, Antigravity `edit_file` / `replace_file_content`, Gemini `replace`,
  //    OpenCode / Cursor / Qwen / ACP `edit` / `str_replace`, Osmat `edit_file`
  const singlePair = parseEditEntryObject(obj);
  if (singlePair) {
    const synth = synthesizeReplacementDiff(filePath, [singlePair]);
    if (synth) return [synth];
  }

  // 6. Write / Create / NotebookEdit content (only when tool title or fields clearly indicate file creation/write)
  const contentStr = pickString(obj, [
    'Content',
    'content',
    'CodeContent',
    'code_content',
    'new_source',
    'newSource',
    'file_content',
    'fileContent',
    'new_content',
    'newContent',
  ]);
  const hasExplicitFileField = Boolean(
    pickNonEmptyString(obj, ['file_path', 'filePath', 'TargetFile', 'target_file', 'Path', 'path', 'notebook_path']),
  );
  const looksLikeWriteTool =
    WRITE_TOOL_RE.test(toolTitle) ||
    'CodeContent' in obj ||
    'new_source' in obj ||
    ('Content' in obj && hasExplicitFileField) ||
    (EDIT_TOOL_RE.test(toolTitle) && hasExplicitFileField);
  if (contentStr !== undefined && hasExplicitFileField && looksLikeWriteTool) {
    return [synthesizeNewFileDiff(filePath, contentStr)];
  }

  // 7. Delete file tool
  if (hasExplicitFileField && DELETE_TOOL_RE.test(toolTitle)) {
    const patch = `--- a/${filePath}\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-(file deleted)`;
    const { lines } = annotateUnifiedLines(patch.split('\n'));
    return [{ added: 0, removed: 1, filePath, status: 'deleted', patch, lines }];
  }

  return results;
}

export function parseJsonToolDiff(raw: string | Record<string, unknown> | undefined, toolTitle = ''): ParsedDiffStats[] {
  if (!raw) return [];
  if (typeof raw === 'object') {
    return extractDiffsFromJsonObject(raw, toolTitle);
  }
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) return [];
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
    const rec = asRecord(parsed);
    return rec ? extractDiffsFromJsonObject(rec, toolTitle) : [];
  } catch {
    return [];
  }
}

function extractDiffsFromTextBlob(raw: string | undefined, toolTitle = ''): ParsedDiffStats[] {
  const text = (raw ?? '').trim();
  if (!text) return [];
  const codex = parseCodexApplyPatch(text, toolTitle);
  if (codex.length > 0) return codex;
  const unified = parseAllUnifiedDiffs(raw, toolTitle);
  if (unified.length > 0) return unified;
  const sr = parseSearchReplaceBlocks(text, toolTitle);
  if (sr.length > 0) return sr;
  const jsonDiffs = parseJsonToolDiff(text, toolTitle);
  if (jsonDiffs.length > 0) return jsonDiffs;
  return [];
}

const toolDiffCache = new WeakMap<DiffableToolItem, ExtractedToolDiffResult | null>();

function computeAllToolDiffs(item: DiffableToolItem): ExtractedToolDiffResult | null {
  const title = item.title || item.toolName || '';

  if (item.diffStat?.patch) {
    const fromPatch = parseAllUnifiedDiffs(item.diffStat.patch, title);
    if (fromPatch.length > 0) {
      if (fromPatch.length === 1 && (item.diffStat.additions > 0 || item.diffStat.deletions > 0)) {
        fromPatch[0]!.added = Math.max(fromPatch[0]!.added, item.diffStat.additions);
        fromPatch[0]!.removed = Math.max(fromPatch[0]!.removed, item.diffStat.deletions);
      }
      return { diffs: fromPatch, source: 'diff' };
    }
  }

  if (item.diff) {
    const fromDiff = extractDiffsFromTextBlob(item.diff, title);
    if (fromDiff.length > 0) return { diffs: fromDiff, source: 'diff' };
  }

  if (item.rawInput) {
    const fromInput = parseJsonToolDiff(item.rawInput, title);
    if (fromInput.length > 0) return { diffs: fromInput, source: 'rawInput' };
  }

  if (item.command) {
    const fromCmd = extractDiffsFromTextBlob(item.command, title);
    if (fromCmd.length > 0) return { diffs: fromCmd, source: 'command' };
  }

  const output = item.output ?? item.outputText;
  if (output) {
    const fromOut = extractDiffsFromTextBlob(output, title);
    if (fromOut.length > 0) return { diffs: fromOut, source: 'output' };
  }

  if (item.text) {
    const fromText = extractDiffsFromTextBlob(item.text, title);
    if (fromText.length > 0) return { diffs: fromText, source: 'text' };
  }

  return null;
}

/**
 * Extracts all file diffs from any AgentHub or Osmat tool item across ALL supported agents.
 * Results (including `null` for non-diff items) are cached per immutable `DiffableToolItem` reference.
 */
export function extractAllToolDiffs(item: DiffableToolItem): ExtractedToolDiffResult | null {
  if (toolDiffCache.has(item)) {
    return toolDiffCache.get(item) ?? null;
  }
  const result = computeAllToolDiffs(item);
  toolDiffCache.set(item, result);
  return result;
}

interface AggregatedDiffAccumulator {
  stat: ParsedDiffStats;
  patchParts: string[];
}

/**
 * Aggregates multiple diff entries per normalized file path cleanly in linear O(K) time.
 */
export function aggregateFileDiffs(diffs: ReadonlyArray<ParsedDiffStats>): ParsedDiffStats[] {
  const byKey = new Map<string, AggregatedDiffAccumulator>();
  for (const d of diffs) {
    const key = normalizePathKey(d.filePath);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { stat: { ...d, lines: [...d.lines] }, patchParts: [d.patch] });
      continue;
    }
    const { stat, patchParts } = existing;
    stat.added += d.added;
    stat.removed += d.removed;
    if (d.status === 'deleted') stat.status = 'deleted';
    else if (stat.status === 'added' && d.status === 'modified') stat.status = 'added';
    // Append only hunk/content lines (avoid repeating duplicate --- / +++ headers on the same file)
    for (const ln of d.lines) {
      if (ln.kind !== 'meta' || (!ln.text.startsWith('--- ') && !ln.text.startsWith('+++ '))) {
        stat.lines.push(ln);
      }
    }
    patchParts.push(d.patch);
  }
  const result: ParsedDiffStats[] = [];
  for (const { stat, patchParts } of byKey.values()) {
    if (patchParts.length > 1) stat.patch = patchParts.join('\n');
    result.push(stat);
  }
  return result;
}

/**
 * Extracts and aggregates all file diffs across a flat list of AgentHub or Osmat transcript items.
 */
export function extractSessionDiffsFromItems(items: ReadonlyArray<DiffableToolItem>): ParsedDiffStats[] {
  const collected: ParsedDiffStats[] = [];
  for (const item of items) {
    if (item.kind && item.kind !== 'tool') continue;
    const res = extractAllToolDiffs(item);
    if (res && res.diffs.length > 0) {
      collected.push(...res.diffs);
    }
  }
  return aggregateFileDiffs(collected);
}
