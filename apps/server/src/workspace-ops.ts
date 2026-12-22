/**
 * Jailed Local Workspace Operations (`v0.4.0` M1 Server Core).
 * Author: Tanner
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type {
  WorkspaceEditInput, WorkspaceEditResult, WorkspaceFileEntry,
  WorkspaceOperations, WorkspaceReadResult, WorkspaceShellResult, WorkspaceWriteResult,
} from '@osmat/protocol';
import { buildUnifiedDiffPatch, computeLineHash2, formatHashlinesText, verifyAndApplyHashlineEdit } from '@osmat/harness';
import { applySmartEdit, checkPostEditSyntaxAndLines, computeContentReadToken } from './code-intel-and-edit.js';

const MAX_READ_FILE_BYTES = 16 * 1024 * 1024;
const MAX_READ_LINES = 2_000;
const MAX_SLICE_BYTES = 50 * 1024;
const MAX_CHECKPOINT_READ_BYTES = 8 * 1024 * 1024;
const MAX_LINE_COUNT_BYTES = 256 * 1024;
const MAX_SHELL_BUFFER_CHARS = 256 * 1024;
const MAX_READ_TOKEN_CACHE = 4_096;
const MAX_LINE_COUNT_CACHE = 8_192;
const MAX_WORKSPACE_FILES = 20_000;
const IO_CONCURRENCY = 24;
const FORBIDDEN_SEGMENTS = new Set(['.git', '.osmat', '.osmat-data', '.ssh']);
const IGNORED_DIRS = new Set([
  '.git', '.ssh', 'node_modules', '.osmat', '.osmat-data',
  'target', 'dist', 'build', '.gradle', '.next', '.turbo', 'out', '__pycache__',
]);

function canonicalizeSegment(seg: string): string {
  return seg.trim().replace(/[. ]+$/, '').toLowerCase();
}

function hasNtfsAdsColon(rawPath: string): boolean {
  if (!rawPath || !rawPath.includes(':')) return false;
  const trimmed = rawPath.trim();
  const parts = trimmed.split(/[/\\]+/).filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i]!;
    if (i === 0 && /^[a-zA-Z]:$/.test(p) && /^[a-zA-Z]:(?:[/\\]|$)/.test(trimmed)) continue;
    if (p.includes(':')) return true;
  }
  return false;
}

function hasForbiddenSegment(relOrPath: string): boolean {
  if (!relOrPath) return false;
  const parts = relOrPath.split(/[/\\]+/);
  for (let i = 0; i < parts.length; i += 1) {
    if (FORBIDDEN_SEGMENTS.has(canonicalizeSegment(parts[i]!))) return true;
  }
  return false;
}

function isRelativeEscape(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel);
}

function isPathWithin(baseDir: string, targetPath: string): boolean {
  const normBase = process.platform === 'win32' ? baseDir.toLowerCase() : baseDir;
  const normTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const rel = relative(normBase, normTarget);
  return rel === '' || !isRelativeEscape(rel);
}

function resolveRealPathOrAncestor(targetPath: string): string {
  const abs = resolve(targetPath);
  const tailSegments: string[] = [];
  let probe = abs;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) return abs;
    tailSegments.unshift(relative(parent, probe));
    probe = parent;
  }
  try {
    const realBase = realpathSync(probe);
    return tailSegments.length > 0 ? join(realBase, ...tailSegments) : realBase;
  } catch {
    return abs;
  }
}
const ANCHOR_RE = /^\s*(\d+)#([A-Za-z]{2})(?:\|.*)?$/;
const ECHOED_PREFIX_RE = /^\s*\d+#[A-Za-z]{2}\|/;

const SEED_README = `# Osmat Jailed Workspace (.osmat-workspace)\n\nIsolated local sandbox for Osmat v0.4.0 live agent runs and QuickJS-WASI Codemode tools.\n- \`read_file\`, \`write_file\`, \`edit_file\`, and \`exec_shell\` are strictly jailed inside this root.\n- Line-addressed edits verify \`LINE#HASH|\` 2-character hashes and preserve original LF/CRLF line endings.\n`;

const emptyDiff = () => ({ additions: 0, deletions: 0, patch: '' });
const toLf = (raw: string) => (raw.indexOf('\r') === -1 ? raw : raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Count lines directly over raw UTF-8 Buffer bytes without decoding or regex splitting; returns undefined if binary (NUL byte). */
function countLinesInBuffer(buf: Buffer): number | undefined {
  const len = buf.length;
  if (len === 0) return 0;
  let lines = 1;
  for (let i = 0; i < len; i += 1) {
    const b = buf[i]!;
    if (b === 0) return undefined;
    if (b === 10) lines += 1;
    else if (b === 13 && (i + 1 >= len || buf[i + 1] !== 10)) lines += 1;
  }
  return lines;
}

