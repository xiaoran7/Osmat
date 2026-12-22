/**
 * Osmat v2.7.6 — Safe Read-Only Workspace Git Diff Collector (`workspace-git-diff.ts`).
 * Reads working-tree + staged + untracked text diffs inside a validated workspace directory,
 * strictly excluding sensitive files (`.env`, private keys, credentials, `.git`, `.ssh`).
 * Author: Tanner
 */
import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, relative, resolve } from 'node:path';
import { buildUnifiedDiffPatch } from '@osmat/harness';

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
  workspacePath: string;
  isGitRepo: boolean;
  branch?: string;
  totalAdded: number;
  totalRemoved: number;
  files: WorkspaceGitFileDiff[];
  truncatedFiles?: number;
}

const MAX_FILES = 60;
const MAX_PATCH_LINES_PER_FILE = 320;
const MAX_UNTRACKED_BYTES = 48 * 1024;
const MAX_FALLBACK_STREAM_BYTES = 64 * 1024;
const MAX_FALLBACK_LINE_CHARS = 4096;
const FORBIDDEN_SEGMENTS = new Set(['.git', '.osmat', '.osmat-data', '.ssh']);
const SENSITIVE_BASENAMES: readonly RegExp[] = [
  /^(?:\.env(?:\..+)?|.+\.env)$/i,
  /^\.dev\.vars(?:\..+)?$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519|ed25519_sk)$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i,
  /^(?:\.npmrc|\.pypirc|\.netrc|_netrc|\.git-credentials|keystore\.properties)$/i,
  /^(?:google-services\.json|GoogleService-Info\.plist|fcm-service-account.*\.json|.*firebase-adminsdk.*\.json|service-account.*\.json)$/i,
];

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

function isSensitiveRelPath(relPath: string): boolean {
  const parts = relPath.split(/[/\\]+/).filter(Boolean);
  for (const part of parts) {
    if (FORBIDDEN_SEGMENTS.has(part.trim().toLowerCase())) return true;
  }
  const leaf = basename(relPath).trim().replace(/[. ]+$/, '');
  return Boolean(leaf) && SENSITIVE_BASENAMES.some((re) => re.test(leaf));
}

