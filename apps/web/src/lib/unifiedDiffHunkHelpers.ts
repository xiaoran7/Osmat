/**
 * Osmat — Unified Diff Hunk Budget & Git Extended Header Helpers (`unifiedDiffHunkHelpers.ts`).
 * Pure hunk-range parsing, remaining-line budget tracking, and outside-hunk header classification.
 * Author: Tanner
 */

export interface HunkBudget {
  oldRemaining: number;
  newRemaining: number;
}

export interface ParsedHunkHeader {
  oldStart: number;
  newStart: number;
  oldCount: number;
  newCount: number;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/;
const GIT_EXTENDED_HEADER_RE =
  /^(?:old mode |new mode |new file mode |deleted file mode |copy from |copy to |rename from |rename to |similarity index |dissimilarity index |Binary files |GIT binary patch$)/;
const FILE_HEADER_PATH_RE = /^(?:---|[+]{3}) (?:[ab]\/|\/dev\/null\b|dev\/null\b)/;

export function parseHunkHeader(line: string): ParsedHunkHeader | null {
  const m = HUNK_HEADER_RE.exec(line);
  if (!m) return null;
  return {
    oldStart: Number.parseInt(m[1]!, 10),
    oldCount: m[2] !== undefined ? Number.parseInt(m[2], 10) : 1,
    newStart: Number.parseInt(m[3]!, 10),
    newCount: m[4] !== undefined ? Number.parseInt(m[4], 10) : 1,
  };
}

export function consumeHunkBudget(budget: HunkBudget, line: string): void {
  if (line.startsWith('\\ No newline') || line.startsWith('... (')) return;
  if (line.startsWith('+')) {
    if (budget.newRemaining > 0) budget.newRemaining -= 1;
  } else if (line.startsWith('-')) {
    if (budget.oldRemaining > 0) budget.oldRemaining -= 1;
  } else {
    if (budget.oldRemaining > 0) budget.oldRemaining -= 1;
    if (budget.newRemaining > 0) budget.newRemaining -= 1;
  }
}

export function isGitExtendedHeader(line: string): boolean {
  return GIT_EXTENDED_HEADER_RE.test(line);
}

export function isOutsideHunkFileHeader(rawLines: readonly string[], idx: number): boolean {
  const line = rawLines[idx]!;
  if (line.startsWith('--- ')) {
    const prev = idx > 0 ? rawLines[idx - 1]! : '';
    return (
      (idx + 1 < rawLines.length && rawLines[idx + 1]!.startsWith('+++ ')) ||
      FILE_HEADER_PATH_RE.test(line) ||
      prev.startsWith('diff --git ') ||
      prev.startsWith('index ') ||
      isGitExtendedHeader(prev)
    );
  }
  if (line.startsWith('+++ ')) {
    return (
      (idx > 0 && rawLines[idx - 1]!.startsWith('--- ')) ||
      FILE_HEADER_PATH_RE.test(line)
    );
  }
  return false;
}

export function stripLeadingUnifiedFileHeaders(lines: readonly string[]): string[] {
  if (lines.length >= 2 && lines[0]!.startsWith('--- ') && lines[1]!.startsWith('+++ ')) {
    return lines.slice(2);
  }
  return lines.slice();
}

export function hasValidUnifiedDiff(lines: readonly string[]): boolean {
  return lines.some((line) => parseHunkHeader(line) !== null);
}

function countHunkBodyLines(bodyLines: readonly string[]): { oldCount: number; newCount: number } {
  let oldCount = 0;
  let newCount = 0;
  for (const line of bodyLines) {
    if (line.startsWith('\\ No newline') || line.startsWith('... (')) continue;
    if (line.startsWith('+')) {
      newCount += 1;
    } else if (line.startsWith('-')) {
      oldCount += 1;
    } else {
      oldCount += 1;
      newCount += 1;
    }
  }
  return { oldCount, newCount };
}

export interface NormalizedCodexHunks {
  lines: string[];
  hunkBudgets: Map<number, HunkBudget>;
}

export function normalizeCodexPatchHunks(
  rawBodyLines: readonly string[],
  status: 'added' | 'modified' | 'deleted' = 'modified',
): NormalizedCodexHunks {
  const out: string[] = [];
  const hunkBudgets = new Map<number, HunkBudget>();
  const firstHunkIdx = rawBodyLines.findIndex((line) => line.startsWith('@@'));

  const pushHeaderlessBlock = (bodyLines: readonly string[]): void => {
    const { oldCount, newCount } = countHunkBodyLines(bodyLines);
    if (status === 'added' || status === 'deleted') {
      const oldStart = oldCount === 0 ? 0 : 1;
      const newStart = newCount === 0 ? 0 : 1;
      out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...bodyLines);
    } else {
      hunkBudgets.set(out.length, { oldRemaining: oldCount, newRemaining: newCount });
      out.push('@@', ...bodyLines);
    }
  };

  if (firstHunkIdx < 0) {
    pushHeaderlessBlock(rawBodyLines);
    return { lines: out, hunkBudgets };
  }

  if (firstHunkIdx > 0) {
    pushHeaderlessBlock(rawBodyLines.slice(0, firstHunkIdx));
  }

  let idx = firstHunkIdx;
  while (idx < rawBodyLines.length) {
    const headerLine = rawBodyLines[idx]!;
    let end = idx + 1;
    while (end < rawBodyLines.length && !rawBodyLines[end]!.startsWith('@@')) {
      end += 1;
    }
    const bodyLines = rawBodyLines.slice(idx + 1, end);
    if (parseHunkHeader(headerLine)) {
      out.push(headerLine, ...bodyLines);
    } else {
      const { oldCount, newCount } = countHunkBodyLines(bodyLines);
      hunkBudgets.set(out.length, { oldRemaining: oldCount, newRemaining: newCount });
      out.push(headerLine, ...bodyLines);
    }
    idx = end;
  }

  return { lines: out, hunkBudgets };
}