class TailByteRing {
  private readonly chunks: Buffer[] = [];
  private totalBytes = 0;
  overflow = false;
  constructor(private readonly maxBytes: number) {}
  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (chunk.length >= this.maxBytes) {
      this.chunks.length = 0;
      this.chunks.push(chunk.subarray(chunk.length - this.maxBytes));
      this.totalBytes = this.maxBytes;
      this.overflow = true;
      return;
    }
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 1) {
      const dropped = this.chunks.shift()!;
      this.totalBytes -= dropped.length;
      this.overflow = true;
    }
  }
  toUtf8(): string {
    if (this.chunks.length === 0) return '';
    const joined = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.totalBytes);
    let slice = joined.length > this.maxBytes ? joined.subarray(joined.length - this.maxBytes) : joined;
    if (this.overflow || joined.length > this.maxBytes) {
      let skip = 0;
      while (skip < 3 && skip < slice.length && (slice[skip]! & 0xc0) === 0x80) skip += 1;
      if (skip > 0) slice = slice.subarray(skip);
    }
    return slice.toString('utf8');
  }
}

const failRead = (path: string, error: string): WorkspaceReadResult => ({
  ok: false, path, content: '', totalLines: 0, returnedLines: 0, startLine: 1, endLine: 0, truncated: false, lineEnding: 'LF', readToken: '', error,
});
const failWrite = (path: string, error: string, lineEnding: 'LF' | 'CRLF' = 'LF', nextReadToken = ''): WorkspaceWriteResult => ({
  ok: false, path, bytesWritten: 0, created: false, lineEnding, diffStat: emptyDiff(), nextReadToken, error,
});
const failEdit = (path: string, error: string, lineEndingPreserved: 'LF' | 'CRLF' = 'LF', freshHashWindow?: string): WorkspaceEditResult => ({
  ok: false, path, lineEndingPreserved, diffStat: emptyDiff(), freshHashWindow, error,
});

function buildHashWindow(lines: string[], centerLine: number): string {
  if (lines.length === 0) return '';
  const c = Math.min(Math.max(1, centerLine), lines.length);
  const out: string[] = [];
  for (let i = Math.max(0, c - 3); i <= Math.min(lines.length - 1, c + 1); i += 1) {
    out.push(`${i + 1}#${computeLineHash2(lines[i] ?? '')}|${lines[i] ?? ''}`);
  }
  return out.join('\n');
}

function computeCompactDiff(relPath: string, beforeLf: string, afterLf: string) {
  if (beforeLf === afterLf) return emptyDiff();
  return buildUnifiedDiffPatch(relPath, beforeLf, afterLf, beforeLf.length > 0, {
    contextLines: 3,
    maxPatchLines: 240,
  });
}

function tailSliceString(raw: string, maxLines: number, maxBytes: number): { text: string; truncated: boolean } {
  let text = raw;
  let truncated = false;
  const lines = text.split(/\r?\n/);
  if (lines.length > maxLines) { text = lines.slice(lines.length - maxLines).join('\n'); truncated = true; }
  const byteLen = Buffer.byteLength(text, 'utf8');
  if (byteLen > maxBytes) { text = Buffer.from(text, 'utf8').subarray(byteLen - maxBytes).toString('utf8'); truncated = true; }
  return { text, truncated };
}

async function killChildProcessTree(pid: number | undefined): Promise<void> {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    await new Promise<void>((done) => {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      const guard = setTimeout(() => { try { killer.kill(); } catch { /* ignore */ } done(); }, 3_000);
      guard.unref();
      const finish = () => { clearTimeout(guard); done(); };
      killer.once('close', finish);
      killer.once('error', finish);
    });
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
  try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
}

export class NodeWorkspaceOperations implements WorkspaceOperations {
  readonly rootDir: string;
  private readonly protectedDataDir: string | null;
  private readonly protectedDataDirReal: string | null;
  private readonly protectedDataInsideRoot: boolean;
  private readonly fileLocks = new Map<string, Promise<unknown>>();
  private readonly latestReadTokens = new Map<string, string>();
  private readonly lineCountCache = new Map<string, { mtimeMs: number; size: number; lineCount?: number }>();
  private filePathsCache: { subPath: string; at: number; paths: string[] } | null = null;

  constructor(rootDir: string, options?: { dataDir?: string | null }) {
    mkdirSync(rootDir, { recursive: true });
    this.rootDir = realpathSync(rootDir);
    this.protectedDataDir = options?.dataDir?.trim() ? resolve(options.dataDir.trim()) : null;
    this.protectedDataDirReal = this.protectedDataDir ? resolveRealPathOrAncestor(this.protectedDataDir) : null;
    this.protectedDataInsideRoot = Boolean(
      (this.protectedDataDir && isPathWithin(this.rootDir, this.protectedDataDir)) ||
      (this.protectedDataDirReal && isPathWithin(this.rootDir, this.protectedDataDirReal)),
    );
  }

