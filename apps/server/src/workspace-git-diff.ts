/**
 * Osmat v2.7.6 — Safe Read-Only Workspace Git Diff Collector (`workspace-git-diff.ts`).
 * Reads working-tree + staged + untracked text diffs inside a validated workspace directory,
 * strictly excluding sensitive files (`.env`, private keys, credentials, `.git`, `.ssh`).
 * Author: Tanner
 */
import { execFile, spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { buildUnifiedDiffPatch } from '@osmat/harness';
import { decodeUtf8Prefix, mapWithConcurrency, pathExists, readFilePrefix, safeRealpathAsync } from './workspace-fs-helpers.js';
import { hasForbiddenPathSegment, isPathInsideRoot, isSensitivePreviewFile } from './workspace-path-guard.js';

export interface WorkspaceGitFileDiff {
  filePath: string;
  oldPath?: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';
  added: number;
  removed: number;
  patch: string;
  truncated?: boolean;
}

export interface WorkspaceGitDiffResponse {
  ok: boolean;
  error?: string;
  message?: string;
  workspacePath: string;
  isGitRepo: boolean;
  branch?: string;
  totalAdded: number;
  totalRemoved: number;
  files: WorkspaceGitFileDiff[];
  truncatedFiles?: number;
}

interface ParsedDiffEntry {
  added: number;
  removed: number;
  patch: string;
  truncated: boolean;
}

interface GitStatusEntry {
  xy: string;
  path: string;
  oldPath?: string;
}

const MAX_FILES = 60;
const MAX_PATCH_LINES_PER_FILE = 320;
const MAX_UNTRACKED_BYTES = 48 * 1024;
const MAX_FALLBACK_STREAM_BYTES = 64 * 1024;
const MAX_FALLBACK_LINE_CHARS = 4096;
const UNTRACKED_READ_CONCURRENCY = 12;
const FALLBACK_DIFF_CONCURRENCY = 4;
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function isSensitiveRelPath(relPath: string): boolean {
  return hasForbiddenPathSegment(relPath) || isSensitivePreviewFile(relPath);
}

function execGit(
  cwd: string,
  args: string[],
  timeoutMs = 4_000,
): Promise<{ ok: boolean; stdout: string; stderr?: string; maxBufferExceeded?: boolean }> {
  return new Promise((done) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', ...args],
      { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (err as NodeJS.ErrnoException).code : undefined;
        done({
          ok: !err,
          stdout: String(stdout ?? ''),
          ...(err && stderr ? { stderr: String(stderr) } : {}),
          ...(code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? { maxBufferExceeded: true } : {}),
        });
      },
    );
  });
}

function unquoteGitPath(raw: string): string {
  const s = raw.trim();
  if (!(s.startsWith('"') && s.endsWith('"') && s.length >= 2)) return s;
  const inner = s.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      if (/^[0-7]{3}/.test(inner.slice(i + 1, i + 4))) {
        bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
        i += 3;
        continue;
      }
      const escMap: Record<string, number> = { '"': 34, '\\': 92, t: 9, n: 10, r: 13 };
      if (next in escMap) {
        bytes.push(escMap[next]!);
        i += 1;
        continue;
      }
    }
    const buf = Buffer.from(ch, 'utf8');
    for (const b of buf) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8');
}

function parseGitStatusZ(stdout: string): GitStatusEntry[] {
  if (!stdout) return [];
  const tokens = stdout.split('\0');
  const entries: GitStatusEntry[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.length < 4) continue;
    const xy = token.slice(0, 2);
    const path = token.slice(3).replace(/\\/g, '/');
    const isRenameOrCopy = xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C';
    let oldPath: string | undefined;
    if (isRenameOrCopy && i + 1 < tokens.length) {
      i += 1;
      oldPath = tokens[i]!.replace(/\\/g, '/');
    }
    if (path) entries.push({ xy, path, ...(oldPath ? { oldPath } : {}) });
  }
  return entries;
}

