/**
 * Osmat v2.7.6 — Safe Read-Only Workspace Git Diff Collector (`workspace-git-diff.ts`).
 * Reads working-tree + staged + untracked text diffs inside a validated workspace directory,
 * strictly excluding sensitive files (`.env`, private keys, credentials, `.git`, `.ssh`).
 * Author: Tanner
 */
import { execFile } from 'node:child_process';
import { open, realpath, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { buildUnifiedDiffPatch } from '@osmat/harness';
import { mapWithConcurrency, pathExists } from './workspace-fs-helpers.js';

export interface WorkspaceGitFileDiff {
  filePath: string;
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
const UNTRACKED_READ_CONCURRENCY = 12;
const FORBIDDEN_SEGMENTS = new Set(['.git', '.osmat', '.osmat-data', '.ssh']);
const SENSITIVE_BASENAMES: readonly RegExp[] = [
  /^(?:\.env(?:\..+)?|.+\.env)$/i,
  /^\.dev\.vars(?:\..+)?$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519|ed25519_sk)$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i,
  /^(?:\.npmrc|\.pypirc|\.netrc|_netrc|\.git-credentials|keystore\.properties)$/i,
  /^(?:google-services\.json|GoogleService-Info\.plist|fcm-service-account.*\.json|.*firebase-adminsdk.*\.json|service-account.*\.json)$/i,
];

function isSensitiveRelPath(relPath: string): boolean {
  const parts = relPath.split(/[/\\]+/).filter(Boolean);
  for (const part of parts) {
    if (FORBIDDEN_SEGMENTS.has(part.trim().toLowerCase())) return true;
  }
  const leaf = basename(relPath).trim().replace(/[. ]+$/, '');
  return Boolean(leaf) && SENSITIVE_BASENAMES.some((re) => re.test(leaf));
}

function execGit(cwd: string, args: string[], timeoutMs = 4_000): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((done) => {
    execFile(
      'git',
      args,
      { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        done({ ok: !err, stdout: String(stdout ?? '') });
      },
    );
  });
}

function unquoteGitPath(raw: string): string {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  return s;
}

function splitMultiFileGitDiff(rawDiff: string): Map<string, { added: number; removed: number; patch: string; truncated: boolean }> {
  const map = new Map<string, { added: number; removed: number; patch: string; truncated: boolean }>();
  if (!rawDiff.trim()) return map;
  const chunks = rawDiff.split(/^diff --git /m).filter((c) => c.trim().length > 0);
  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    let filePath = '';
    let added = 0;
    let removed = 0;
    const kept: string[] = [];
    let truncated = false;
    let seenHeader = false;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (i === 0) {
        const headerMatch = /^a\/(.+?)\s+b\/(.+)$/.exec(line);
        if (headerMatch?.[2]) filePath = unquoteGitPath(headerMatch[2]);
        continue;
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

    if (!filePath || isSensitiveRelPath(filePath)) continue;
    if (truncated) kept.push('... (diff patch truncated)');
    map.set(filePath.replace(/\\/g, '/'), {
      added,
      removed,
      patch: kept.join('\n'),
      truncated,
    });
  }
  return map;
}