  private invalidateFilePathsCache(): void {
    this.filePathsCache = null;
  }

  private isProtectedDataPath(absOrReal: string, skipRealpathFallback = false): boolean {
    if (!this.protectedDataDir) return false;
    if (isPathWithin(this.protectedDataDir, absOrReal)) return true;
    if (this.protectedDataDirReal && isPathWithin(this.protectedDataDirReal, absOrReal)) return true;
    if (skipRealpathFallback) return false;
    try {
      if (this.protectedDataDirReal && existsSync(absOrReal)) {
        return isPathWithin(this.protectedDataDirReal, realpathSync(absOrReal));
      }
    } catch { /* ignore */ }
    return false;
  }

  private setReadToken(relPath: string, token: string): void {
    if (!this.latestReadTokens.has(relPath) && this.latestReadTokens.size >= MAX_READ_TOKEN_CACHE) {
      const oldest = this.latestReadTokens.keys().next().value;
      if (oldest !== undefined) this.latestReadTokens.delete(oldest);
    }
    this.latestReadTokens.set(relPath, token);
  }

  ensureSeedReadme(): string {
    const readmePath = join(this.rootDir, 'README.sandbox.md');
    if (readdirSync(this.rootDir).length === 0 && !existsSync(readmePath)) {
      writeFileSync(readmePath, SEED_README, 'utf8');
    }
    return readmePath;
  }

