/**
 * Osmat v2.4.0 — Registered Multi-Workspace Browser & Safe File Preview (`workspace-browser.ts`).
 * - Strictly confines `/v1/workspaces/files` reads to explicitly registered workspaces (blocks arbitrary host reads)
 * - Enforces `realpath` containment (blocks symlink escape) and bounded chunk reads (blocks large-file OOM)
 * Author: Tanner
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, relative, resolve } from 'node:path';
import type {
  WorkspaceBrowseEntry,
  WorkspaceBrowseResult,
  WorkspaceDirectoryEntry,
  WorkspaceTreeFileItem,
} from '@osmat/protocol';
import { decodeUtf8Prefix, isDirectoryAsync, mapWithConcurrency, pathExists, readFilePrefix, safeRealpath, safeRealpathAsync } from './workspace-fs-helpers.js';
import {
  canonicalizeSegment, expandHomeDir, FORBIDDEN_PATH_SEGMENTS, hasForbiddenPathSegment, hasInvalidPathChars,
  IGNORED_TREE_DIRS, isAbsoluteWorkspacePath, isPathInsideRoot, isProtectedSystemPath, isSensitivePreviewFile, makeWorkspaceId,
} from './workspace-path-guard.js';

const MAX_PREVIEW_BYTES = 64 * 1024;
const MAX_PREVIEW_CHARS = 24_000;
const GIT_META_TTL_MS = 6_000;

interface WorkspaceGitMeta {
  isGitRepo: boolean;
  gitBranch?: string;
  gitDirtyCount?: number;
  gitAhead?: number;
  gitBehind?: number;
  gitRepoName?: string;
  gitLastCommitHash?: string;
  gitLastCommitSubject?: string;
}

const gitMetaCache = new Map<string, { at: number; meta: WorkspaceGitMeta }>();

function execGitBrief(cwd: string, args: string[], timeoutMs = 1_100): Promise<string | null> {
  return new Promise((done) => {
    execFile('git', args, { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 128 * 1024 }, (err, stdout) => {
      done(err ? null : String(stdout ?? ''));
    });
  });
}

function parseRepoNameFromRemote(rawUrl: string): string | undefined {
  const clean = rawUrl.trim().replace(/\.git$/i, '');
  if (!clean) return undefined;
  // Strip any embedded credentials (`https://user:pass@host/owner/repo`)
  const scpMatch = /^(?:[^@\s]+@)?([^:\s/]+):([^/\s]+\/[^/\s]+)$/.exec(clean);
  if (scpMatch) return scpMatch[2]!.replace(/^\/+/, '');
  try {
    const u = new URL(clean);
    const segs = u.pathname.split('/').filter(Boolean);
    if (segs.length >= 2) return `${segs[segs.length - 2]}/${segs[segs.length - 1]}`;
    return segs[0] || u.hostname;
  } catch {
    return undefined;
  }
}

async function readFastGitHeadAndOrigin(cwd: string): Promise<{ isGitRepo: boolean; branch?: string; repoName?: string }> {
  const dotGit = join(cwd, '.git');
  let st;
  try {
    st = await stat(dotGit);
  } catch {
    return { isGitRepo: false };
  }
  try {
    let gitDir = dotGit;
    if (st.isFile()) {
      const ptr = (await readFile(dotGit, 'utf8')).trim();
      if (ptr.startsWith('gitdir:')) {
        gitDir = resolve(cwd, ptr.slice(7).trim());
      }
    }
    let branch: string | undefined;
    const headRaw = await readFile(join(gitDir, 'HEAD'), 'utf8').catch(() => null);
    if (headRaw !== null) {
      const head = headRaw.trim();
      if (head.startsWith('ref: refs/heads/')) branch = head.slice('ref: refs/heads/'.length).trim() || undefined;
      else if (head.length >= 7) branch = head.slice(0, 7);
    }
    let repoName: string | undefined;
    let cfgText = await readFile(join(gitDir, 'config'), 'utf8').catch(() => null);
    if (cfgText === null) {
      const commonRel = (await readFile(join(gitDir, 'commondir'), 'utf8').catch(() => '')).trim();
      if (commonRel) cfgText = await readFile(join(resolve(gitDir, commonRel), 'config'), 'utf8').catch(() => null);
    }
    if (cfgText !== null) {
      const remoteOriginBlock = /\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/.exec(cfgText);
      const urlMatch = remoteOriginBlock ? /^\s*url\s*=\s*(.+)$/m.exec(remoteOriginBlock[1]!) : null;
      if (urlMatch?.[1]) repoName = parseRepoNameFromRemote(urlMatch[1]);
    }
    return { isGitRepo: true, branch, repoName };
  } catch {
    return { isGitRepo: true };
  }
}

async function readWorkspaceGitMetadata(cwd: string, force = false): Promise<WorkspaceGitMeta> {
  const cached = gitMetaCache.get(cwd);
  if (!force && cached && Date.now() - cached.at < GIT_META_TTL_MS) return { ...cached.meta };

  const fast = await readFastGitHeadAndOrigin(cwd);
  if (!fast.isGitRepo) {
    const nonGit: WorkspaceGitMeta = { isGitRepo: false };
    gitMetaCache.set(cwd, { at: Date.now(), meta: nonGit });
    return nonGit;
  }

  const [statusRaw, logRaw] = await Promise.all([
    execGitBrief(cwd, ['status', '--porcelain=v1', '-b']),
    execGitBrief(cwd, ['log', '-1', '--format=%h\t%s']),
  ]);

  let gitBranch = fast.branch;
  let gitDirtyCount: number | undefined;
  let gitAhead: number | undefined;
  let gitBehind: number | undefined;

  if (statusRaw !== null) {
    const lines = statusRaw.split(/\r?\n/);
    let dirty = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (i === 0 && line.startsWith('## ')) {
        const rest = line.slice(3).trim();
        const bracketMatch = /\[([^\]]+)\]\s*$/.exec(rest);
        if (bracketMatch?.[1]) {
          const aheadM = /ahead\s+(\d+)/i.exec(bracketMatch[1]);
          const behindM = /behind\s+(\d+)/i.exec(bracketMatch[1]);
          if (aheadM) gitAhead = Number.parseInt(aheadM[1]!, 10);
          if (behindM) gitBehind = Number.parseInt(behindM[1]!, 10);
        }
        const beforeBracket = bracketMatch ? rest.slice(0, bracketMatch.index).trim() : rest;
        const dots = beforeBracket.indexOf('...');
        const rawBranch = (dots === -1 ? beforeBracket : beforeBracket.slice(0, dots))
          .replace(/^No commits yet on /, '')
          .trim();
        if (rawBranch && !rawBranch.startsWith('HEAD (')) gitBranch = rawBranch;
        else if (rawBranch.startsWith('HEAD (') && !gitBranch) gitBranch = 'HEAD';
      } else if (line.trim().length > 0) {
        dirty += 1;
      }
    }
    gitDirtyCount = dirty;
  }

  let gitLastCommitHash: string | undefined;
  let gitLastCommitSubject: string | undefined;
  if (logRaw && logRaw.trim()) {
    const firstLine = logRaw.split(/\r?\n/, 1)[0] ?? '';
    const tabIdx = firstLine.indexOf('\t');
    if (tabIdx > 0) {
      gitLastCommitHash = firstLine.slice(0, tabIdx).trim() || undefined;
      gitLastCommitSubject = firstLine.slice(tabIdx + 1).trim().slice(0, 120) || undefined;
    }
  }

  const meta: WorkspaceGitMeta = {
    isGitRepo: true,
    ...(gitBranch ? { gitBranch } : {}),
    ...(gitDirtyCount !== undefined ? { gitDirtyCount } : {}),
    ...(gitAhead !== undefined && gitAhead > 0 ? { gitAhead } : {}),
    ...(gitBehind !== undefined && gitBehind > 0 ? { gitBehind } : {}),
    ...(fast.repoName ? { gitRepoName: fast.repoName } : {}),
    ...(gitLastCommitHash ? { gitLastCommitHash } : {}),
    ...(gitLastCommitSubject ? { gitLastCommitSubject } : {}),
  };

  if (gitMetaCache.size >= 64) {
    const oldest = gitMetaCache.keys().next().value;
    if (oldest !== undefined) gitMetaCache.delete(oldest);
  }
  gitMetaCache.set(cwd, { at: Date.now(), meta });
  return { ...meta };
}

const GIT_PROBE_CONCURRENCY = 4;
const BROWSE_PROBE_CONCURRENCY = 8;
const TREE_STAT_CONCURRENCY = 12;

function applyGitMeta(ws: WorkspaceDirectoryEntry, meta: WorkspaceGitMeta): void {
  ws.isGitRepo = meta.isGitRepo;
  ws.gitBranch = meta.gitBranch;
  ws.gitDirtyCount = meta.gitDirtyCount;
  ws.gitAhead = meta.gitAhead;
  ws.gitBehind = meta.gitBehind;
  ws.gitRepoName = meta.gitRepoName;
  ws.gitLastCommitHash = meta.gitLastCommitHash;
  ws.gitLastCommitSubject = meta.gitLastCommitSubject;
}

function classifyWorkspaceFsError(err: unknown): 'permission_denied' | 'path_not_found' | 'not_a_directory' | 'read_failed' {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === 'EACCES' || code === 'EPERM') return 'permission_denied';
  if (code === 'ENOENT') return 'path_not_found';
  if (code === 'ENOTDIR') return 'not_a_directory';
  return 'read_failed';
}

export interface WorkspaceSelectOutcome {
  ok: boolean;
  created: boolean;
  workspace?: WorkspaceDirectoryEntry;
  error?: string;
  message?: string;
}

export class RegisteredWorkspaceBrowser {
  private readonly defaultWorkspaceRoot: string;
  private readonly protectedDataDir: string | null;
  private readonly protectedDataDirReal: string | null;
  private readonly workspacesFile: string | null;
  private readonly workspaces = new Map<string, WorkspaceDirectoryEntry>();
  private readonly scopedWorkspaces = new Map<string, WorkspaceDirectoryEntry>();
  private listedAt = 0;

  constructor(options: { defaultWorkspaceRoot: string; dataDir?: string | null }) {
    this.defaultWorkspaceRoot = resolve(options.defaultWorkspaceRoot);
    this.protectedDataDir = options.dataDir?.trim() ? resolve(options.dataDir.trim()) : null;
    this.protectedDataDirReal = this.protectedDataDir ? (safeRealpath(this.protectedDataDir) ?? this.protectedDataDir) : null;
    this.workspacesFile = this.protectedDataDir ? join(this.protectedDataDir, 'product-workspaces.json') : null;
    this.loadSeedWorkspaces();
  }

  private isInsideProtectedDataDir(path: string): boolean {
    return Boolean((this.protectedDataDir && isPathInsideRoot(this.protectedDataDir, path)) ||
      (this.protectedDataDirReal && isPathInsideRoot(this.protectedDataDirReal, path)));
  }

  public isProtectedPath(path: string): boolean {
    return hasForbiddenPathSegment(path) || this.isInsideProtectedDataDir(path) || isProtectedSystemPath(path);
  }

  public async checkDirectory(rawPath: string, allowRoot: boolean) {
    const expanded = expandHomeDir(rawPath);
    if (!isAbsoluteWorkspacePath(expanded) || hasInvalidPathChars(expanded)) {
      return { error: 'invalid_workspace_path', message: '请输入有效的绝对路径。' } as const;
    }
    const path = resolve(expanded);
    const real = await safeRealpathAsync(path);
    if (this.isProtectedPath(path) || (real && (this.isProtectedPath(real) || (!allowRoot && real === parse(real).root)))) {
      return { error: 'forbidden_workspace_path', message: '该目录属于受保护路径。' } as const;
    }
    if (!real || !(await isDirectoryAsync(real))) {
      return { error: 'path_not_found', message: '目录不存在或无法访问。' } as const;
    }
    return { path, real } as const;
  }

  private loadSeedWorkspaces(): void {
    this.registerWorkspace(this.defaultWorkspaceRoot);
    const parent = dirname(this.defaultWorkspaceRoot);
    if (parent && parent !== this.defaultWorkspaceRoot && existsSync(join(parent, '.git'))) {
      this.registerWorkspace(parent);
    }
    if (this.workspacesFile && existsSync(this.workspacesFile)) {
      try {
        const saved = JSON.parse(readFileSync(this.workspacesFile, 'utf8')) as string[];
        if (Array.isArray(saved)) {
          for (const p of saved) {
            if (typeof p === 'string' && p.trim() && !this.isProtectedPath(p) && !this.isProtectedPath(safeRealpath(p) ?? p)) {
              this.registerWorkspace(p);
            }
          }
        }
      } catch { /* ignore */ }
    }
  }

  private persistWorkspaces(): void {
    if (!this.workspacesFile) return;
    try {
      mkdirSync(dirname(this.workspacesFile), { recursive: true, mode: 0o700 });
      const paths = Array.from(this.workspaces.values()).map((w) => w.path);
      writeFileSync(this.workspacesFile, `${JSON.stringify(paths, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch { /* ignore */ }
  }

  private registerWorkspace(rawPath: string, exists = existsSync(rawPath)): WorkspaceDirectoryEntry {
    const abs = resolve(rawPath.trim());
    const id = makeWorkspaceId(abs);
    const entry: WorkspaceDirectoryEntry = {
      id,
      path: abs,
      label: basename(abs) || abs,
      exists,
    };
    this.workspaces.set(id, entry);
    return entry;
  }

  public getWorkspacesSnapshot(): WorkspaceDirectoryEntry[] {
    return Array.from(this.workspaces.values(), (entry) => ({ ...entry }));
  }

  public async listWorkspaces(forceRefresh = false): Promise<WorkspaceDirectoryEntry[]> {
    if (!forceRefresh && Date.now() - this.listedAt < 5_000) return this.getWorkspacesSnapshot();
    const list = Array.from(this.workspaces.values());
    await mapWithConcurrency(list, GIT_PROBE_CONCURRENCY, async (ws) => {
      ws.exists = await pathExists(ws.path);
      if (ws.exists) {
        applyGitMeta(ws, await readWorkspaceGitMetadata(ws.path, forceRefresh));
      } else {
        applyGitMeta(ws, { isGitRepo: false });
      }
    });
    this.listedAt = Date.now();
    return this.getWorkspacesSnapshot();
  }

  public async getWorkspaceGitInfo(pathOrId?: string, forceRefresh = false): Promise<WorkspaceDirectoryEntry | null> {
    const resolved = await this.resolveRegisteredWorkspacePathAsync(pathOrId);
    if (!resolved) return null;
    const id = makeWorkspaceId(resolved);
    const isGlobal = this.workspaces.has(id);
    const entry = isGlobal ? this.registerWorkspace(resolved, true) : this.registerScopedEntry(resolved, true);
    applyGitMeta(entry, await readWorkspaceGitMetadata(resolved, forceRefresh));
    return { ...entry };
  }

  private registerScopedEntry(absPath: string, exists = true): WorkspaceDirectoryEntry {
    const id = makeWorkspaceId(absPath);
    const entry: WorkspaceDirectoryEntry = {
      id,
      path: absPath,
      label: basename(absPath) || absPath,
      exists,
    };
    if (!this.scopedWorkspaces.has(id) && this.scopedWorkspaces.size >= 128) {
      const oldest = this.scopedWorkspaces.keys().next().value;
      if (oldest !== undefined) this.scopedWorkspaces.delete(oldest);
    }
    this.scopedWorkspaces.set(id, entry);
    return entry;
  }

  /**
   * Validates and registers an existing non-protected directory strictly for session-scoped
   * requests without mutating the global persisted workspace list (`product-workspaces.json`).
   */
  public async registerScopedWorkspace(rawPath: string): Promise<WorkspaceSelectOutcome> {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      return { ok: false, created: false, error: 'invalid_workspace_path', message: '工作区路径不能为空。' };
    }
    const checked = await this.checkDirectory(trimmed, false);
    if (checked.error) {
      const error = checked.error === 'path_not_found' ? 'workspace_not_found' : checked.error;
      return { ok: false, created: false, error, message: checked.message };
    }
    const entry = this.registerScopedEntry(checked.path, true);
    return { ok: true, created: false, workspace: { ...entry } };
  }

  private async findNearestExistingAncestor(absPath: string): Promise<string | null> {
    let cursor = absPath;
    for (let depth = 0; depth < 64; depth += 1) {
      if (await lstat(cursor).catch(() => null)) return cursor;
      const parent = dirname(cursor);
      if (!parent || parent === cursor) return null;
      cursor = parent;
    }
    return null;
  }

  public async selectWorkspaceDetailed(rawPath: string): Promise<WorkspaceSelectOutcome> {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      return { ok: false, created: false, error: 'invalid_workspace_path', message: '工作区路径不能为空。' };
    }
    const expanded = expandHomeDir(trimmed);
    if (!isAbsoluteWorkspacePath(expanded) || hasInvalidPathChars(expanded)) {
      return { ok: false, created: false, error: 'invalid_workspace_path', message: '请输入有效的绝对路径。' };
    }
    const abs = resolve(expanded);
    if (abs === parse(abs).root || this.isProtectedPath(abs)) {
      return { ok: false, created: false, error: 'forbidden_workspace_path', message: '该目录属于受保护路径，禁止作为工作区。' };
    }

    let created = false;
    if (await pathExists(abs)) {
      try {
        if (!(await stat(abs)).isDirectory()) {
          return { ok: false, created: false, error: 'workspace_path_is_file', message: '所选路径是文件而非文件夹。' };
        }
      } catch {
        return { ok: false, created: false, error: 'invalid_workspace_path', message: '目录不可读取，请检查访问权限。' };
      }
    } else {
      const root = parse(abs).root;
      if (process.platform === 'win32' && root && !(await pathExists(root))) {
        return { ok: false, created: false, error: 'drive_not_found', message: `磁盘根目录不存在：${root}` };
      }
      const ancestor = await this.findNearestExistingAncestor(abs);
      if (!ancestor) {
        return { ok: false, created: false, error: 'invalid_workspace_path', message: '无法定位可用的上级目录来创建该路径。' };
      }
      try {
        if (!(await stat(ancestor)).isDirectory()) {
          return { ok: false, created: false, error: 'workspace_ancestor_is_file', message: '上级路径不是文件夹，无法自动创建目录。' };
        }
      } catch {
        return { ok: false, created: false, error: 'invalid_workspace_path', message: '上级目录不可读取，无法自动创建目录。' };
      }
      const realAncestor = await safeRealpathAsync(ancestor);
      if (!realAncestor || this.isProtectedPath(resolve(realAncestor, relative(ancestor, abs)))) {
        return { ok: false, created: false, error: 'forbidden_workspace_path', message: '目标路径位于受保护目录下，禁止自动创建。' };
      }
      try {
        created = Boolean(await mkdir(abs, { recursive: true }));
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return { ok: false, created: false, error: 'workspace_create_failed', message: `自动创建目录失败：${detail}` };
      }
    }

    const realAbs = await safeRealpathAsync(abs);
    if (!realAbs || realAbs === parse(realAbs).root || this.isProtectedPath(realAbs)) {
      return { ok: false, created: false, error: 'forbidden_workspace_path', message: '该目录解析后落入受保护路径，禁止选择。' };
    }
    const entry = this.registerWorkspace(abs, true);
    applyGitMeta(entry, await readWorkspaceGitMetadata(abs, true));
    this.persistWorkspaces();
    return { ok: true, created, workspace: { ...entry } };
  }

  public async selectWorkspace(rawPath: string): Promise<WorkspaceDirectoryEntry | null> {
    const res = await this.selectWorkspaceDetailed(rawPath);
    return res.ok && res.workspace ? res.workspace : null;
  }

  /**
   * Resolves a workspace path ONLY if it was already registered (default root, parent git repo, or
   * explicitly registered via `selectWorkspace`). Returns `null` for unregistered host paths.
   */
  public resolveRegisteredWorkspacePath(pathOrId?: string): string | null {
    if (!pathOrId?.trim()) return this.defaultWorkspaceRoot;
    const clean = pathOrId.trim();
    const byId = this.workspaces.get(clean) ?? this.scopedWorkspaces.get(clean);
    const abs = byId?.path ?? resolve(clean);
    // A cached real path can outlive a renamed workspace.
    try {
      if (!statSync(abs).isDirectory()) return null;
    } catch {
      return null;
    }
    if (byId) return byId.path;
    const lookupId = makeWorkspaceId(abs);
    const direct = this.workspaces.get(lookupId) ?? this.scopedWorkspaces.get(lookupId);
    if (direct && relative(direct.path, abs) === '') return direct.path;
    const real = safeRealpath(abs);
    if (!real) return null;
    for (const pool of [this.workspaces.values(), this.scopedWorkspaces.values()]) {
      for (const ws of pool) {
        const registered = safeRealpath(ws.path);
        if (registered && relative(registered, real) === '') return ws.path;
      }
    }
    return null;
  }

  /**
   * Finds the registered workspace root that contains `candidateDir` (used by `/v1/terminal/exec`).
   */
  public findRegisteredWorkspaceForPath(candidateDir?: string): string | null {
    if (!candidateDir?.trim()) return null;
    const direct = this.resolveRegisteredWorkspacePath(candidateDir);
    if (direct) return direct;
    const candidateReal = safeRealpath(resolve(candidateDir.trim()));
    if (!candidateReal) return null;
    let bestMatch: string | null = null;
    for (const pool of [this.workspaces.values(), this.scopedWorkspaces.values()]) {
      for (const ws of pool) {
        const wsReal = safeRealpath(ws.path);
        if (wsReal && isPathInsideRoot(wsReal, candidateReal)) {
          if (!bestMatch || ws.path.length > bestMatch.length) bestMatch = ws.path;
        }
      }
    }
    return bestMatch;
  }

  /**
   * Resolves a workspace strictly within already-registered workspace roots (never auto-registers arbitrary host paths).
   */
  public resolveWorkspacePath(pathOrId?: string): string {
    if (!pathOrId?.trim()) return this.defaultWorkspaceRoot;
    return (
      this.resolveRegisteredWorkspacePath(pathOrId) ??
      this.findRegisteredWorkspaceForPath(pathOrId) ??
      this.defaultWorkspaceRoot
    );
  }

  public async resolveRegisteredWorkspacePathAsync(pathOrId?: string): Promise<string | null> {
    const clean = pathOrId?.trim() || this.defaultWorkspaceRoot;
    const byId = this.workspaces.get(clean) ?? this.scopedWorkspaces.get(clean);
    const abs = byId?.path ?? resolve(clean);
    const lookupId = makeWorkspaceId(abs);
    const direct = this.workspaces.get(lookupId) ?? this.scopedWorkspaces.get(lookupId);
    if (direct && relative(direct.path, abs) === '') return (await pathExists(direct.path)) ? direct.path : null;
    const real = await safeRealpathAsync(abs);
    if (!real) return null;
    for (const pool of [this.workspaces.values(), this.scopedWorkspaces.values()]) {
      for (const ws of pool) {
        const registered = await safeRealpathAsync(ws.path);
        if (registered && relative(registered, real) === '') return ws.path;
      }
    }
    return null;
  }

  public async browseDirectory(rawPath?: string): Promise<WorkspaceBrowseResult> {
    const home = homedir();
    const roots: string[] = [];
    if (process.platform === 'win32') {
      const drives = ['C', 'D', 'E', 'F'].map((letter) => `${letter}:\\`);
      const existsFlags = await Promise.all(drives.map((drive) => pathExists(drive)));
      for (let i = 0; i < drives.length; i += 1) {
        if (existsFlags[i]) roots.push(drives[i]!);
      }
    } else {
      roots.push('/');
    }
    if ((await pathExists(home)) && !roots.includes(home)) roots.unshift(home);

    const checked = await this.checkDirectory(rawPath?.trim() || dirname(this.defaultWorkspaceRoot), true);
    if (checked.error) {
      return { ok: false, error: checked.error, message: checked.message, currentPath: '', parentPath: null, roots, entries: [] };
    }
    const safeCurrent = checked.path;
    const parsed = parse(safeCurrent);
    const parentPath = safeCurrent !== parsed.root ? dirname(safeCurrent) : null;

    const entries: WorkspaceBrowseEntry[] = [];
    try {
      const dirents = await readdir(checked.real, { withFileTypes: true });
      const candidates = dirents.filter((d) => {
        if (!d.isDirectory() || d.name.startsWith('$') || d.name === 'System Volume Information') return false;
        if (d.name === 'node_modules' || FORBIDDEN_PATH_SEGMENTS.has(canonicalizeSegment(d.name)) || d.name === 'target') return false;
        return true;
      });
      let cursor = 0;
      while (cursor < candidates.length && entries.length < 80) {
        const slice = candidates.slice(cursor, cursor + (80 - entries.length));
        cursor += slice.length;
        const probed = new Array<WorkspaceBrowseEntry | null>(slice.length).fill(null);
        await mapWithConcurrency(slice, BROWSE_PROBE_CONCURRENCY, async (d, idx) => {
          const full = join(safeCurrent, d.name);
          if (this.isProtectedPath(join(checked.real, d.name))) return;
          const [isGitRepo, hasChildren] = await Promise.all([
            pathExists(join(full, '.git')),
            readdir(full, { withFileTypes: true })
              .then((kids) => kids.some((c) => c.isDirectory() && !c.name.startsWith('.')))
              .catch(() => null),
          ]);
          if (hasChildren === null) return;
          probed[idx] = { name: d.name, path: full, hasChildren, ...(isGitRepo ? { isGitRepo: true } : {}) };
        });
        for (const item of probed) {
          if (item) entries.push(item);
        }
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return { ok: false, error: 'permission_denied', message: '无法读取目录。', currentPath: '', parentPath, roots, entries: [] };
    }

    return { ok: true, currentPath: safeCurrent, parentPath, roots, entries };
  }

  public async listWorkspaceFiles(
    workspacePath?: string,
    subPath?: string,
    recursive = false,
  ): Promise<{ ok: boolean; error?: string; workspacePath?: string; files: WorkspaceTreeFileItem[]; truncated?: boolean }> {
    const root = await this.resolveRegisteredWorkspacePathAsync(workspacePath);
    if (!root) {
      return { ok: false, error: 'workspace_not_registered', files: [] };
    }
    const realRoot = await safeRealpathAsync(root);
    if (!realRoot) return { ok: false, error: 'workspace_missing', workspacePath: root, files: [] };

    const rel = (subPath ?? '').replace(/^[/\\]+/, '');
    if (rel && hasForbiddenPathSegment(rel)) {
      return { ok: false, error: 'forbidden_path', files: [] };
    }
    const target = rel ? resolve(root, rel) : root;
    if (rel && (!isPathInsideRoot(root, target) || this.isInsideProtectedDataDir(target))) {
      return { ok: false, error: 'forbidden_path', files: [] };
    }
    let realTarget = realRoot;
    if (rel) {
      try {
        realTarget = await realpath(target);
      } catch (err) {
        let error = classifyWorkspaceFsError(err);
        if (process.platform === 'win32' && error === 'path_not_found') {
          const parent = await this.findNearestExistingAncestor(dirname(target));
          if (parent && (await lstat(parent).catch(() => null))?.isFile()) error = 'not_a_directory';
        }
        return { ok: false, error, workspacePath: root, files: [] };
      }
    }
    if (!isPathInsideRoot(realRoot, realTarget)) {
      return { ok: false, error: 'forbidden_path', files: [] };
    }
    if (rel && (hasForbiddenPathSegment(relative(realRoot, realTarget)) || this.isInsideProtectedDataDir(realTarget))) {
      return { ok: false, error: 'forbidden_path', files: [] };
    }
    if (!(await isDirectoryAsync(realTarget))) {
      return { ok: false, error: 'not_a_directory', workspacePath: root, files: [] };
    }

    const items: WorkspaceTreeFileItem[] = [];
    const maxItems = recursive ? 400 : 120;
    const maxDepth = recursive ? 5 : 0;
    let truncated = false;
    const visitedDirs = new Set<string>([realTarget]);
    const queue: Array<{ dir: string; prefix: string; depth: number }> = [
      { dir: realTarget, prefix: realTarget === realRoot ? '' : `${relative(realRoot, realTarget).replace(/\\/g, '/')}/`, depth: 0 },
    ];

    while (queue.length > 0 && !truncated) {
      const curr = queue.shift()!;
      try {
        const dirents = await readdir(curr.dir, { withFileTypes: true });
        const candidates: Array<{ name: string; isDir: boolean; isSymlink: boolean }> = [];
        for (let i = 0; i < dirents.length; i += 1) {
          const ent = dirents[i]!;
          const canonName = canonicalizeSegment(ent.name);
          if (IGNORED_TREE_DIRS.has(canonName)) continue;
          candidates.push({ name: ent.name, isDir: ent.isDirectory(), isSymlink: ent.isSymbolicLink() });
        }
        candidates.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

        let cursor = 0;
        while (cursor < candidates.length && !truncated) {
          const remaining = maxItems - items.length;
          const batchSize = remaining > 0 ? remaining + 1 : TREE_STAT_CONCURRENCY;
          const slice = candidates.slice(cursor, cursor + batchSize);
          cursor += slice.length;
          const probed = new Array<{ item: WorkspaceTreeFileItem; childRealDir: string } | null>(slice.length).fill(null);
          await mapWithConcurrency(slice, TREE_STAT_CONCURRENCY, async (cand, idx) => {
            const full = join(curr.dir, cand.name);
            const itemRel = curr.prefix + cand.name;
            if (this.isInsideProtectedDataDir(full) || hasForbiddenPathSegment(itemRel)) return;
            const st = await stat(full).catch(() => null);
            if (!st) return;
            let childRealDir = full;
            if (cand.isSymlink) {
              const entReal = await safeRealpathAsync(full);
              if (!entReal || !isPathInsideRoot(realRoot, entReal) || this.isInsideProtectedDataDir(entReal)) return;
              const targetRel = relative(realRoot, entReal).replace(/\\/g, '/');
              if (hasForbiddenPathSegment(targetRel)) return;
              childRealDir = entReal;
            }
            const isDir = st.isDirectory();
            probed[idx] = {
              childRealDir,
              item: {
                path: itemRel,
                name: cand.name,
                isDir,
                sizeBytes: isDir ? 0 : st.size,
                updatedAt: st.mtime.toISOString(),
              },
            };
          });
          for (const entry of probed) {
            if (!entry) continue;
            if (items.length >= maxItems) {
              truncated = true;
              break;
            }
            items.push(entry.item);
            if (
              recursive &&
              entry.item.isDir &&
              curr.depth < maxDepth &&
              isPathInsideRoot(realTarget, entry.childRealDir) &&
              !visitedDirs.has(entry.childRealDir)
            ) {
              visitedDirs.add(entry.childRealDir);
              queue.push({ dir: entry.childRealDir, prefix: `${entry.item.path}/`, depth: curr.depth + 1 });
            }
          }
        }
      } catch (err) {
        if (curr.depth === 0) {
          return { ok: false, error: classifyWorkspaceFsError(err), workspacePath: root, files: [] };
        }
        /* ignore unreadable deeper subdirectories */
      }
    }
    return { ok: true, workspacePath: root, files: items, truncated };
  }

  public async readWorkspaceFilePreview(
    workspacePath: string | undefined,
    relFile: string,
  ): Promise<{ ok: boolean; status: number; error?: string; path: string; content: string; truncated: boolean }> {
    const root = await this.resolveRegisteredWorkspacePathAsync(workspacePath);
    const clean = relFile.replace(/^[/\\]+/, '');
    if (!root) {
      return { ok: false, status: 403, error: 'workspace_not_registered', path: clean, content: '未注册的工作区目录，已拦截读取', truncated: false };
    }
    const realRoot = await safeRealpathAsync(root);
    if (!realRoot) {
      return { ok: false, status: 404, error: 'workspace_missing', path: clean, content: '工作区目录不存在', truncated: false };
    }
    if (hasForbiddenPathSegment(clean) || isSensitivePreviewFile(clean)) {
      return { ok: false, status: 403, error: 'forbidden_path', path: clean, content: '敏感文件或目录已拦截读取', truncated: false };
    }
    const target = resolve(root, clean);
    if (!isPathInsideRoot(root, target) || this.isInsideProtectedDataDir(target)) {
      return { ok: false, status: 403, error: 'forbidden_path', path: clean, content: '敏感数据目录已拦截读取', truncated: false };
    }
    const realTarget = await safeRealpathAsync(target);
    const missing = { ok: false, status: 404, error: 'not_found', path: clean, content: '文件不存在', truncated: false };
    if (!realTarget) return missing;
    if (!isPathInsideRoot(realRoot, realTarget)) {
      return { ok: false, status: 403, error: 'forbidden_path', path: clean, content: '越界路径已拦截', truncated: false };
    }
    if (
      hasForbiddenPathSegment(relative(realRoot, realTarget)) ||
      isSensitivePreviewFile(realTarget) ||
      this.isInsideProtectedDataDir(realTarget)
    ) {
      return { ok: false, status: 403, error: 'forbidden_path', path: clean, content: '敏感文件或目录已拦截读取', truncated: false };
    }
    let prefix;
    try {
      prefix = await readFilePrefix(realTarget, MAX_PREVIEW_BYTES);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return missing;
      if (code === 'EACCES' || code === 'EPERM') {
        return { ...missing, status: 403, error: 'permission_denied', content: '文件不可读取' };
      }
      throw err;
    }
    if (!prefix) return missing;
    const raw = decodeUtf8Prefix(prefix.slice, prefix.truncated);
    if (raw === null) {
      return { ok: false, status: 415, error: 'binary_file', path: clean.replace(/\\/g, '/'), content: '暂不支持预览二进制文件', truncated: false };
    }
    const truncated = prefix.truncated || raw.length > MAX_PREVIEW_CHARS;
    return {
      ok: true,
      status: 200,
      path: clean.replace(/\\/g, '/'),
      content: raw.length > MAX_PREVIEW_CHARS ? `${raw.slice(0, MAX_PREVIEW_CHARS)}\n… (已截断)` : truncated ? `${raw}\n… (已截断)` : raw,
      truncated,
    };
  }
}