function execGit(
  cwd: string,
  args: string[],
  timeoutMs = 4_000,
): Promise<{ ok: boolean; stdout: string; maxBufferExceeded?: boolean }> {
  return new Promise((done) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', ...args],
      { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        const code = err ? (err as NodeJS.ErrnoException).code : undefined;
        done({
          ok: !err,
          stdout: String(stdout ?? ''),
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

function buildBinaryPatch(filePath: string, isAdded: boolean, isDeleted: boolean): string {
  const norm = filePath.replace(/\\/g, '/');
  const oldHdr = isAdded ? '/dev/null' : `a/${norm}`;
  const newHdr = isDeleted ? '/dev/null' : `b/${norm}`;
  return `--- ${oldHdr}\n+++ ${newHdr}\n@@ -0,0 +0,0 @@\n(binary file)`;
}

function splitMultiFileGitDiff(rawDiff: string): Map<string, ParsedDiffEntry> {
  const map = new Map<string, ParsedDiffEntry>();
  if (!rawDiff.trim()) return map;
  const chunks = rawDiff.split(/^diff --git /m).filter((c) => c.trim().length > 0);
  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    let filePath = '';
    let renameFrom = '';
    let added = 0;
    let removed = 0;
    const kept: string[] = [];
    let truncated = false;
    let seenHeader = false;
    let isBinary = false;
    let binaryAdded = false;
    let binaryDeleted = false;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (i === 0) {
        const headerMatch = /^(?:"?a\/(.+?)"?)\s+(?:"?b\/(.+)"?)$/.exec(line);
        if (headerMatch?.[2]) filePath = unquoteGitPath(headerMatch[2].replace(/^"|"$/g, (m) => m));
        continue;
      }
      if (!seenHeader) {
        if (line.startsWith('rename from ')) {
          renameFrom = unquoteGitPath(line.slice(12));
          continue;
        }
        if (line.startsWith('rename to ')) {
          filePath = unquoteGitPath(line.slice(10));
          continue;
        }
        if (line.startsWith('Binary files ') && line.endsWith(' differ')) {
          isBinary = true;
          const binMatch = /^Binary files (.+) and (.+) differ$/.exec(line);
          if (binMatch) {
            const left = unquoteGitPath(binMatch[1]!);
            const right = unquoteGitPath(binMatch[2]!);
            if (left === '/dev/null') binaryAdded = true;
            if (right === '/dev/null') binaryDeleted = true;
            if (right && right !== '/dev/null') filePath = right.replace(/^b\//, '');
            else if (left && left !== '/dev/null') filePath = left.replace(/^a\//, '');
          }
          continue;
        }
        if (line === 'GIT binary patch') {
          isBinary = true;
          continue;
        }
      }
      if (line.startsWith('+++ ')) {
        seenHeader = true;
        const p = unquoteGitPath(line.slice(4).trim()).replace(/^b\//, '');
        if (p && p !== '/dev/null') filePath = p;
      } else if (line.startsWith('--- ')) {
        seenHeader = true;
        if (!filePath) {
          const p = unquoteGitPath(line.slice(4).trim()).replace(/^a\//, '');
          if (p && p !== '/dev/null') filePath = p;
        }
      }
      if (!seenHeader) continue;

      if (line.startsWith('+') && !line.startsWith('+++')) added += 1;
      else if (line.startsWith('-') && !line.startsWith('---')) removed += 1;

      if (kept.length < MAX_PATCH_LINES_PER_FILE) {
        kept.push(line);
      } else {
        truncated = true;
      }
    }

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

async function collectSingleFileFallbackDiff(
  gitRoot: string,
  hasHead: boolean,
  gitRelPath: string,
  oldGitRelPath?: string,
): Promise<ParsedDiffEntry | null> {
  const pathArgs = oldGitRelPath && oldGitRelPath !== gitRelPath ? ['--', oldGitRelPath, gitRelPath] : ['--', gitRelPath];
  const baseArgs = hasHead
    ? ['diff', 'HEAD', '--unified=3', '--no-color', '--no-ext-diff', ...pathArgs]
    : ['diff', '--unified=3', '--no-color', '--no-ext-diff', ...pathArgs];

  let raw = '';
  let overflowed = false;
  if (hasHead) {
    const res = await execGit(gitRoot, baseArgs);
    if (res.ok) raw = res.stdout;
    else overflowed = Boolean(res.maxBufferExceeded);
  } else {
    const [staged, unstaged] = await Promise.all([
      execGit(gitRoot, ['diff', '--cached', '--unified=3', '--no-color', '--no-ext-diff', ...pathArgs]),
      execGit(gitRoot, baseArgs),
    ]);
    if (staged.ok || unstaged.ok) {
      raw = [staged.ok ? staged.stdout : '', unstaged.ok ? unstaged.stdout : ''].filter(Boolean).join('\n');
    }
    overflowed = Boolean(staged.maxBufferExceeded || unstaged.maxBufferExceeded);
  }

  if (raw && !overflowed) {
    const parsed = splitMultiFileGitDiff(raw);
    return parsed.get(gitRelPath) ?? parsed.values().next().value ?? null;
  }

  // Oversized single file: fetch accurate line counts via --numstat and a bounded diff preview
  const numstatArgs = hasHead
    ? ['diff', 'HEAD', '--numstat', '--no-ext-diff', ...pathArgs]
    : ['diff', '--cached', '--numstat', '--no-ext-diff', ...pathArgs];
  const [numRes, snippet] = await Promise.all([
    execGit(gitRoot, numstatArgs),
    streamBoundedGitDiff(gitRoot, baseArgs),
  ]);

  let added = 0;
  let removed = 0;
  let isBinary = false;
  if (numRes.ok && numRes.stdout.trim()) {
    for (const line of numRes.stdout.trim().split(/\r?\n/)) {
      const parts = line.split('\t');
      if (parts.length >= 2) {
        if (parts[0] === '-' && parts[1] === '-') {
          isBinary = true;
        } else {
          added += Number.parseInt(parts[0]!, 10) || 0;
          removed += Number.parseInt(parts[1]!, 10) || 0;
        }
      }
    }
  }
  if (isBinary) {
    return { added: 0, removed: 0, patch: buildBinaryPatch(gitRelPath, false, false), truncated: false };
  }

  const parsedSnippet = splitMultiFileGitDiff(snippet);
  const hit = parsedSnippet.get(gitRelPath) ?? parsedSnippet.values().next().value;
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

function readUntrackedFileDiff(rootDir: string, relPath: string): WorkspaceGitFileDiff | null {
  if (isSensitiveRelPath(relPath)) return null;
  const abs = resolve(rootDir, relPath);
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = realpathSync(rootDir);
    realTarget = realpathSync(abs);
  } catch {
    return null;
  }
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  if (normTarget !== normRoot && !normTarget.startsWith(`${normRoot}\\`) && !normTarget.startsWith(`${normRoot}/`)) {
    return null;
  }
  let st;
  try {
    st = statSync(realTarget);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;

  const bytesToRead = Math.min(st.size, MAX_UNTRACKED_BYTES);
  const buf = Buffer.alloc(bytesToRead);
  let bytesRead = 0;
  try {
    const fd = openSync(realTarget, 'r');
    try {
      if (bytesToRead > 0) bytesRead = readSync(fd, buf, 0, bytesToRead, 0);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  const slice = buf.subarray(0, bytesRead);
  const normRel = relPath.replace(/\\/g, '/');
  if (slice.includes(0)) {
    return {
      filePath: normRel,
      status: 'untracked',
      added: 0,
      removed: 0,
      patch: buildBinaryPatch(normRel, true, false),
    };
  }
  const text = slice.toString('utf8');
  const built = buildUnifiedDiffPatch(normRel, '', text, false, {
    maxPatchLines: MAX_PATCH_LINES_PER_FILE,
  });
  return {
    filePath: normRel,
    status: 'untracked',
    added: built.additions,
    removed: built.deletions,
    patch: built.patch,
    ...(st.size > MAX_UNTRACKED_BYTES ? { truncated: true } : {}),
  };
}

function safeRealpathOrResolve(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export async function collectWorkspaceGitDiff(workspaceDir: string): Promise<WorkspaceGitDiffResponse> {
  if (!workspaceDir || !existsSync(workspaceDir)) {
    return { ok: true, workspacePath: workspaceDir, isGitRepo: false, totalAdded: 0, totalRemoved: 0, files: [] };
  }
  const probe = await execGit(workspaceDir, ['rev-parse', '--show-toplevel']);
  if (!probe.ok || !probe.stdout.trim()) {
    return { ok: true, workspacePath: workspaceDir, isGitRepo: false, totalAdded: 0, totalRemoved: 0, files: [] };
  }
  const gitRoot = probe.stdout.trim();
  const realGitRoot = safeRealpathOrResolve(gitRoot);
  const realWorkspaceDir = safeRealpathOrResolve(workspaceDir);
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
  const branch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : undefined;

  let diffText = '';
  let bulkDiffFailed = false;
  if (headCheck.ok) {
    const diffRes = await execGit(gitRoot, ['diff', 'HEAD', '--unified=3', '--no-color', '--no-ext-diff', ...pathspecArgs]);
    if (diffRes.ok) diffText = diffRes.stdout;
    else bulkDiffFailed = true;
  } else {
    const [unstaged, staged] = await Promise.all([
      execGit(gitRoot, ['diff', '--unified=3', '--no-color', '--no-ext-diff', ...pathspecArgs]),
      execGit(gitRoot, ['diff', '--cached', '--unified=3', '--no-color', '--no-ext-diff', ...pathspecArgs]),
    ]);
    if (!unstaged.ok || !staged.ok) bulkDiffFailed = true;
    diffText = [staged.ok ? staged.stdout : '', unstaged.ok ? unstaged.stdout : ''].filter(Boolean).join('\n');
  }

  const parsedDiffs = splitMultiFileGitDiff(diffText);
  const files: WorkspaceGitFileDiff[] = [];
  const seenGitPaths = new Set<string>();
  let truncatedFiles = 0;

  const statusEntries = statusRes.ok ? parseGitStatusZ(statusRes.stdout) : [];
  for (const entry of statusEntries) {
    if (isSensitiveRelPath(entry.path) || (entry.oldPath && isSensitiveRelPath(entry.oldPath))) continue;
    const wsRelPath = toWorkspaceRelPath(entry.path);
    if (!wsRelPath || seenGitPaths.has(entry.path)) continue;
    seenGitPaths.add(entry.path);

    if (files.length >= MAX_FILES) {
      truncatedFiles += 1;
      continue;
    }

    if (entry.xy === '??') {
      const untracked = readUntrackedFileDiff(workspaceDir, wsRelPath);
      if (untracked) files.push(untracked);
      continue;
    }

    const wsOldPath = entry.oldPath ? toWorkspaceRelPath(entry.oldPath) ?? undefined : undefined;
    let hit = parsedDiffs.get(entry.path);
    if (!hit && bulkDiffFailed) {
      hit = (await collectSingleFileFallbackDiff(gitRoot, headCheck.ok, entry.path, entry.oldPath)) ?? undefined;
    }
    const status: WorkspaceGitFileDiff['status'] =
      entry.xy.includes('D')
        ? 'deleted'
        : entry.xy.includes('R')
          ? 'renamed'
          : entry.xy.includes('A')
            ? 'added'
            : 'modified';
    if (hit) {
      files.push({
        filePath: wsRelPath,
        ...(wsOldPath ? { oldPath: wsOldPath } : {}),
        status,
        added: hit.added,
        removed: hit.removed,
        patch: hit.patch,
        ...(hit.truncated ? { truncated: true } : {}),
      });
    } else {
      files.push({
        filePath: wsRelPath,
        ...(wsOldPath ? { oldPath: wsOldPath } : {}),
        status,
        added: 0,
        removed: 0,
        patch: `--- a/${wsRelPath}\n+++ b/${wsRelPath}\n@@ -0,0 +0,0 @@\n(${status})`,
      });
    }
  }

  for (const [gitPath, entry] of parsedDiffs.entries()) {
    if (seenGitPaths.has(gitPath) || isSensitiveRelPath(gitPath)) continue;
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
