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