function buildBinaryPatch(filePath: string, isAdded: boolean, isDeleted: boolean, oldFilePath?: string): string {
  const norm = filePath.replace(/\\/g, '/');
  const oldHdr = isAdded ? '/dev/null' : `a/${(oldFilePath ?? filePath).replace(/\\/g, '/')}`;
  const newHdr = isDeleted ? '/dev/null' : `b/${norm}`;
  return `--- ${oldHdr}\n+++ ${newHdr}\n@@ -0,0 +0,0 @@\n(binary file)`;
}

function resolveParsedRenameDiff(
  parsed: Map<string, ParsedDiffEntry>,
  gitPath: string,
  oldGitPath?: string,
): ParsedDiffEntry | undefined {
  const newEntry = parsed.get(gitPath);
  const oldEntry = oldGitPath && oldGitPath !== gitPath ? parsed.get(oldGitPath) : undefined;
  if (!newEntry || !oldEntry) return newEntry ?? oldEntry;
  const isBinary = (e: ParsedDiffEntry) => e.added === 0 && e.removed === 0 && e.patch.endsWith('\n(binary file)');
  if (isBinary(oldEntry) && isBinary(newEntry)) {
    return { added: 0, removed: 0, patch: buildBinaryPatch(gitPath, false, false, oldGitPath), truncated: false };
  }
  const trimMarker = (patch: string) =>
    patch.split('\n').filter((line, idx, arr) => !(idx === arr.length - 1 && line === '... (diff patch truncated)'));
  const lines = [...trimMarker(oldEntry.patch), ...trimMarker(newEntry.patch)];
  const truncated = oldEntry.truncated || newEntry.truncated || lines.length > MAX_PATCH_LINES_PER_FILE;
  if (lines.length > MAX_PATCH_LINES_PER_FILE) lines.length = MAX_PATCH_LINES_PER_FILE;
  if (truncated) lines.push('... (diff patch truncated)');
  return {
    added: oldEntry.added + newEntry.added,
    removed: oldEntry.removed + newEntry.removed,
    patch: lines.join('\n'),
    truncated,
  };
}

function firstStderrLine(...stderrs: Array<string | undefined>): string | undefined {
  for (const stderr of stderrs) {
    const line = stderr?.trim().split(/\r?\n/)[0]?.trim().slice(0, 240);
    if (line) return line;
  }
  return undefined;
}

function parseUnquotedDiffGitHeaderPath(line: string): string {
  if (line.startsWith('a/') && line.length >= 7 && (line.length - 5) % 2 === 0) {
    const halfLen = (line.length - 5) / 2;
    if (line.slice(2 + halfLen, 2 + halfLen + 3) === ' b/') {
      const left = line.slice(2, 2 + halfLen);
      const right = line.slice(2 + halfLen + 3);
      if (left && left === right) return unquoteGitPath(right);
    }
  }
  const headerMatch = /^a\/(.+?)\s+b\/(.+)$/.exec(line);
  return headerMatch?.[2] ? unquoteGitPath(headerMatch[2]) : '';
}

