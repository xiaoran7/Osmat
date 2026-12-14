/**
 * Osmat v2.7.6 — Isomorphic Multi-Hunk Myers Unified Diff Engine (`unified-diff.ts`).
 * Browser & Node safe (zero `node:*` imports).
 * Replaces naive single-window prefix/suffix slicing with exact line-level Myers SES diffing,
 * 3-line unified context hunks, accurate addition/deletion counts, and O(N) safety fallback for huge files.
 * Author: Tanner
 */

export interface UnifiedDiffResult {
  additions: number;
  deletions: number;
  patch: string;
}

export interface UnifiedDiffOptions {
  contextLines?: number;
  maxPatchLines?: number;
  maxMyersLines?: number;
  maxEditDistance?: number;
}

type DiffOpKind = 'eq' | 'del' | 'add';

interface DiffOp {
  kind: DiffOpKind;
  line: string;
  oldLine: number;
  newLine: number;
}

function normalizeNewlines(text: string): string {
  return text.indexOf('\r') === -1 ? text : text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function splitContentLines(norm: string, keepTrailingEmpty: boolean): string[] {
  if (norm.length === 0) return [];
  const trimmed = !keepTrailingEmpty && norm.endsWith('\n') ? norm.slice(0, -1) : norm;
  if (trimmed.length === 0) return keepTrailingEmpty ? [''] : [];
  return trimmed.split('\n');
}

/**
 * Exact Myers O((N + M) * D) shortest edit script over two line slices.
 * Returns null when the edit distance exceeds `maxD`, allowing a fast bounded fallback.
 */
function computeMyersOps(
  oldLines: readonly string[],
  newLines: readonly string[],
  oldBase: number,
  newBase: number,
  maxD: number,
): DiffOp[] | null {
  const n = oldLines.length;
  const m = newLines.length;
  const max = Math.min(n + m, maxD);
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];

  let foundD = -1;
  for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!)) {
        x = v[k + 1 + offset]!;
      } else {
        x = v[k - 1 + offset]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && oldLines[x] === newLines[y]) {
        x += 1;
        y += 1;
      }
      v[k + offset] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }

  if (foundD === -1) return null;

  const ops: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d -= 1) {
    const prevV = trace[d]!;
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && prevV[k - 1 + offset]! < prevV[k + 1 + offset]!)) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prevV[prevK + offset]!;
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      ops.push({ kind: 'eq', line: oldLines[x]!, oldLine: oldBase + x + 1, newLine: newBase + y + 1 });
    }
    if (x === prevX) {
      y -= 1;
      ops.push({ kind: 'add', line: newLines[y]!, oldLine: oldBase + x + 1, newLine: newBase + y + 1 });
    } else {
      x -= 1;
      ops.push({ kind: 'del', line: oldLines[x]!, oldLine: oldBase + x + 1, newLine: newBase + y + 1 });
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    ops.push({ kind: 'eq', line: oldLines[x]!, oldLine: oldBase + x + 1, newLine: newBase + y + 1 });
  }
  ops.reverse();
  return ops;
}

function buildHunks(
  allOps: readonly DiffOp[],
  contextLines: number,
  maxPatchLines?: number,
): string[] {
  const changedIndices: number[] = [];
  for (let i = 0; i < allOps.length; i += 1) {
    if (allOps[i]!.kind !== 'eq') changedIndices.push(i);
  }
  if (changedIndices.length === 0) return [];

  const ranges: Array<{ start: number; end: number }> = [];
  let curStart = Math.max(0, changedIndices[0]! - contextLines);
  let curEnd = Math.min(allOps.length - 1, changedIndices[0]! + contextLines);

  for (let i = 1; i < changedIndices.length; i += 1) {
    const idx = changedIndices[i]!;
    const nextStart = Math.max(0, idx - contextLines);
    const nextEnd = Math.min(allOps.length - 1, idx + contextLines);
    if (nextStart <= curEnd + 1) {
      curEnd = Math.max(curEnd, nextEnd);
    } else {
      ranges.push({ start: curStart, end: curEnd });
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }
  ranges.push({ start: curStart, end: curEnd });

  const lines: string[] = [];
  let truncated = false;

  for (const range of ranges) {
    const slice = allOps.slice(range.start, range.end + 1);
    let oldCount = 0;
    let newCount = 0;
    let oldStart = 0;
    let newStart = 0;
    for (const op of slice) {
      if (op.kind === 'eq') {
        if (oldStart === 0) oldStart = op.oldLine;
        if (newStart === 0) newStart = op.newLine;
        oldCount += 1;
        newCount += 1;
      } else if (op.kind === 'del') {
        if (oldStart === 0) oldStart = op.oldLine;
        if (newStart === 0) newStart = op.newLine;
        oldCount += 1;
      } else {
        if (oldStart === 0) oldStart = op.oldLine;
        if (newStart === 0) newStart = op.newLine;
        newCount += 1;
      }
    }
    if (oldCount === 0) oldStart = Math.max(0, oldStart - 1);
    if (newCount === 0) newStart = Math.max(0, newStart - 1);
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);

    for (const op of slice) {
      if (maxPatchLines && lines.length >= maxPatchLines) {
        truncated = true;
        break;
      }
      if (op.kind === 'eq') lines.push(` ${op.line}`);
      else if (op.kind === 'del') lines.push(`-${op.line}`);
      else lines.push(`+${op.line}`);
    }
    if (truncated) break;
  }

  if (truncated) {
    lines.push('... (diff patch truncated)');
  }
  return lines;
}