  private resolveJailedPath(rawPath: string, allowRoot = false): { absPath: string; relPath: string } {
    if (typeof rawPath !== 'string' || rawPath.includes('\0')) {
      throw new Error('WorkspaceBoundaryError: invalid or null-byte path rejected.');
    }
    const trimmed = rawPath.trim();
    if (!trimmed) {
      if (allowRoot) return { absPath: this.rootDir, relPath: '' };
      throw new Error('WorkspaceBoundaryError: empty path rejected.');
    }
    if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
      throw new Error(`WorkspaceBoundaryError: UNC path "${trimmed}" rejected.`);
    }
    if (hasNtfsAdsColon(trimmed)) {
      throw new Error(`WorkspaceBoundaryError: NTFS alternate data stream ":" in "${rawPath}" rejected.`);
    }
    const candidate = isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)
      ? resolve(trimmed)
      : resolve(this.rootDir, trimmed);
    const rel = relative(this.rootDir, candidate);
    if (isRelativeEscape(rel) || (!allowRoot && rel === '')) {
      throw new Error(`WorkspaceBoundaryError: path "${rawPath}" escapes workspace root.`);
    }
    if (rel !== '' && hasForbiddenSegment(rel)) {
      throw new Error(`WorkspaceBoundaryError: access to protected directory in "${rawPath}" is forbidden.`);
    }
    if ((rel !== '' || !allowRoot) && this.isProtectedDataPath(candidate)) {
      throw new Error(`WorkspaceBoundaryError: access to Osmat dataDir via "${rawPath}" is forbidden.`);
    }

    let probe = candidate;
    while (!existsSync(probe)) {
      if (lstatSync(probe, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`WorkspaceBoundaryError: broken symlink "${rawPath}" rejected.`);
      }
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    const probeReal = realpathSync(probe);
    const relReal = relative(this.rootDir, probeReal);
    if (isRelativeEscape(relReal)) {
      throw new Error(`WorkspaceBoundaryError: symlink target for "${rawPath}" escapes workspace root.`);
    }
    if (relReal !== '' && hasForbiddenSegment(relReal)) {
      throw new Error(`WorkspaceBoundaryError: symlink target for "${rawPath}" enters protected directory.`);
    }
    if ((relReal !== '' || !allowRoot) && this.isProtectedDataPath(probeReal)) {
      throw new Error(`WorkspaceBoundaryError: symlink target for "${rawPath}" enters Osmat dataDir.`);
    }
    return { absPath: candidate, relPath: rel.replaceAll('\\', '/') };
  }

  private async withFileLock<T>(relPath: string, task: () => Promise<T>): Promise<T> {
    const prior = this.fileLocks.get(relPath) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(task);
    this.fileLocks.set(relPath, next);
    try {
      return await next;
    } finally {
      if (this.fileLocks.get(relPath) === next) this.fileLocks.delete(relPath);
    }
  }

  private async atomicWrite(absPath: string, rawContent: string): Promise<void> {
    const parent = dirname(absPath);
    await mkdir(parent, { recursive: true });
    const realParent = realpathSync(parent);
    const relParent = relative(this.rootDir, realParent);
    if (isRelativeEscape(relParent) || hasForbiddenSegment(relParent) || this.isProtectedDataPath(realParent)) {
      throw new Error('WorkspaceBoundaryError: parent directory symlink escapes workspace jail.');
    }
    let writeTarget = absPath;
    if (existsSync(absPath) && lstatSync(absPath).isSymbolicLink()) {
      const realTarget = realpathSync(absPath);
      const relTarget = relative(this.rootDir, realTarget);
      if (isRelativeEscape(relTarget) || hasForbiddenSegment(relTarget) || this.isProtectedDataPath(realTarget)) {
        throw new Error('WorkspaceBoundaryError: target symlink escapes workspace jail.');
      }
      writeTarget = realTarget;
    }
    const tmpPath = `${writeTarget}.osmat-${randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFile(tmpPath, rawContent, 'utf8');
      await rename(tmpPath, writeTarget);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  /** Fast async path-only enumeration (zero stat / zero file reads / zero inner-loop syscalls) for glob_files and grep_search. */
  async listFilePaths(subPath = ''): Promise<string[]> {
    const cleanSub = subPath.trim();
    const now = Date.now();
    if (this.filePathsCache && this.filePathsCache.subPath === cleanSub && now - this.filePathsCache.at < 2_000) {
      return [...this.filePathsCache.paths];
    }
    const { absPath } = this.resolveJailedPath(cleanSub, true);
    const out: string[] = [];
    const rootPrefixLen = this.rootDir.endsWith('\\') || this.rootDir.endsWith('/') ? this.rootDir.length : this.rootDir.length + 1;
    const isWin = process.platform === 'win32';
    const checkProtected = this.protectedDataInsideRoot;

    let frontier: string[] = [absPath];
    while (frontier.length > 0 && out.length < MAX_WORKSPACE_FILES) {
      const batch = frontier.splice(0, IO_CONCURRENCY);
      const nextDirs = await Promise.all(
        batch.map(async (dir) => {
          let entries;
          try { entries = await readdir(dir, { withFileTypes: true }); } catch { return []; }
          const subDirs: string[] = [];
          for (let i = 0; i < entries.length && out.length < MAX_WORKSPACE_FILES; i += 1) {
            const d = entries[i]!;
            const canonDirName = canonicalizeSegment(d.name);
            if (IGNORED_DIRS.has(canonDirName) || d.name.endsWith('.tmp') || d.isSymbolicLink()) continue;
            const full = join(dir, d.name);
            // Symlinks are already excluded and rootDir is canonicalized, so zero syscalls needed here!
            if (checkProtected && this.isProtectedDataPath(full, true)) continue;
            if (d.isDirectory()) subDirs.push(full);
            else if (d.isFile()) {
              const relRaw = full.slice(rootPrefixLen);
              out.push(isWin ? relRaw.replace(/\\/g, '/') : relRaw);
            }
          }
          return subDirs;
        }),
      );
      for (let i = 0; i < nextDirs.length && out.length < MAX_WORKSPACE_FILES; i += 1) {
        const sub = nextDirs[i]!;
        for (let j = 0; j < sub.length; j += 1) frontier.push(sub[j]!);
      }
    }
    if (out.length > MAX_WORKSPACE_FILES) out.length = MAX_WORKSPACE_FILES;
    out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    this.filePathsCache = { subPath: cleanSub, at: Date.now(), paths: out };
    return [...out];
  }

  async listFiles(subPath = '', options?: { includeLineCounts?: boolean }): Promise<WorkspaceFileEntry[]> {
    const relPaths = await this.listFilePaths(subPath);
    if (relPaths.length === 0) return [];
    const includeLineCounts = options?.includeLineCounts !== false;
    const results: Array<WorkspaceFileEntry | null> = new Array(relPaths.length).fill(null);

    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < relPaths.length) {
        const idx = cursor++;
        const relPath = relPaths[idx]!;
        const full = join(this.rootDir, relPath);
        try {
          const st = await stat(full);
          if (!st.isFile()) continue;
          const entry: WorkspaceFileEntry = { path: relPath, sizeBytes: st.size, updatedAt: st.mtime.toISOString() };
          if (includeLineCounts && st.size <= MAX_LINE_COUNT_BYTES) {
            const cached = this.lineCountCache.get(relPath);
            if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
              if (cached.lineCount !== undefined) entry.lineCount = cached.lineCount;
            } else {
              const buf = await readFile(full);
              const lc = countLinesInBuffer(buf);
              if (this.lineCountCache.size >= MAX_LINE_COUNT_CACHE) {
                const oldest = this.lineCountCache.keys().next().value;
                if (oldest !== undefined) this.lineCountCache.delete(oldest);
              }
              this.lineCountCache.set(relPath, { mtimeMs: st.mtimeMs, size: st.size, lineCount: lc });
              if (lc !== undefined) entry.lineCount = lc;
            }
          }
          results[idx] = entry;
        } catch { /* ignore transient stat/read error */ }
      }
    };

    const workers = Math.min(IO_CONCURRENCY, relPaths.length);
    await Promise.all(Array.from({ length: workers }, worker));
    return results.filter((x): x is WorkspaceFileEntry => x !== null);
  }

  async readFile(params: { path: string; offsetLine?: number; limitLines?: number; withHashlines?: boolean; forCheckpoint?: boolean }): Promise<WorkspaceReadResult> {
    let resolved: { absPath: string; relPath: string };
    try { resolved = this.resolveJailedPath(params.path); } catch (err) { return failRead(params.path, errMsg(err)); }
    try {
      if (params.forCheckpoint) {
        const st = await stat(resolved.absPath);
        if (!st.isFile()) return failRead(resolved.relPath, `Not a regular file: "${resolved.relPath}"`);
        const existingToken = this.latestReadTokens.get(resolved.relPath) ?? '';
        if (st.size > MAX_CHECKPOINT_READ_BYTES) {
          return {
            ok: true, path: resolved.relPath, content: '', totalLines: 0, returnedLines: 0,
            startLine: 1, endLine: 0, truncated: true, lineEnding: 'LF', readToken: existingToken,
          };
        }
        const raw = await readFile(resolved.absPath, 'utf8');
        const lineEnding: 'LF' | 'CRLF' = raw.includes('\r\n') ? 'CRLF' : 'LF';
        const content = toLf(raw);
        let totalLines = content.length === 0 ? 0 : 1;
        for (let i = 0; i < content.length; i += 1) {
          if (content.charCodeAt(i) === 10) totalLines += 1;
        }
        return {
          ok: true, path: resolved.relPath, content, totalLines, returnedLines: totalLines,
          startLine: 1, endLine: totalLines, truncated: false, lineEnding, readToken: existingToken,
        };
      }

      const st = await stat(resolved.absPath);
      if (!st.isFile()) return failRead(resolved.relPath, `Not a regular file: "${resolved.relPath}"`);
      if (st.size > MAX_READ_FILE_BYTES) {
        return failRead(resolved.relPath, `File "${resolved.relPath}" (${Math.round(st.size / (1024 * 1024))} MiB) exceeds 16 MiB text read limit.`);
      }
      const rawBuf = await readFile(resolved.absPath);
      if (rawBuf.subarray(0, Math.min(8192, rawBuf.length)).includes(0)) {
        return failRead(resolved.relPath, `File "${resolved.relPath}" appears to be binary (contains NUL bytes) and cannot be read as UTF-8 text.`);
      }
      const raw = rawBuf.toString('utf8');
      const lineEnding: 'LF' | 'CRLF' = raw.includes('\r\n') ? 'CRLF' : 'LF';
      const allLines = raw.length === 0 ? [] : toLf(raw).split('\n');
      const totalLines = allLines.length;
      const startLine = Math.max(1, Math.floor(params.offsetLine ?? 1));
      const maxLines = Math.max(1, Math.min(Math.floor(params.limitLines ?? MAX_READ_LINES), MAX_READ_LINES));

      const picked: string[] = [];
      let usedBytes = 0;
      let byteTruncated = false;
      for (let idx = startLine - 1; idx < allLines.length && picked.length < maxLines; idx += 1) {
        const line = allLines[idx]!;
        const lineBytes = Buffer.byteLength(line, 'utf8') + (picked.length > 0 ? 1 : 0);
        if (usedBytes + lineBytes > MAX_SLICE_BYTES) {
          if (picked.length === 0) picked.push(Buffer.from(line, 'utf8').subarray(0, MAX_SLICE_BYTES).toString('utf8'));
          byteTruncated = true;
          break;
        }
        picked.push(line);
        usedBytes += lineBytes;
      }

      const returnedLines = picked.length;
      const endLine = returnedLines > 0 ? startLine + returnedLines - 1 : startLine - 1;
      const truncated = byteTruncated || endLine < totalLines;
      const content = picked.join('\n');
      const readToken = computeContentReadToken(rawBuf);
      this.setReadToken(resolved.relPath, readToken);
      const hashlineFormatted = params.withHashlines
        ? startLine === 1 && content.length > 0
          ? formatHashlinesText(content)
          : picked.map((t, i) => `${startLine + i}#${computeLineHash2(t)}|${t}`).join('\n')
        : undefined;
      const nextOffsetLine = truncated && endLine < totalLines ? Math.min(totalLines, Math.max(startLine + 1, endLine + 1)) : undefined;

      return {
        ok: true, path: resolved.relPath, content, totalLines, returnedLines, startLine, endLine,
        truncated, nextOffsetLine,
        lineEnding, readToken, hashlineFormatted,
      };
    } catch (err) {
      return failRead(resolved.relPath, errMsg(err));
    }
  }

  async writeFile(params: { path: string; content: string; readToken?: string }): Promise<WorkspaceWriteResult> {
    let resolved: { absPath: string; relPath: string };
    try { resolved = this.resolveJailedPath(params.path); } catch (err) { return failWrite(params.path, errMsg(err)); }
    return this.withFileLock(resolved.relPath, async () => {
      try {
        const existed = existsSync(resolved.absPath);
        const prevBuf = existed ? await readFile(resolved.absPath) : Buffer.alloc(0);
        const prevRaw = existed ? prevBuf.toString('utf8') : '';
        const lineEnding: 'LF' | 'CRLF' = existed && prevRaw.includes('\r\n') ? 'CRLF' : 'LF';
        if (existed && params.readToken !== undefined) {
          const diskHash = computeContentReadToken(prevBuf);
          if (params.readToken !== diskHash) {
            return failWrite(resolved.relPath, `Stale readToken for "${resolved.relPath}": re-read before write.`, lineEnding, diskHash);
          }
        }
        const prevLf = toLf(prevRaw);
        const nextLf = toLf(params.content);
        const finalRaw = lineEnding === 'CRLF' ? nextLf.replace(/\n/g, '\r\n') : nextLf;
        await this.atomicWrite(resolved.absPath, finalRaw);
        if (!existed) this.invalidateFilePathsCache();
        const nextReadToken = computeContentReadToken(finalRaw);
        this.latestReadTokens.set(resolved.relPath, nextReadToken);
        return {
          ok: true, path: resolved.relPath, bytesWritten: Buffer.byteLength(finalRaw, 'utf8'),
          created: !existed, lineEnding, diffStat: computeCompactDiff(resolved.relPath, prevLf, nextLf), nextReadToken,
        };
      } catch (err) {
        return failWrite(resolved.relPath, errMsg(err));
      }
    });
  }

  async editFile(input: WorkspaceEditInput): Promise<WorkspaceEditResult> {
    let resolved: { absPath: string; relPath: string };
    try { resolved = this.resolveJailedPath(input.path); } catch (err) { return failEdit(input.path, errMsg(err)); }
    return this.withFileLock(resolved.relPath, async () => {
      try {
        if (!existsSync(resolved.absPath)) return failEdit(resolved.relPath, `File not found: ${resolved.relPath}`);
        const prevBuf = await readFile(resolved.absPath);
        const prevRaw = prevBuf.toString('utf8');
        const origEnding: 'LF' | 'CRLF' = prevRaw.includes('\r\n') ? 'CRLF' : 'LF';
        if (input.readToken !== undefined) {
          const diskHash = computeContentReadToken(prevBuf);
          if (input.readToken !== diskHash) {
            return failEdit(resolved.relPath, `Stale readToken for "${resolved.relPath}": re-read before editing.`, origEnding);
          }
        }
        const prevLf = toLf(prevRaw);
        const lines = prevLf.length === 0 ? [] : prevLf.split('\n');
        let nextLf: string;
        const hasEditsArr = Array.isArray(input.edits) && input.edits.length > 0;
        if (input.endAnchor && !input.startAnchor) {
          return failEdit(resolved.relPath, 'endAnchor cannot be provided without startAnchor.', origEnding);
        }
        if ((input.startAnchor || input.endAnchor) && (hasEditsArr || typeof input.oldText === 'string')) {
          return failEdit(resolved.relPath, 'Cannot mix startAnchor/endAnchor with oldText or edits[].', origEnding);
        }

        if (input.startAnchor) {
          const sMatch = ANCHOR_RE.exec(input.startAnchor);
          if (!sMatch) return failEdit(resolved.relPath, `Invalid startAnchor "${input.startAnchor}".`, origEnding);
          const sLine = Number.parseInt(sMatch[1]!, 10);
          const sHash = sMatch[2]!.toUpperCase();
          const newTextVal = input.newText ?? '';
          if (!input.endAnchor) {
            const res = verifyAndApplyHashlineEdit(prevLf, sLine, sHash, newTextVal);
            if (!res.ok || res.updatedContent === undefined) {
              return failEdit(resolved.relPath, `Hashline mismatch at ${input.startAnchor}.`, origEnding, res.mismatchPreview ?? buildHashWindow(lines, sLine));
            }
            nextLf = res.updatedContent;
          } else {
            const eMatch = ANCHOR_RE.exec(input.endAnchor);
            if (!eMatch) return failEdit(resolved.relPath, `Invalid endAnchor "${input.endAnchor}".`, origEnding);
            const eLine = Number.parseInt(eMatch[1]!, 10);
            const eHash = eMatch[2]!.toUpperCase();
            if (sLine < 1 || sLine > lines.length || computeLineHash2(lines[sLine - 1]!) !== sHash) {
              return failEdit(resolved.relPath, `Hashline mismatch at ${input.startAnchor}.`, origEnding, buildHashWindow(lines, sLine));
            }
            if (eLine < sLine || eLine > lines.length || computeLineHash2(lines[eLine - 1]!) !== eHash) {
              return failEdit(resolved.relPath, `Hashline mismatch at ${input.endAnchor}.`, origEnding, buildHashWindow(lines, eLine));
            }
            const cleaned = toLf(newTextVal).split('\n').map((s) => (ECHOED_PREFIX_RE.test(s) ? s.replace(ECHOED_PREFIX_RE, '') : s));
            nextLf = [...lines.slice(0, sLine - 1), ...cleaned, ...lines.slice(eLine)].join('\n');
          }
        } else if (Array.isArray(input.edits) && input.edits.length > 0) {
          const applied = applySmartEdit(prevLf, resolved.relPath, input.edits);
          if (!applied.ok) return failEdit(resolved.relPath, applied.error, origEnding);
          nextLf = applied.nextLf;
        } else if (typeof input.oldText === 'string' && input.oldText.length > 0) {
          const applied = applySmartEdit(prevLf, resolved.relPath, [
            { oldText: input.oldText, newText: input.newText ?? '', replaceAll: input.replaceAll },
          ]);
          if (!applied.ok) return failEdit(resolved.relPath, applied.error, origEnding);
          nextLf = applied.nextLf;
        } else {
          return failEdit(resolved.relPath, 'Either startAnchor, non-empty oldText, or edits[] is required.', origEnding);
        }

        const finalRaw = origEnding === 'CRLF' ? nextLf.replace(/\n/g, '\r\n') : nextLf;
        await this.atomicWrite(resolved.absPath, finalRaw);
        const nextReadToken = computeContentReadToken(finalRaw);
        this.latestReadTokens.set(resolved.relPath, nextReadToken);
        const diagnostics = checkPostEditSyntaxAndLines(resolved.relPath, nextLf);
        return {
          ok: true,
          path: resolved.relPath,
          lineEndingPreserved: origEnding,
          diffStat: computeCompactDiff(resolved.relPath, prevLf, nextLf),
          nextReadToken,
          ...(diagnostics.syntaxWarning ? { syntaxWarning: diagnostics.syntaxWarning } : {}),
          ...(diagnostics.lineCountWarning ? { lineCountWarning: diagnostics.lineCountWarning } : {}),
        };
      } catch (err) {
        return failEdit(resolved.relPath, errMsg(err));
      }
    });
  }

  async deleteFile(
    rawOrParams: string | { path: string; readToken?: string },
  ): Promise<{
    ok: boolean;
    path: string;
    existedBefore: boolean;
    beforeContent: string;
    checkpointSkipped?: boolean;
    checkpointSkippedReason?: string;
    error?: string;
  }> {
    const rawPath = typeof rawOrParams === 'string' ? rawOrParams : rawOrParams.path;
    const readToken = typeof rawOrParams === 'string' ? undefined : rawOrParams.readToken;
    let resolved: { absPath: string; relPath: string };
    try { resolved = this.resolveJailedPath(rawPath); } catch (err) { return { ok: false, path: rawPath, existedBefore: false, beforeContent: '', error: errMsg(err) }; }
    return this.withFileLock(resolved.relPath, async () => {
      try {
        const existedBefore = existsSync(resolved.absPath);
        let beforeContent = '';
        let checkpointSkipped = false;
        let checkpointSkippedReason: string | undefined;
        if (existedBefore) {
          const lst = await lstat(resolved.absPath);
          if (lst.isSymbolicLink() || !lst.isFile()) {
            return { ok: false, path: resolved.relPath, existedBefore: true, beforeContent: '', error: `Refusing to delete non-regular file or symlink "${resolved.relPath}".` };
          }
          if (lst.size > MAX_CHECKPOINT_READ_BYTES) {
            if (readToken !== undefined) {
              const diskHash = computeContentReadToken(await readFile(resolved.absPath));
              if (readToken !== diskHash) {
                return { ok: false, path: resolved.relPath, existedBefore: true, beforeContent: '', error: `Stale readToken for "${resolved.relPath}": re-read before deleting.` };
              }
            }
            checkpointSkipped = true;
            checkpointSkippedReason = 'file_exceeds_8mib_checkpoint_limit';
          } else {
            const rawBuf = await readFile(resolved.absPath);
            if (readToken !== undefined && readToken !== computeContentReadToken(rawBuf)) {
              return { ok: false, path: resolved.relPath, existedBefore: true, beforeContent: '', error: `Stale readToken for "${resolved.relPath}": re-read before deleting.` };
            }
            if (rawBuf.subarray(0, Math.min(8192, rawBuf.length)).includes(0)) {
              checkpointSkipped = true;
              checkpointSkippedReason = 'binary_file_checkpoint_skipped';
            } else {
              beforeContent = toLf(rawBuf.toString('utf8'));
            }
          }
        }
        await rm(resolved.absPath, { force: true });
        this.invalidateFilePathsCache();
        this.latestReadTokens.delete(resolved.relPath);
        return {
          ok: true,
          path: resolved.relPath,
          existedBefore,
          beforeContent,
          ...(checkpointSkipped ? { checkpointSkipped: true, checkpointSkippedReason } : {}),
        };
      } catch (err) {
        return { ok: false, path: resolved.relPath, existedBefore: false, beforeContent: '', error: errMsg(err) };
      }
    });
  }

  resolveSubdirInJail(rawSubdir?: string): string {
    if (!rawSubdir?.trim()) return this.rootDir;
    return this.resolveJailedPath(rawSubdir, true).absPath;
  }

  async execShell(params: {
    command: string;
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    onOutputDelta?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  }): Promise<WorkspaceShellResult> {
    const command = params.command ?? '';
    if (!command.trim()) {
      return { ok: false, command, exitCode: 1, stdout: '', stderr: '', truncated: false, durationMs: 0, timedOut: false, treeKilled: false, windowsHideApplied: true, error: 'Empty command.' };
    }
    let execCwd = this.rootDir;
    if (params.cwd?.trim()) {
      try { execCwd = this.resolveSubdirInJail(params.cwd); } catch (err) {
        return { ok: false, command, exitCode: 1, stdout: '', stderr: '', truncated: false, durationMs: 0, timedOut: false, treeKilled: false, windowsHideApplied: true, error: errMsg(err) };
      }
    }
    const timeoutMs = Math.max(50, Math.min(Math.floor(params.timeoutMs ?? 30_000), 600_000));
    if (params.signal?.aborted) {
      return { ok: false, command, exitCode: 130, stdout: '', stderr: '', truncated: false, durationMs: 0, timedOut: false, treeKilled: false, windowsHideApplied: true, error: 'Aborted' };
    }
    const isWin = process.platform === 'win32';
    const winScript =
      `$__u8 = [System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding = $__u8; [Console]::OutputEncoding = $__u8; $OutputEncoding = $__u8; $global:LASTEXITCODE = 0\n${command}\n$__ec = if ($global:LASTEXITCODE -ne 0) { [int]$global:LASTEXITCODE } elseif ($?) { 0 } else { 1 }\nexit $__ec`;
    const child = spawn(
      isWin ? 'powershell.exe' : '/bin/sh',
      isWin ? ['-NoProfile', '-NonInteractive', '-Command', winScript] : ['-c', command],
      { cwd: execCwd, windowsHide: true, detached: !isWin, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const startedAt = performance.now();

    return new Promise<WorkspaceShellResult>((resolveExec) => {
      const stdoutRing = new TailByteRing(MAX_SHELL_BUFFER_CHARS);
      const stderrRing = new TailByteRing(MAX_SHELL_BUFFER_CHARS);
      let timedOut = false;
      let treeKilled = false;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      child.stdout?.on('data', (c: Buffer) => {
        stdoutRing.push(c);
        if (params.onOutputDelta && c.length > 0) params.onOutputDelta('stdout', c.toString('utf8'));
      });
      child.stderr?.on('data', (c: Buffer) => {
        stderrRing.push(c);
        if (params.onOutputDelta && c.length > 0) params.onOutputDelta('stderr', c.toString('utf8'));
      });

      const finish = (exitCode: number, error?: string) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        params.signal?.removeEventListener('abort', onAbort);
        const stdoutBuf = stdoutRing.toUtf8();
        const stderrBuf = stderrRing.toUtf8();
        const half = Math.floor(MAX_SLICE_BYTES / 2);
        const out = tailSliceString(stdoutBuf, MAX_READ_LINES, stderrBuf ? half : MAX_SLICE_BYTES);
        const err = tailSliceString(stderrBuf, MAX_READ_LINES, stdoutBuf ? half : MAX_SLICE_BYTES);
        resolveExec({
          ok: exitCode === 0 && !timedOut && !treeKilled && !error,
          command, exitCode, stdout: out.text, stderr: err.text,
          truncated: stdoutRing.overflow || stderrRing.overflow || out.truncated || err.truncated,
          durationMs: Math.round(performance.now() - startedAt),
          timedOut, treeKilled, windowsHideApplied: true, error,
        });
      };

      const terminateTree = (isTimeout: boolean) => {
        if (settled || treeKilled) return;
        if (isTimeout) timedOut = true;
        treeKilled = true;
        void killChildProcessTree(child.pid).finally(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(isTimeout ? 124 : 130, isTimeout ? `Shell command timed out after ${timeoutMs}ms` : 'Aborted');
        });
      };

      const onAbort = () => terminateTree(false);
      child.once('error', (e) => finish(1, e.message));
      child.once('close', (code) => { if (!treeKilled) finish(code ?? 1); });
      if (params.signal?.aborted) { terminateTree(false); return; }
      params.signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => terminateTree(true), timeoutMs);
      timer.unref();
    });
  }
}