function splitMultiFileGitDiff(rawDiff: string): Map<string, ParsedDiffEntry> {
  const map = new Map<string, ParsedDiffEntry>();
  if (!rawDiff.trim()) return map;
  const chunks = rawDiff.split(/^diff --git /m).filter((c) => c.trim().length > 0);
  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    let diffHeaderPath = '';
    let renameFrom = '';
    let renameTo = '';
    let headerOldPath = '';
    let headerNewPath = '';
    let added = 0;
    let removed = 0;
    const kept: string[] = [];
    let truncated = false;
    let seenHeader = false;
    let inHunk = false;
    let isBinary = false;
    let binaryAdded = false;
    let binaryDeleted = false;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (i === 0) {
        const quotedHeader = /^"a\/((?:[^"\\]|\\.)+)"\s+"b\/((?:[^"\\]|\\.)+)"$/.exec(line);
        if (quotedHeader?.[2]) {
          diffHeaderPath = unquoteGitPath(`"${quotedHeader[2]}"`);
        } else {
          diffHeaderPath = parseUnquotedDiffGitHeaderPath(line);
        }
        continue;
      }
      if (!seenHeader) {
        if (line.startsWith('rename from ')) {
          renameFrom = unquoteGitPath(line.slice(12));
          continue;
        }
        if (line.startsWith('rename to ')) {
          renameTo = unquoteGitPath(line.slice(10));
          continue;
        }
        if (line.startsWith('Binary files ') && line.endsWith(' differ')) {
          isBinary = true;
          const body = line.slice('Binary files '.length, -' differ'.length);
          if (body.startsWith('/dev/null and ')) {
            binaryAdded = true;
            if (!diffHeaderPath) {
              const right = unquoteGitPath(body.slice('/dev/null and '.length));
              if (right && right !== '/dev/null') diffHeaderPath = right.replace(/^b\//, '');
            }
          } else if (body.endsWith(' and /dev/null')) {
            binaryDeleted = true;
            if (!diffHeaderPath) {
              const left = unquoteGitPath(body.slice(0, -' and /dev/null'.length));
              if (left && left !== '/dev/null') diffHeaderPath = left.replace(/^a\//, '');
            }
          } else if (!diffHeaderPath) {
            const binMatch = /^(.+?) and (b\/.+|"b\/(?:[^"\\]|\\.)+")$/.exec(body);
            if (binMatch?.[2]) {
              const right = unquoteGitPath(binMatch[2]);
              if (right && right !== '/dev/null') diffHeaderPath = right.replace(/^b\//, '');
            }
          }
          continue;
        }
        if (line === 'GIT binary patch') {
          isBinary = true;
          continue;
        }
      }
      if (!inHunk) {
        if (line.startsWith('+++ ')) {
          seenHeader = true;
          const p = unquoteGitPath(line.slice(4).trim()).replace(/^b\//, '');
          if (p && p !== '/dev/null') headerNewPath = p;
        } else if (line.startsWith('--- ')) {
          seenHeader = true;
          const p = unquoteGitPath(line.slice(4).trim()).replace(/^a\//, '');
          if (p && p !== '/dev/null') headerOldPath = p;
        } else if (line.startsWith('@@ ')) {
          seenHeader = true;
          inHunk = true;
        }
      } else if (line.startsWith('+')) {
        added += 1;
      } else if (line.startsWith('-')) {
        removed += 1;
      }
      if (!seenHeader) continue;

      if (kept.length < MAX_PATCH_LINES_PER_FILE) {
        kept.push(line);
      } else {
        truncated = true;
      }
    }

    const filePath = renameTo || headerNewPath || headerOldPath || diffHeaderPath;
    const normPath = filePath.replace(/\\/g, '/');
    if (!normPath || isSensitiveRelPath(normPath) || (renameFrom && isSensitiveRelPath(renameFrom))) continue;
    if (!seenHeader && isBinary) {
      map.set(normPath, {
        added: 0,
        removed: 0,
        patch: buildBinaryPatch(normPath, binaryAdded, binaryDeleted),
        truncated: false,
      });
      continue;
    }
    if (!seenHeader) continue;
    if (truncated) kept.push('... (diff patch truncated)');
    map.set(normPath, {
      added,
      removed,
      patch: kept.join('\n'),
      truncated,
    });
  }
  return map;
}

function streamBoundedGitDiff(cwd: string, args: string[], timeoutMs = 4_000): Promise<string> {
  return new Promise((done) => {
    const child = spawn('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish();
    }, timeoutMs);
    timer.unref();
    child.stdout.on('data', (buf: Buffer) => {
      if (settled) return;
      const remain = MAX_FALLBACK_STREAM_BYTES - totalBytes;
      if (remain > 0) {
        chunks.push(buf.length <= remain ? buf : buf.subarray(0, remain));
        totalBytes += Math.min(buf.length, remain);
      }
      if (totalBytes >= MAX_FALLBACK_STREAM_BYTES) {
        try { child.kill(); } catch { /* ignore */ }
        finish();
      }
    });
    child.on('error', finish);
    child.on('close', finish);
  });
}

function parseNumstatOutput(stdout: string): { added: number; removed: number; isBinary: boolean } {
  let added = 0;
  let removed = 0;
  let isBinary = false;
  if (!stdout.trim()) return { added, removed, isBinary };
  for (const line of stdout.trim().split(/\r?\n/)) {
    const parts = line.split('\t');
    if (parts.length < 2) continue;
    if (parts[0] === '-' && parts[1] === '-') {
      isBinary = true;
    } else {
      added += Number.parseInt(parts[0]!, 10) || 0;
      removed += Number.parseInt(parts[1]!, 10) || 0;
    }
  }
  return { added, removed, isBinary };
}

async function collectSingleFileFallbackDiff(
  gitRoot: string,
  hasHead: boolean,
  gitRelPath: string,
  oldGitRelPath?: string,
): Promise<ParsedDiffEntry | null> {
  const pathArgs = oldGitRelPath && oldGitRelPath !== gitRelPath ? ['--', oldGitRelPath, gitRelPath] : ['--', gitRelPath];
  const baseRef = hasHead ? 'HEAD' : EMPTY_TREE_SHA;
  const refDiffArgs = ['diff', baseRef, '--unified=3', '--no-color', '--no-ext-diff', ...pathArgs];
  const unstagedArgs = ['diff', '--unified=3', '--no-color', '--no-ext-diff', ...pathArgs];
  const cachedArgs = ['diff', '--cached', '--unified=3', '--no-color', '--no-ext-diff', ...pathArgs];

  let useRefDiff = true;
  let overflowed = false;
  let stagedOverflowed = false;

  const refRes = await execGit(gitRoot, refDiffArgs);
  if (refRes.ok) {
    const parsed = splitMultiFileGitDiff(refRes.stdout);
    return resolveParsedRenameDiff(parsed, gitRelPath, oldGitRelPath) ?? parsed.values().next().value ?? null;
  }
  if (refRes.maxBufferExceeded) {
    overflowed = true;
  } else if (!hasHead) {
    useRefDiff = false;
    const [staged, unstaged] = await Promise.all([
      execGit(gitRoot, cachedArgs),
      execGit(gitRoot, unstagedArgs),
    ]);
    stagedOverflowed = Boolean(staged.maxBufferExceeded);
    overflowed = stagedOverflowed || Boolean(unstaged.maxBufferExceeded);
    if (!overflowed && (staged.ok || unstaged.ok)) {
      const stagedParsed = staged.ok ? splitMultiFileGitDiff(staged.stdout) : new Map<string, ParsedDiffEntry>();
      const unstagedParsed = unstaged.ok ? splitMultiFileGitDiff(unstaged.stdout) : new Map<string, ParsedDiffEntry>();
      const hit =
        stagedParsed.get(gitRelPath) ??
        unstagedParsed.get(gitRelPath) ??
        stagedParsed.values().next().value ??
        unstagedParsed.values().next().value ??
        null;
      if (hit) return hit;
    }
  }

  // Oversized single file: fetch accurate line counts via --numstat and a bounded diff preview
  const streamArgs = useRefDiff ? refDiffArgs : (stagedOverflowed ? cachedArgs : unstagedArgs);
  const [numResList, snippet] = await Promise.all([
    useRefDiff
      ? execGit(gitRoot, ['diff', baseRef, '--numstat', '--no-ext-diff', ...pathArgs]).then((r) => [r])
      : Promise.all([
        execGit(gitRoot, ['diff', '--cached', '--numstat', '--no-ext-diff', ...pathArgs]),
        execGit(gitRoot, ['diff', '--numstat', '--no-ext-diff', ...pathArgs]),
      ]),
    streamBoundedGitDiff(gitRoot, streamArgs),
  ]);

  let added = 0;
  let removed = 0;
  let isBinary = false;
  for (const numRes of numResList) {
    if (!numRes.ok) continue;
    const stats = parseNumstatOutput(numRes.stdout);
    added += stats.added;
    removed += stats.removed;
    if (stats.isBinary) isBinary = true;
  }
  if (isBinary) {
    return { added: 0, removed: 0, patch: buildBinaryPatch(gitRelPath, false, false, oldGitRelPath), truncated: false };
  }

  const parsedSnippet = splitMultiFileGitDiff(snippet);
  const hit = resolveParsedRenameDiff(parsedSnippet, gitRelPath, oldGitRelPath) ?? parsedSnippet.values().next().value;
  if (hit) {
    const boundedLines = hit.patch
      .split('\n')
      .slice(0, MAX_PATCH_LINES_PER_FILE)
      .map((l) => (l.length > MAX_FALLBACK_LINE_CHARS ? `${l.slice(0, MAX_FALLBACK_LINE_CHARS)}...` : l));
    if (boundedLines[boundedLines.length - 1] !== '... (diff patch truncated)') {
      boundedLines.push('... (diff patch truncated)');
    }
    return {
      added: added || hit.added,
      removed: removed || hit.removed,
      patch: boundedLines.join('\n'),
      truncated: true,
    };
  }

  return {
    added,
    removed,
    patch: `--- a/${gitRelPath}\n+++ b/${gitRelPath}\n@@ -0,0 +0,0 @@\n... (diff patch truncated)`,
    truncated: true,
  };
}

async function readUntrackedFileDiff(
  rootDir: string,
  realRoot: string,
  relPath: string,
): Promise<WorkspaceGitFileDiff | null> {
  if (isSensitiveRelPath(relPath)) return null;
  const realTarget = await realpath(resolve(rootDir, relPath)).catch(() => null);
  if (!realTarget || !isPathInsideRoot(realRoot, realTarget) || isSensitiveRelPath(relative(realRoot, realTarget))) return null;
  const prefix = await readFilePrefix(realTarget, MAX_UNTRACKED_BYTES).catch(() => null);
  if (!prefix) return null;
  const { slice, truncated } = prefix;
  const normRel = relPath.replace(/\\/g, '/');
  const text = decodeUtf8Prefix(slice, truncated);
  if (text === null) {
    return {
      filePath: normRel,
      status: 'untracked',
      added: 0,
      removed: 0,
      patch: buildBinaryPatch(normRel, true, false),
    };
  }
  const built = buildUnifiedDiffPatch(normRel, '', text, false, {
    maxPatchLines: MAX_PATCH_LINES_PER_FILE,
  });
  const isTruncated = truncated || built.patch.endsWith('\n... (diff patch truncated)');
  return {
    filePath: normRel,
    status: 'untracked',
    added: built.additions,
    removed: built.deletions,
    patch: built.patch,
    ...(isTruncated ? { truncated: true } : {}),
  };
}

async function readRecreatedFileDiff(
  gitRoot: string,
  rootDir: string,
  realRoot: string,
  hasHead: boolean,
  gitRelPath: string,
  wsRelPath: string,
): Promise<WorkspaceGitFileDiff | null> {
  if (isSensitiveRelPath(wsRelPath) || isSensitiveRelPath(gitRelPath)) return null;
  const realTarget = await realpath(resolve(rootDir, wsRelPath)).catch(() => null);
  if (!realTarget || !isPathInsideRoot(realRoot, realTarget) || isSensitiveRelPath(relative(realRoot, realTarget))) return null;
  const prefix = await readFilePrefix(realTarget, MAX_UNTRACKED_BYTES).catch(() => null);
  if (!prefix) return null;
  const headRes = hasHead ? await execGit(gitRoot, ['show', `HEAD:${gitRelPath}`]) : { ok: false, stdout: '' };
  const normRel = wsRelPath.replace(/\\/g, '/');
  const text = decodeUtf8Prefix(prefix.slice, prefix.truncated);
  if (text === null || (headRes.ok && headRes.stdout.includes('\0'))) {
    return {
      filePath: normRel,
      status: 'modified',
      added: 0,
      removed: 0,
      patch: buildBinaryPatch(normRel, false, false),
    };
  }
  if (headRes.maxBufferExceeded) {
    return {
      filePath: normRel,
      status: 'modified',
      added: 0,
      removed: 0,
      patch: `--- a/${normRel}\n+++ b/${normRel}\n@@ -0,0 +0,0 @@\n... (diff patch truncated)`,
      truncated: true,
    };
  }
  const built = buildUnifiedDiffPatch(normRel, headRes.ok ? headRes.stdout : '', text, headRes.ok, {
    maxPatchLines: MAX_PATCH_LINES_PER_FILE,
  });
  const isTruncated = prefix.truncated || built.patch.endsWith('\n... (diff patch truncated)');
  return {
    filePath: normRel,
    status: 'modified',
    added: built.additions,
    removed: built.deletions,
    patch: built.patch,
    ...(isTruncated ? { truncated: true } : {}),
  };
}

export async function collectWorkspaceGitDiff(workspaceDir: string): Promise<WorkspaceGitDiffResponse> {
  if (!workspaceDir || !(await pathExists(workspaceDir))) {
    return {
      ok: false,
      error: 'workspace_missing',
      workspacePath: workspaceDir,
      isGitRepo: false,
      totalAdded: 0,
      totalRemoved: 0,
      files: [],
    };
  }
  const probe = await execGit(workspaceDir, ['rev-parse', '--show-toplevel']);
  if (!probe.ok || !probe.stdout.trim()) {
    return { ok: true, workspacePath: workspaceDir, isGitRepo: false, totalAdded: 0, totalRemoved: 0, files: [] };
  }
  const gitRoot = probe.stdout.trim();
  const [realGitRootResolved, realWorkspaceDirResolved] = await Promise.all([
    safeRealpathAsync(gitRoot),
    safeRealpathAsync(workspaceDir),
  ]);
  const realGitRoot = realGitRootResolved ?? resolve(gitRoot);
  const realWorkspaceDir = realWorkspaceDirResolved ?? resolve(workspaceDir);
  const rawSub = relative(realGitRoot, realWorkspaceDir).replace(/\\/g, '/');
  const subPrefix = rawSub && rawSub !== '.' && !rawSub.startsWith('..') ? rawSub.replace(/\/+$/, '') : '';
  const pathspecArgs = subPrefix ? ['--', subPrefix] : [];

  const toWorkspaceRelPath = (gitRelPath: string): string | null => {
    const norm = gitRelPath.replace(/\\/g, '/');
    if (!subPrefix) return norm;
    if (norm.startsWith(`${subPrefix}/`)) return norm.slice(subPrefix.length + 1);
    return null;
  };

  const [branchRes, statusRes, headCheck] = await Promise.all([
    execGit(gitRoot, ['branch', '--show-current']),
    execGit(gitRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all', ...pathspecArgs]),
    execGit(gitRoot, ['rev-parse', '--verify', 'HEAD']),
  ]);
  if (!statusRes.ok) {
    const error = statusRes.maxBufferExceeded ? 'git_status_truncated' : 'git_status_failed';
    const message = firstStderrLine(statusRes.stderr);
    return {
      ok: false,
      error,
      ...(message ? { message } : {}),
      workspacePath: workspaceDir,
      isGitRepo: true,
      totalAdded: 0,
      totalRemoved: 0,
      files: [],
    };
  }
  const branch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : undefined;

  const baseRef = headCheck.ok ? 'HEAD' : EMPTY_TREE_SHA;
  let bulkMaxBufferExceeded = false;
  let forcePerFileFallback = false;
  let parsedDiffs = new Map<string, ParsedDiffEntry>();
  const diffRes = await execGit(gitRoot, ['diff', baseRef, '--unified=3', '--no-color', '--no-ext-diff', ...pathspecArgs]);
  if (diffRes.ok) {
    parsedDiffs = splitMultiFileGitDiff(diffRes.stdout);
  } else if (diffRes.maxBufferExceeded) {
    bulkMaxBufferExceeded = true;
  } else if (!headCheck.ok) {
    const [unstaged, staged] = await Promise.all([
      execGit(gitRoot, ['diff', '--unified=3', '--no-color', '--no-ext-diff', ...pathspecArgs]),
      execGit(gitRoot, ['diff', '--cached', '--unified=3', '--no-color', '--no-ext-diff', ...pathspecArgs]),
    ]);
    if (unstaged.maxBufferExceeded || staged.maxBufferExceeded) {
      bulkMaxBufferExceeded = true;
      forcePerFileFallback = true;
    } else if (!unstaged.ok && !staged.ok) {
      const message = firstStderrLine(staged.stderr, unstaged.stderr, diffRes.stderr);
      return {
        ok: false,
        error: 'git_diff_failed',
        ...(message ? { message } : {}),
        workspacePath: workspaceDir,
        isGitRepo: true,
        totalAdded: 0,
        totalRemoved: 0,
        files: [],
      };
    }
    const stagedDiffs = staged.ok ? splitMultiFileGitDiff(staged.stdout) : new Map<string, ParsedDiffEntry>();
    const unstagedDiffs = unstaged.ok ? splitMultiFileGitDiff(unstaged.stdout) : new Map<string, ParsedDiffEntry>();
    parsedDiffs = stagedDiffs;
    for (const [k, v] of unstagedDiffs.entries()) {
      if (!parsedDiffs.has(k)) parsedDiffs.set(k, v);
    }
  } else {
    const message = firstStderrLine(diffRes.stderr);
    return {
      ok: false,
      error: 'git_diff_failed',
      ...(message ? { message } : {}),
      workspacePath: workspaceDir,
      isGitRepo: true,
      totalAdded: 0,
      totalRemoved: 0,
      files: [],
    };
  }
  const files: WorkspaceGitFileDiff[] = [];
  const pendingIndexByGitPath = new Map<string, number>();
  const consumedDiffPaths = new Set<string>();
  let truncatedFiles = 0;

  const statusEntries = parseGitStatusZ(statusRes.stdout);
  const pending: Array<{
    xy: string;
    gitPath: string;
    wsRelPath: string;
    oldGitPath?: string;
    wsOldPath?: string;
    recreated?: boolean;
  }> = [];
  for (const entry of statusEntries) {
    if (isSensitiveRelPath(entry.path) || (entry.oldPath && isSensitiveRelPath(entry.oldPath))) {
      consumedDiffPaths.add(entry.path);
      if (entry.oldPath) consumedDiffPaths.add(entry.oldPath);
      continue;
    }
    const wsRelPath = toWorkspaceRelPath(entry.path);
    if (!wsRelPath) continue;
    const existingIdx = pendingIndexByGitPath.get(entry.path);
    if (existingIdx !== undefined) {
      if (entry.xy === '??' && pending[existingIdx]!.xy === 'D ') {
        pending[existingIdx]!.recreated = true;
      }
      continue;
    }
    pendingIndexByGitPath.set(entry.path, pending.length);
    if (entry.xy.includes('R') && entry.oldPath) {
      consumedDiffPaths.add(entry.oldPath);
    }
    const wsOldPath = entry.oldPath ? toWorkspaceRelPath(entry.oldPath) ?? undefined : undefined;
    pending.push({
      xy: entry.xy,
      gitPath: entry.path,
      wsRelPath,
      ...(entry.oldPath ? { oldGitPath: entry.oldPath } : {}),
      ...(wsOldPath ? { wsOldPath } : {}),
    });
  }

  let cursor = 0;
  while (cursor < pending.length && files.length < MAX_FILES) {
    const slice = pending.slice(cursor, cursor + (MAX_FILES - files.length));
    cursor += slice.length;
    const localReadResults: Array<WorkspaceGitFileDiff | null> = [];
    const fallbackResults: Array<ParsedDiffEntry | null> = [];
    await mapWithConcurrency(slice, UNTRACKED_READ_CONCURRENCY, async (item, i) => {
      if (item.xy === '??') {
        localReadResults[i] = await readUntrackedFileDiff(workspaceDir, realWorkspaceDir, item.wsRelPath);
      } else if (item.recreated) {
        localReadResults[i] = await readRecreatedFileDiff(
          gitRoot,
          workspaceDir,
          realWorkspaceDir,
          headCheck.ok,
          item.gitPath,
          item.wsRelPath,
        );
      }
    });
    if (bulkMaxBufferExceeded) {
      await mapWithConcurrency(slice, FALLBACK_DIFF_CONCURRENCY, async (item, i) => {
        if (item.xy === '??' || item.recreated) return;
        const mergeOldPath = item.xy.includes('R') && item.oldGitPath && !pendingIndexByGitPath.has(item.oldGitPath) ? item.oldGitPath : undefined;
        const hasParsed = parsedDiffs.has(item.gitPath) || (Boolean(mergeOldPath) && parsedDiffs.has(mergeOldPath!));
        if (forcePerFileFallback || !hasParsed) {
          fallbackResults[i] = await collectSingleFileFallbackDiff(gitRoot, headCheck.ok, item.gitPath, mergeOldPath);
        }
      });
    }
    for (let i = 0; i < slice.length; i += 1) {
      const item = slice[i]!;
      if (item.xy === '??' || item.recreated) {
        const localDiff = localReadResults[i];
        if (localDiff) files.push(localDiff);
        continue;
      }
      const mergeOldPath = item.xy.includes('R') && item.oldGitPath && !pendingIndexByGitPath.has(item.oldGitPath) ? item.oldGitPath : undefined;
      const parsedHit = resolveParsedRenameDiff(parsedDiffs, item.gitPath, mergeOldPath);
      const hit = (forcePerFileFallback ? fallbackResults[i] : undefined) ?? parsedHit ?? fallbackResults[i] ?? undefined;
      const status: WorkspaceGitFileDiff['status'] =
        item.xy.includes('D')
          ? 'deleted'
          : item.xy.includes('R')
            ? 'renamed'
            : item.xy.includes('A')
              ? 'added'
              : 'modified';
      if (hit) {
        files.push({
          filePath: item.wsRelPath,
          ...(item.wsOldPath ? { oldPath: item.wsOldPath } : {}),
          status,
          added: hit.added,
          removed: hit.removed,
          patch: hit.patch,
          ...(hit.truncated ? { truncated: true } : {}),
        });
      } else {
        files.push({
          filePath: item.wsRelPath,
          ...(item.wsOldPath ? { oldPath: item.wsOldPath } : {}),
          status,
          added: 0,
          removed: 0,
          patch: `--- a/${item.wsRelPath}\n+++ b/${item.wsRelPath}\n@@ -0,0 +0,0 @@\n(${status})`,
        });
      }
    }
  }
  truncatedFiles += pending.length - cursor;

  for (const [gitPath, entry] of parsedDiffs.entries()) {
    if (pendingIndexByGitPath.has(gitPath) || consumedDiffPaths.has(gitPath) || isSensitiveRelPath(gitPath)) continue;
    const wsRelPath = toWorkspaceRelPath(gitPath);
    if (!wsRelPath) continue;
    if (files.length >= MAX_FILES) {
      truncatedFiles += 1;
      continue;
    }
    files.push({
      filePath: wsRelPath,
      status: 'modified',
      added: entry.added,
      removed: entry.removed,
      patch: entry.patch,
      ...(entry.truncated ? { truncated: true } : {}),
    });
  }

  const totalAdded = files.reduce((acc, f) => acc + f.added, 0);
  const totalRemoved = files.reduce((acc, f) => acc + f.removed, 0);

  return {
    ok: true,
    workspacePath: workspaceDir,
    isGitRepo: true,
    ...(branch ? { branch } : {}),
    totalAdded,
    totalRemoved,
    files,
    ...(truncatedFiles > 0 ? { truncatedFiles } : {}),
  };
}
