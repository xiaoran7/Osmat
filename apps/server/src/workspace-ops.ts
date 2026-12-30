/**
 * Jailed Local Workspace Operations (`v0.4.0` M1 Server Core).
 * Author: Tanner
 */
import { killProcessTreeSafe } from './process-tree.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type {
  FileCheckpointRecord, WorkspaceEditInput, WorkspaceEditResult, WorkspaceFileEntry,
  WorkspaceOperations, WorkspaceReadResult, WorkspaceShellResult, WorkspaceWriteResult,
} from '@osmat/protocol';
import { buildUnifiedDiffPatch, computeLineHash2, formatHashlinesText, verifyAndApplyHashlineEdit } from '@osmat/harness';
import { applySmartEdit, checkPostEditSyntaxAndLines, computeContentReadToken } from './code-intel-and-edit.js';
import {
  canonicalizeSegment,
  FORBIDDEN_PATH_SEGMENTS,
  hasForbiddenPathSegment,
  isPathInsideRoot,
  isRelativeEscape,
} from './workspace-path-guard.js';
import {
  countLinesInBuffer,
  createProtectedDataDirContext,
  hasForbiddenSegment,
  isBinaryBuffer,
  isProtectedDataPath,
  MAX_READ_FILE_BYTES,
  type ProtectedDataDirContext,
  readBoundedTextFile,
  resolveJailedWorkspacePath,
} from './workspace-jail.js';
import { decodeUtf8Tail, Utf8TailRing } from './utf8-output.js';
import { tryReadWorkspaceDocument } from './workspace-document-reader.js';
import { isPathIgnoredByPolicy, loadWorkspaceIgnorePolicy, validateShellCommandAgainstOsmatIgnore, type WorkspaceIgnoreAccessMode } from './workspace-ignore.js';

const MAX_READ_LINES = 2_000;
const MAX_SLICE_BYTES = 50 * 1024;
const MAX_CHECKPOINT_READ_BYTES = 8 * 1024 * 1024;
const MAX_LINE_COUNT_BYTES = 256 * 1024;
const MAX_SHELL_BUFFER_CHARS = 256 * 1024;
const MAX_READ_TOKEN_CACHE = 4_096;
const MAX_LINE_COUNT_CACHE = 8_192;
const MAX_WORKSPACE_FILES = 20_000;
const IO_CONCURRENCY = 24;
const IGNORED_DIRS = new Set([
  ...FORBIDDEN_PATH_SEGMENTS,
  'node_modules', 'target', 'dist', 'build', '.gradle', '.next', '.turbo', 'out', '__pycache__',
]);
const ANCHOR_RE = /^\s*(\d+)#([A-Za-z]{2})(?:\|.*)?$/;
const ECHOED_PREFIX_RE = /^\s*\d+#[A-Za-z]{2}\|/;

const SEED_README = `# Osmat Jailed Workspace (.osmat-workspace)\n\nIsolated local sandbox for Osmat v0.4.0 live agent runs and QuickJS-WASI Codemode tools.\n- \`read_file\`, \`write_file\`, \`edit_file\`, and \`exec_shell\` are strictly jailed inside this root.\n- Line-addressed edits verify \`LINE#HASH|\` 2-character hashes and preserve original LF/CRLF line endings.\n`;