export function buildUnifiedDiffPatch(
  filePath: string,
  beforeContent: string,
  afterContent: string,
  existedBefore: boolean,
  options?: UnifiedDiffOptions,
): UnifiedDiffResult {
  const normBefore = normalizeNewlines(beforeContent);
  const normAfter = normalizeNewlines(afterContent);
  const contextLines = Math.max(0, Math.min(8, options?.contextLines ?? 3));
  const maxPatchLines = options?.maxPatchLines;
  const maxMyersLines = options?.maxMyersLines ?? 4_000;
  const maxEditDistance = options?.maxEditDistance ?? 1_200;

  if (existedBefore && normBefore === normAfter) {
    return {
      additions: 0,
      deletions: 0,
      patch: `--- a/${filePath}\n+++ b/${filePath}\n@@ -0,0 +0,0 @@`,
    };
  }

  const hasOld = existedBefore && normBefore.length > 0;
  const hasNew = normAfter.length > 0;

  if (!hasOld || !hasNew) {
    const removedSlice = hasOld ? splitContentLines(normBefore, false) : [];
    const addedSlice = hasNew ? splitContentLines(normAfter, false) : [];
    const oldHunkStart = removedSlice.length === 0 ? 0 : 1;
    const newHunkStart = addedSlice.length === 0 ? 0 : 1;
    const oldHeader = existedBefore ? `--- a/${filePath}` : '--- /dev/null';
    const newHeader = hasNew || !existedBefore ? `+++ b/${filePath}` : '+++ /dev/null';
    const patchLines: string[] = [
      oldHeader,
      newHeader,
      `@@ -${oldHunkStart},${removedSlice.length} +${newHunkStart},${addedSlice.length} @@`,
    ];
    const limit = maxPatchLines ?? Number.POSITIVE_INFINITY;
    let truncated = false;
    for (let i = 0; i < removedSlice.length; i += 1) {
      if (patchLines.length >= limit) {
        truncated = true;
        break;
      }
      patchLines.push(`-${removedSlice[i]!}`);
    }
    if (!truncated) {
      for (let i = 0; i < addedSlice.length; i += 1) {
        if (patchLines.length >= limit) {
          truncated = true;
          break;
        }
        patchLines.push(`+${addedSlice[i]!}`);
      }
    }
    if (truncated) patchLines.push('... (diff patch truncated)');
    return {
      additions: addedSlice.length,
      deletions: removedSlice.length,
      patch: patchLines.join('\n'),
    };
  }

  const onlyTrailingNlDiff =
    (normBefore === `${normAfter}\n` && !normAfter.endsWith('\n')) ||
    (normAfter === `${normBefore}\n` && !normBefore.endsWith('\n'));
  const oldLines = splitContentLines(normBefore, onlyTrailingNlDiff);
  const newLines = splitContentLines(normAfter, onlyTrailingNlDiff);

  // Fast O(N) common prefix & suffix trimming
  let prefix = 0;
  const minCount = Math.min(oldLines.length, newLines.length);
  while (prefix < minCount && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const oldMid = oldLines.slice(prefix, oldEnd);
  const newMid = newLines.slice(prefix, newEnd);

  let midOps: DiffOp[] | null = null;
  if (oldMid.length + newMid.length <= maxMyersLines) {
    midOps = computeMyersOps(oldMid, newMid, prefix, prefix, maxEditDistance);
  }
  if (!midOps) {
    midOps = [];
    for (let i = 0; i < oldMid.length; i += 1) {
      midOps.push({ kind: 'del', line: oldMid[i]!, oldLine: prefix + i + 1, newLine: prefix + 1 });
    }
    for (let j = 0; j < newMid.length; j += 1) {
      midOps.push({ kind: 'add', line: newMid[j]!, oldLine: prefix + oldMid.length + 1, newLine: prefix + j + 1 });
    }
  }

  const leadCtxStart = Math.max(0, prefix - contextLines);
  const tailCtxEnd = Math.min(oldLines.length, oldEnd + contextLines);
  const allOps: DiffOp[] = [];
  for (let i = leadCtxStart; i < prefix; i += 1) {
    allOps.push({ kind: 'eq', line: oldLines[i]!, oldLine: i + 1, newLine: i + 1 });
  }
  let additions = 0;
  let deletions = 0;
  for (const op of midOps) {
    if (op.kind === 'add') additions += 1;
    else if (op.kind === 'del') deletions += 1;
    allOps.push(op);
  }
  for (let i = oldEnd; i < tailCtxEnd; i += 1) {
    const newIdx = newEnd + (i - oldEnd);
    allOps.push({ kind: 'eq', line: oldLines[i]!, oldLine: i + 1, newLine: newIdx + 1 });
  }

  const hunkLines = buildHunks(allOps, contextLines, maxPatchLines ? Math.max(12, maxPatchLines - 2) : undefined);
  const header = [
    existedBefore ? `--- a/${filePath}` : '--- /dev/null',
    `+++ b/${filePath}`,
  ];
  return {
    additions,
    deletions,
    patch: [...header, ...hunkLines].join('\n'),
  };
}