async function readUntrackedFileDiff(
  rootDir: string,
  realRoot: string,
  relPath: string,
): Promise<WorkspaceGitFileDiff | null> {
  if (isSensitiveRelPath(relPath)) return null;
  const abs = resolve(rootDir, relPath);
  let realTarget: string;
  try {
    realTarget = await realpath(abs);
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
    st = await stat(realTarget);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;

  const bytesToRead = Math.min(st.size, MAX_UNTRACKED_BYTES);
  const buf = Buffer.alloc(bytesToRead);
  let bytesRead = 0;
  try {
    const fh = await open(realTarget, 'r');
    try {
      if (bytesToRead > 0) {
        const res = await fh.read(buf, 0, bytesToRead, 0);
        bytesRead = res.bytesRead;
      }
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
  const slice = buf.subarray(0, bytesRead);
  if (slice.includes(0)) {
    return {
      filePath: relPath.replace(/\\/g, '/'),
      status: 'untracked',
      added: 0,
      removed: 0,
      patch: `--- /dev/null\n+++ b/${relPath.replace(/\\/g, '/')}\n@@ -0,0 +0,0 @@\n(binary file)`,
    };
  }
  const text = slice.toString('utf8');
  const built = buildUnifiedDiffPatch(relPath.replace(/\\/g, '/'), '', text, false, {
    maxPatchLines: MAX_PATCH_LINES_PER_FILE,
  });
  return {
    filePath: relPath.replace(/\\/g, '/'),
    status: 'untracked',
    added: built.additions,
    removed: built.deletions,
    patch: built.patch,
    ...(st.size > MAX_UNTRACKED_BYTES ? { truncated: true } : {}),
  };
}

export async function collectWorkspaceGitDiff(workspaceDir: string): Promise<WorkspaceGitDiffResponse> {
  if (!workspaceDir || !(await pathExists(workspaceDir))) {
    return { ok: true, workspacePath: workspaceDir, isGitRepo: false, totalAdded: 0, totalRemoved: 0, files: [] };
  }
  const probe = await execGit(workspaceDir, ['rev-parse', '--show-toplevel']);
  if (!probe.ok || !probe.stdout.trim()) {
    return { ok: true, workspacePath: workspaceDir, isGitRepo: false, totalAdded: 0, totalRemoved: 0, files: [] };
  }
  const gitRoot = probe.stdout.trim();
  const [branchRes, statusRes, headCheck, realGitRoot] = await Promise.all([
    execGit(gitRoot, ['branch', '--show-current']),
    execGit(gitRoot, ['status', '--porcelain=v1', '--untracked-files=all']),
    execGit(gitRoot, ['rev-parse', '--verify', 'HEAD']),
    realpath(gitRoot).catch(() => null),
  ]);
  const branch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : undefined;

  let diffText = '';
  if (headCheck.ok) {
    const diffRes = await execGit(gitRoot, ['diff', 'HEAD', '--unified=3', '--no-color', '--no-ext-diff']);
    diffText = diffRes.ok ? diffRes.stdout : '';
  } else {
    const [unstaged, staged] = await Promise.all([
      execGit(gitRoot, ['diff', '--unified=3', '--no-color', '--no-ext-diff']),
      execGit(gitRoot, ['diff', '--cached', '--unified=3', '--no-color', '--no-ext-diff']),
    ]);
    diffText = [staged.ok ? staged.stdout : '', unstaged.ok ? unstaged.stdout : ''].filter(Boolean).join('\n');
  }

  const parsedDiffs = splitMultiFileGitDiff(diffText);
  const files: WorkspaceGitFileDiff[] = [];
  const seen = new Set<string>();
  let truncatedFiles = 0;

  const statusLines = statusRes.ok ? statusRes.stdout.split(/\r?\n/).filter((l) => l.length >= 4) : [];
  const pending: Array<{ xy: string; relPath: string }> = [];
  for (const line of statusLines) {
    const xy = line.slice(0, 2);
    let rawPath = line.slice(3).trim();
    if (xy.includes('R') && rawPath.includes(' -> ')) {
      rawPath = rawPath.split(' -> ').pop()!.trim();
    }
    const relPath = unquoteGitPath(rawPath).replace(/\\/g, '/');
    if (!relPath || seen.has(relPath) || isSensitiveRelPath(relPath)) continue;
    seen.add(relPath);
    pending.push({ xy, relPath });
  }

  let cursor = 0;
  while (cursor < pending.length && files.length < MAX_FILES) {
    const slice = pending.slice(cursor, cursor + (MAX_FILES - files.length));
    cursor += slice.length;
    const untrackedIndices: number[] = [];
    for (let i = 0; i < slice.length; i += 1) {
      if (slice[i]!.xy === '??') untrackedIndices.push(i);
    }
    const untrackedResults = new Map<number, WorkspaceGitFileDiff | null>();
    if (realGitRoot && untrackedIndices.length > 0) {
      await mapWithConcurrency(untrackedIndices, UNTRACKED_READ_CONCURRENCY, async (sliceIdx) => {
        const diff = await readUntrackedFileDiff(gitRoot, realGitRoot, slice[sliceIdx]!.relPath);
        untrackedResults.set(sliceIdx, diff);
      });
    }
    for (let i = 0; i < slice.length && files.length < MAX_FILES; i += 1) {
      const { xy, relPath } = slice[i]!;
      if (xy === '??') {
        const untracked = untrackedResults.get(i) ?? null;
        if (untracked) files.push(untracked);
        continue;
      }
      const hit = parsedDiffs.get(relPath);
      const status: WorkspaceGitFileDiff['status'] =
        xy.includes('D') ? 'deleted' : xy.includes('A') ? 'added' : xy.includes('R') ? 'renamed' : 'modified';
      if (hit) {
        files.push({
          filePath: relPath,
          status,
          added: hit.added,
          removed: hit.removed,
          patch: hit.patch,
          ...(hit.truncated ? { truncated: true } : {}),
        });
      } else {
        files.push({
          filePath: relPath,
          status,
          added: 0,
          removed: 0,
          patch: `--- a/${relPath}\n+++ b/${relPath}\n@@ -0,0 +0,0 @@\n(${status})`,
        });
      }
    }
  }
  truncatedFiles += pending.length - cursor;

  for (const [filePath, entry] of parsedDiffs.entries()) {
    if (seen.has(filePath)) continue;
    if (files.length >= MAX_FILES) {
      truncatedFiles += 1;
      continue;
    }
    files.push({
      filePath,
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
    workspacePath: gitRoot,
    isGitRepo: true,
    ...(branch ? { branch } : {}),
    totalAdded,
    totalRemoved,
    files,
    ...(truncatedFiles > 0 ? { truncatedFiles } : {}),
  };
}