const emptyDiff = () => ({ additions: 0, deletions: 0, patch: '' });
const toLf = (raw: string) => (raw.indexOf('\r') === -1 ? raw : raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

const failRead = (path: string, error: string, notFound?: boolean): WorkspaceReadResult => ({
  ok: false, path, content: '', totalLines: 0, returnedLines: 0, startLine: 1, endLine: 0, truncated: false, lineEnding: 'LF', readToken: '', error,
  ...(notFound ? { notFound: true } : {}),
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
  const encoded = Buffer.from(text, 'utf8');
  if (encoded.length > maxBytes) {
    text = decodeUtf8Tail(encoded.subarray(encoded.length - maxBytes), true);
    truncated = true;
  }
  return { text, truncated };
}

export class NodeWorkspaceOperations implements WorkspaceOperations {
  readonly rootDir: string;
  readonly protectedDataDirCtx: ProtectedDataDirContext;
  private readonly protectedDataInsideRoot: boolean;
  private readonly fileLocks = new Map<string, Promise<unknown>>();
  private readonly latestReadTokens = new Map<string, string>();
  private readonly lineCountCache = new Map<string, { mtimeMs: number; size: number; lineCount?: number }>();
  private filePathsCache: { subPath: string; at: number; ignoreSig: string; paths: string[] } | null = null;

  constructor(rootDir: string, options?: { dataDir?: string | null }) {
    mkdirSync(rootDir, { recursive: true });
    // Match the native paths used by the jail, including Windows 8.3 aliases.
    this.rootDir = realpathSync.native(rootDir);
    this.protectedDataDirCtx = createProtectedDataDirContext(options?.dataDir);
    this.protectedDataInsideRoot = Boolean(
      (this.protectedDataDirCtx.protectedDataDir && isPathInsideRoot(this.rootDir, this.protectedDataDirCtx.protectedDataDir)) ||
      (this.protectedDataDirCtx.protectedDataDirReal && isPathInsideRoot(this.rootDir, this.protectedDataDirCtx.protectedDataDirReal)),
    );
  }

  private invalidateFilePathsCache(): void {
    this.filePathsCache = null;
  }

  private isProtectedDataPath(absOrReal: string, skipRealpathFallback = false): boolean {
    return isProtectedDataPath(this.protectedDataDirCtx, absOrReal, skipRealpathFallback);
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

  private resolveJailedPath(rawPath: string, allowRoot = false, mode: WorkspaceIgnoreAccessMode = 'read'): { absPath: string; relPath: string } {
    return resolveJailedWorkspacePath(this.rootDir, rawPath, this.protectedDataDirCtx, allowRoot, { ignoreMode: mode });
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

  private async atomicWrite(absPath: string, rawContent: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const parent = dirname(absPath);
    await mkdir(parent, { recursive: true });
    const realParent = realpathSync.native(parent);
    const relParent = relative(this.rootDir, realParent);
    if (isRelativeEscape(relParent) || hasForbiddenSegment(relParent) || this.isProtectedDataPath(realParent)) {
      throw new Error('WorkspaceBoundaryError: parent directory symlink escapes workspace jail.');
    }
    let writeTarget = absPath;
    if (existsSync(absPath) && lstatSync(absPath).isSymbolicLink()) {
      const realTarget = realpathSync.native(absPath);
      const relTarget = relative(this.rootDir, realTarget);
      if (isRelativeEscape(relTarget) || hasForbiddenSegment(relTarget) || this.isProtectedDataPath(realTarget)) {
        throw new Error('WorkspaceBoundaryError: target symlink escapes workspace jail.');
      }
      writeTarget = realTarget;
    }
    let existingMode: number | undefined;
    if (process.platform !== 'win32') {
      try {
        existingMode = (await stat(writeTarget)).mode & 0o777;
      } catch (err) {
        const code = typeof err === 'object' && err !== null && 'code' in err ? (err as { code?: unknown }).code : undefined;
        if (code !== 'ENOENT') throw err;
      }
    }
    const tmpPath = `${writeTarget}.osmat-${randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFile(tmpPath, rawContent, { encoding: 'utf8', signal });
      if (existingMode !== undefined) {
        await chmod(tmpPath, existingMode);
      }
      signal?.throwIfAborted();
      await rename(tmpPath, writeTarget);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  /** Fast async path-only enumeration (zero stat / zero file reads / zero inner-loop syscalls) for glob_files and grep_search. */
  async listFilePaths(subPath = ''): Promise<string[]> {
    const cleanSub = subPath.trim();
    const ignorePolicy = loadWorkspaceIgnorePolicy(this.rootDir);
    if (ignorePolicy.status === 'invalid') throw new Error(ignorePolicy.error);
    const now = Date.now();
    if (this.filePathsCache && this.filePathsCache.subPath === cleanSub && this.filePathsCache.ignoreSig === ignorePolicy.signature && now - this.filePathsCache.at < 2_000) {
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
            const relRaw = full.slice(rootPrefixLen);
            const relNorm = isWin ? relRaw.replace(/\\/g, '/') : relRaw;
            if (hasForbiddenPathSegment(relNorm)) continue;
            if (ignorePolicy.status === 'loaded' && isPathIgnoredByPolicy(ignorePolicy, relNorm, d.isDirectory())) continue;
            if (d.isDirectory()) subDirs.push(full);
            else if (d.isFile()) {
              out.push(relNorm);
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
    this.filePathsCache = { subPath: cleanSub, at: Date.now(), ignoreSig: ignorePolicy.signature, paths: out };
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

  async readFile(params: Parameters<WorkspaceOperations['readFile']>[0]): Promise<WorkspaceReadResult> {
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
        const rawBuf = await readFile(resolved.absPath);
        if (isBinaryBuffer(rawBuf)) {
          return {
            ok: true, path: resolved.relPath, content: '', totalLines: 0, returnedLines: 0,
            startLine: 1, endLine: 0, truncated: true, lineEnding: 'LF', readToken: existingToken,
          };
        }
        const raw = rawBuf.toString('utf8');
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
      const docRes = tryReadWorkspaceDocument(rawBuf, resolved.relPath, params, (p, t) => this.setReadToken(p, t));
      if (docRes) return docRes;
      if (isBinaryBuffer(rawBuf)) {
        return failRead(resolved.relPath, `File "${resolved.relPath}" appears to be binary (contains NUL bytes or invalid UTF-8) and cannot be read as UTF-8 text.`);
      }
      const raw = rawBuf.toString('utf8');
      const lineEnding: 'LF' | 'CRLF' = raw.includes('\r\n') ? 'CRLF' : 'LF';
      const allLines = raw.length === 0 ? [] : toLf(raw).split('\n');
      const totalLines = allLines.length;
      const startLine = Math.max(1, Math.floor(params.offsetLine ?? 1));
      const maxLines = Math.max(1, Math.min(Math.floor(params.limitLines ?? MAX_READ_LINES), MAX_READ_LINES));

      const offsetByte = params.offsetByte ?? 0;
      if (!Number.isSafeInteger(offsetByte) || offsetByte < 0 || (offsetByte > 0 && startLine > totalLines)) {
        return failRead(resolved.relPath, 'Invalid offsetByte for the requested line.');
      }
      const picked: string[] = [];
      let usedBytes = 0;
      let nextOffsetByte: number | undefined;
      for (let idx = startLine - 1; idx < allLines.length && picked.length < maxLines; idx += 1) {
        const line = allLines[idx]!;
        const lineBytes = Buffer.byteLength(line, 'utf8') + (picked.length > 0 ? 1 : 0);
        if (picked.length === 0 && (offsetByte > 0 || lineBytes > MAX_SLICE_BYTES)) {
          const bytes = Buffer.from(line, 'utf8');
          if (offsetByte >= bytes.length || (bytes[offsetByte]! & 0xc0) === 0x80) {
            return failRead(resolved.relPath, 'Invalid offsetByte: expected a UTF-8 character boundary in the requested line.');
          }
          // Keep a split character on the following page. Never mix a fragment with other lines.
          let end = Math.min(bytes.length, offsetByte + MAX_SLICE_BYTES);
          while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end -= 1;
          picked.push(bytes.toString('utf8', offsetByte, end));
          if (end < bytes.length) nextOffsetByte = end;
          break;
        }
        if (usedBytes + lineBytes > MAX_SLICE_BYTES) break;
        picked.push(line);
        usedBytes += lineBytes;
      }

      const returnedLines = picked.length;
      const endLine = returnedLines > 0 ? startLine + returnedLines - 1 : startLine - 1;
      const truncated = nextOffsetByte !== undefined || endLine < totalLines;
      const content = picked.join('\n');
      const readToken = computeContentReadToken(rawBuf);
      this.setReadToken(resolved.relPath, readToken);
      const hashlineFormatted = params.withHashlines && !offsetByte && nextOffsetByte === undefined
        ? startLine === 1 && content.length > 0
          ? formatHashlinesText(content)
          : picked.map((t, i) => `${startLine + i}#${computeLineHash2(t)}|${t}`).join('\n')
        : undefined;
      const nextOffsetLine = nextOffsetByte === undefined && endLine < totalLines ? endLine + 1 : undefined;

      return {
        ok: true, path: resolved.relPath, content, totalLines, returnedLines, startLine, endLine,
        truncated, nextOffsetLine, nextOffsetByte,
        lineEnding, readToken, hashlineFormatted,
      };
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? (err as { code?: unknown }).code : undefined;
      return failRead(resolved.relPath, errMsg(err), code === 'ENOENT');
    }
  }

  private async verifyCheckpointPostState(
    absPath: string,
    cp: FileCheckpointRecord,
  ): Promise<{ ok: true; fileExists: boolean; crlf: boolean } | { ok: false; error: string }> {
    const file = await lstat(absPath).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    const conflict = { ok: false as const, error: 'File changed since this checkpoint. Review the current file before rolling back.' };
    // Older records cannot distinguish a deletion from an existing file emptied by a write.
    if (!file && (!cp.existedBefore || cp.existsAfter === true || cp.afterContent !== '')) return conflict;
    let crlf = false;
    if (file) {
      if (!file.isFile() || cp.existsAfter === false) return conflict;
      const expected = toLf(cp.afterContent);
      const size = Buffer.byteLength(expected);
      if (file.size < size || file.size > size * 2) return conflict;
      const bytes = await readFile(absPath);
      crlf = bytes.includes('\r\n');
      if (!bytes.equals(Buffer.from(crlf ? expected.replace(/\n/g, '\r\n') : expected))) return conflict;
    }
    return { ok: true, fileExists: Boolean(file), crlf };
  }

  /** Non-mutating post-change conflict check matching `restoreCheckpoint` semantics. */
  async inspectCheckpointConflict(cp: FileCheckpointRecord): Promise<{ ok: boolean; error?: string }> {
    try {
      const { absPath } = this.resolveJailedPath(cp.filePath);
      const check = await this.verifyCheckpointPostState(absPath, cp);
      return check.ok ? { ok: true } : check;
    } catch (err) {
      return { ok: false, error: errMsg(err) };
    }
  }

  /** Check the post-change state and restore the original file under the ordinary write/delete lock. */
  async restoreCheckpoint(cp: FileCheckpointRecord): Promise<{ ok: boolean; error?: string }> {
    try {
      const { absPath, relPath } = this.resolveJailedPath(cp.filePath, false, 'write');
      return await this.withFileLock(relPath, async () => {
        const check = await this.verifyCheckpointPostState(absPath, cp);
        if (!check.ok) return check;
        if (cp.existedBefore) {
          const before = toLf(cp.beforeContent);
          const restored = check.crlf ? before.replace(/\n/g, '\r\n') : before;
          await this.atomicWrite(absPath, restored);
          this.setReadToken(relPath, computeContentReadToken(restored));
        } else {
          await rm(absPath);
          this.latestReadTokens.delete(relPath);
        }
        if (!check.fileExists || !cp.existedBefore) this.invalidateFilePathsCache();
        return { ok: true };
      });
    } catch (err) {
      return { ok: false, error: errMsg(err) };
    }
  }

  async writeFile(params: Parameters<WorkspaceOperations['writeFile']>[0]): Promise<WorkspaceWriteResult> {
    let resolved: { absPath: string; relPath: string };
    try { resolved = this.resolveJailedPath(params.path, false, 'write'); } catch (err) { return failWrite(params.path, errMsg(err)); }
    return this.withFileLock(resolved.relPath, async () => {
      try {
        const existed = existsSync(resolved.absPath);
        let prevBuf: Buffer = Buffer.alloc(0);
        if (existed) {
          const existing = await readBoundedTextFile(resolved.absPath, resolved.relPath, 'write');
          if (!existing.ok) return failWrite(resolved.relPath, existing.error);
          prevBuf = existing.buf;
        }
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
        await this.atomicWrite(resolved.absPath, finalRaw, params.signal);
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
    try { resolved = this.resolveJailedPath(input.path, false, 'write'); } catch (err) { return failEdit(input.path, errMsg(err)); }
    return this.withFileLock(resolved.relPath, async () => {
      try {
        if (!existsSync(resolved.absPath)) return failEdit(resolved.relPath, `File not found: ${resolved.relPath}`);
        const existing = await readBoundedTextFile(resolved.absPath, resolved.relPath, 'edit');
        if (!existing.ok) return failEdit(resolved.relPath, existing.error);
        const prevBuf = existing.buf;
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
            const cleaned = newTextVal === ''
              ? []
              : toLf(newTextVal).split('\n').map((s) => (ECHOED_PREFIX_RE.test(s) ? s.replace(ECHOED_PREFIX_RE, '') : s));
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
        await this.atomicWrite(resolved.absPath, finalRaw, input.signal);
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
    try { resolved = this.resolveJailedPath(rawPath, false, 'write'); } catch (err) { return { ok: false, path: rawPath, existedBefore: false, beforeContent: '', error: errMsg(err) }; }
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
            if (isBinaryBuffer(rawBuf)) {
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
    const { absPath } = this.resolveJailedPath(rawSubdir, true);
    try {
      if (!statSync(absPath).isDirectory()) {
        throw new Error(`Working directory is not a directory: ${rawSubdir}`);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') throw new Error(`Working directory does not exist: ${rawSubdir}`);
      if (code === 'ENOTDIR') throw new Error(`Working directory is not a directory: ${rawSubdir}`);
      if (err instanceof Error && err.message.startsWith('Working directory ')) throw err;
      throw new Error(`Working directory is not accessible: ${rawSubdir} (${errMsg(err)})`);
    }
    return absPath;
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
    const ignoreErr = validateShellCommandAgainstOsmatIgnore(this.rootDir, command, execCwd);
    if (ignoreErr) {
      return { ok: false, command, exitCode: 126, stdout: '', stderr: ignoreErr, truncated: false, durationMs: 0, timedOut: false, treeKilled: false, windowsHideApplied: true, error: ignoreErr };
    }
    const timeoutMs = Math.max(50, Math.min(Math.floor(params.timeoutMs ?? 30_000), 600_000));
    if (params.signal?.aborted) {
      return { ok: false, command, exitCode: 130, stdout: '', stderr: '', truncated: false, durationMs: 0, timedOut: false, treeKilled: false, windowsHideApplied: true, error: 'Aborted' };
    }
    const isWin = process.platform === 'win32';
    const winScript =
      `$__u8 = [System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding = $__u8; [Console]::OutputEncoding = $__u8; $OutputEncoding = $__u8; $global:LASTEXITCODE = 0\n${command}\n$__ec = if ($global:LASTEXITCODE -ne 0) { [int]$global:LASTEXITCODE } elseif ($?) { 0 } else { 1 }\nexit $__ec`;
    const startedAt = performance.now();
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        isWin ? 'powershell.exe' : '/bin/sh',
        isWin ? ['-NoProfile', '-NonInteractive', '-Command', winScript] : ['-c', command],
        { cwd: execCwd, windowsHide: true, detached: !isWin, stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (err) {
      return {
        ok: false, command, exitCode: 1, stdout: '', stderr: '', truncated: false,
        durationMs: Math.round(performance.now() - startedAt),
        timedOut: false, treeKilled: false, windowsHideApplied: true, error: errMsg(err),
      };
    }

    return new Promise<WorkspaceShellResult>((resolveExec) => {
      const stdoutRing = new Utf8TailRing(MAX_SHELL_BUFFER_CHARS);
      const stderrRing = new Utf8TailRing(MAX_SHELL_BUFFER_CHARS);
      const stdoutDecoder = params.onOutputDelta ? new StringDecoder('utf8') : null;
      const stderrDecoder = params.onOutputDelta ? new StringDecoder('utf8') : null;
      let timedOut = false;
      let treeKilled = false;
      let terminating = false;
      let settled = false;

      child.stdout?.on('data', (c: Buffer) => {
        stdoutRing.push(c);
        if (!settled && stdoutDecoder && params.onOutputDelta && c.length > 0) {
          const text = stdoutDecoder.write(c);
          if (text.length > 0) params.onOutputDelta('stdout', text);
        }
      });
      child.stderr?.on('data', (c: Buffer) => {
        stderrRing.push(c);
        if (!settled && stderrDecoder && params.onOutputDelta && c.length > 0) {
          const text = stderrDecoder.write(c);
          if (text.length > 0) params.onOutputDelta('stderr', text);
        }
      });

      const finish = (exitCode: number, error?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        params.signal?.removeEventListener('abort', onAbort);
        if (params.onOutputDelta) {
          const tailOut = stdoutDecoder?.end() ?? '';
          if (tailOut.length > 0) params.onOutputDelta('stdout', tailOut);
          const tailErr = stderrDecoder?.end() ?? '';
          if (tailErr.length > 0) params.onOutputDelta('stderr', tailErr);
        }
        this.invalidateFilePathsCache();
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
        if (settled || terminating) return;
        if (isTimeout) timedOut = true;
        terminating = true;
        const exitCode = isTimeout ? 124 : 130;
        const reason = isTimeout ? `Shell command timed out after ${timeoutMs}ms` : 'Aborted';
        const complete = (killedTree: boolean, message: string) => {
          treeKilled = killedTree;
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(exitCode, message);
        };
        void killProcessTreeSafe(child.pid ?? null, child).then(
          () => complete(true, reason),
          (err: unknown) => {
            const msg = errMsg(err);
            complete(false, msg ? `${reason}: ${msg}` : reason);
          },
        );
      };

      const onAbort = () => terminateTree(false);
      const timer = setTimeout(() => terminateTree(true), timeoutMs);
      timer.unref();
      child.once('error', (e) => finish(1, e.message));
      child.once('close', (code) => { if (!terminating) finish(code ?? 1); });
      if (params.signal?.aborted) { terminateTree(false); return; }
      params.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
